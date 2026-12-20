import { describe, expect, test } from "bun:test";
import { importPsk, openAtRest, sealAtRest, toBase64 } from "./crypto.ts";
import { openTaskListing, openTaskRecord, queuedTask, sealTaskRecord, taskKey } from "./task-record.ts";
import { isTaskId } from "./parse.ts";
import { joinTags, taskTagEntries } from "./tags.ts";
import {
  CODEX_FAMILY_DEP_SENTINEL,
  AGENT_DEP_SENTINEL,
  APP_ID,
  AT_REST_OPS,
  ATTACHMENTS_DEP_SENTINEL,
  PIN_SENTINEL,
  REQUIRES_DEP_SENTINEL,
  SUCCESSOR_DEP_SENTINEL,
  SCHEDULER_ID,
  TAGS_DEP_SENTINEL,
  TASK_SPEC_LIMITS,
  type Task,
  type TaskRecord,
} from "./types.ts";

const key = await importPsk(toBase64(new Uint8Array(32).fill(7)));
const otherKey = await importPsk(toBase64(new Uint8Array(32).fill(9)));

const NOW = 1_760_000_000_000;
const DAY_MS = 24 * 60 * 60 * 1000;

function field(value: unknown, name: string): unknown {
  return typeof value === "object" && value !== null ? Object.entries(value).find(([k]) => k === name)?.[1] : undefined;
}

function queued(id: string = crypto.randomUUID()): Task {
  return { id, state: "queued", createdAt: NOW, spec: { repo: "git@github.com:m/seance.git", mode: "worktree" } };
}

describe("task records at rest", () => {
  test("a record sealed days before it is read opens and binds: no replay guard sees it", async () => {
    const task = queued();
    const record: TaskRecord = { version: 1, task };
    const env = await sealTaskRecord(key, APP_ID, record);
    expect(env.to).toBe(SCHEDULER_ID);
    expect(env.from).toBe(APP_ID);
    expect(await openTaskRecord(key, { key: taskKey(task.id), version: 1, env }, NOW + 20 * DAY_MS)).toEqual(record);
  });

  test("a batched record is sealed without a strategy and round-trips as its group", async () => {
    const task = queued();
    const record: TaskRecord = {
      version: 1,
      task: { ...task, spec: { ...task.spec, batch: { id: crypto.randomUUID(), index: 3 } } },
    };
    const env = await sealTaskRecord(key, APP_ID, record);
    expect(await openTaskRecord(key, { key: taskKey(task.id), version: 1, env }, NOW)).toEqual(record);
  });

  test("a record an older writer sealed with a sequential or parallel batch strategy opens as a plain group", async () => {
    for (const strategy of [{ mode: "sequential" }, { mode: "parallel", max: 2 }, { mode: "auto" }]) {
      const task = queued();
      // Raw, as the older writer's sealer emitted it: this build's types cannot carry the old strategy.
      const raw = {
        version: 1,
        task: { ...task, spec: { ...task.spec, batch: { id: crypto.randomUUID(), index: 1, strategy } } },
      };
      const env = await sealAtRest(key, { to: SCHEDULER_ID, from: APP_ID }, AT_REST_OPS.task, raw);
      const read = await openTaskRecord(key, { key: taskKey(task.id), version: 1, env }, NOW);
      if (typeof read === "string") throw new Error(`unreadable: ${read}`);
      expect(read.task.spec.batch).toEqual({ id: raw.task.spec.batch.id, index: 1 });
      expect(read.task.spec.batch).not.toHaveProperty("strategy");
    }
  });

  test("another key, another op or another addressee is unopenable", async () => {
    const task = queued();
    const stored = { key: taskKey(task.id), version: 1 };
    const foreign = await sealTaskRecord(otherKey, APP_ID, { version: 1, task });
    // Authentic bytes of another kind: a `status` beat holding a task-shaped body.
    const wrongOp = await sealAtRest(key, { to: SCHEDULER_ID, from: APP_ID }, "status", { version: 1, task });
    const toApp = await sealAtRest(key, { to: APP_ID, from: APP_ID }, "task", { version: 1, task });
    for (const env of [foreign, wrongOp, toApp]) {
      expect(await openTaskRecord(key, { ...stored, env }, NOW)).toBe("unopenable");
    }
  });

  test("an authentic blob put back at another version or under another key is refused by the binding", async () => {
    const task = queued();
    const original = await sealTaskRecord(key, APP_ID, { version: 1, task });
    // Rollback: the version-1 blob put back after the leader moved the task to version 3.
    expect(await openTaskRecord(key, { key: taskKey(task.id), version: 3, env: original }, NOW)).toBe(
      "version_mismatch",
    );
    // Re-filed: the same blob created under a fresh key, to run the task twice.
    expect(await openTaskRecord(key, { key: taskKey(crypto.randomUUID()), version: 1, env: original }, NOW)).toBe(
      "key_mismatch",
    );
    const running = await sealTaskRecord(key, SCHEDULER_ID, { version: 1, task: { ...task, state: "running" } });
    expect(await openTaskRecord(key, { key: taskKey(task.id), version: 1, env: running }, NOW)).toBe(
      "created_unqueued",
    );
  });

  test("an account pin or an avoid list is sealed with the sentinel an older leader refuses; the rest without", async () => {
    const at = (value: unknown, name: string): unknown =>
      typeof value === "object" && value !== null ? Object.entries(value).find(([k]) => k === name)?.[1] : undefined;
    // What every leader before `pinAccount` ran on a spec's pin, copied from the previous release's shared/src/parse.ts (e0e3b56):
    // `isPlacementField` (650-652), `parsePin` (660-666), and the `pinned === null` arm of `parseTaskSpec` (717).
    const olderIsPlacementField = (value: unknown): boolean =>
      typeof value === "string" && value.length <= TASK_SPEC_LIMITS.placement && value !== "";
    const olderParsePin = (value: unknown): object | null => {
      if (typeof value !== "object" || value === null) return null;
      const deviceId = at(value, "deviceId");
      const exclave = at(value, "exclave");
      if (deviceId !== undefined && typeof deviceId !== "string") return null;
      if (exclave !== undefined && !olderIsPlacementField(exclave)) return null;
      return { ...(deviceId === undefined ? {} : { deviceId }), ...(exclave === undefined ? {} : { exclave }) };
    };
    // parsePin null makes parseTaskSpec null: the whole record is unreadable to that leader.
    const olderPinParses = (pin: unknown): boolean => olderParsePin(pin) !== null;
    const sealedPin = async (spec: Task["spec"]): Promise<unknown> => {
      const task = { ...queued(), spec };
      const env = await sealTaskRecord(key, APP_ID, { version: 1, task });
      // Reopened through this build's reader, the spec is the one sealed: the sentinel never reaches it.
      expect(await openTaskRecord(key, { key: taskKey(task.id), version: 1, env }, NOW)).toEqual({ version: 1, task });
      const { payload } = await openAtRest(key, env, "task");
      return at(at(at(payload, "task"), "spec"), "pin");
    };
    const base = queued().spec;
    for (const spec of [
      { ...base, pin: { account: "org:acct" } },
      { ...base, avoid: ["dev-b"] },
      { ...base, pin: { deviceId: "dev-a" }, avoid: ["dev-b"] },
    ]) {
      const pin = await sealedPin(spec);
      expect(pin).toMatchObject({ exclave: PIN_SENTINEL });
      expect(olderPinParses(pin)).toBe(false);
    }
    // Nothing an older leader can keep is sealed differently than before.
    expect(await sealedPin(base)).toBeUndefined();
    expect(await sealedPin({ ...base, pin: { deviceId: "dev-a" } })).toEqual({ deviceId: "dev-a" });
  });

  test("a manifest is sealed with the dep sentinel an older leader refuses, and reads back without it", async () => {
    const attachments = [
      {
        id: "0b6f0c9e-1a2b-4c3d-8e9f-001122334455",
        name: "trace.txt",
        type: "text/plain",
        size: 12,
        hash: "A".repeat(43),
      },
    ];
    const base = queued();
    const sealedDeps = async (spec: Task["spec"]): Promise<unknown> => {
      const task = { ...base, spec };
      const env = await sealTaskRecord(key, APP_ID, { version: 1, task });
      expect(await openTaskRecord(key, { key: taskKey(task.id), version: 1, env }, NOW)).toEqual({ version: 1, task });
      const { payload } = await openAtRest(key, env, "task");
      return field(field(field(payload, "task"), "spec"), "deps");
    };
    // Every leader's dep parser since task records began refuses a dep whose task is no task id,
    // and one malformed dep nulls its spec: such a leader holds the record unreadable.
    const olderDepParses = (dep: unknown): boolean => isTaskId(field(dep, "task"));
    const withDeps = { ...base.spec, attachments, deps: [{ task: "t-1", after: "opened" as const }] };
    for (const spec of [{ ...base.spec, attachments }, withDeps]) {
      // oxlint-disable-next-line no-await-in-loop -- one spec at a time
      const deps = await sealedDeps(spec);
      expect(deps).toEqual([...(spec.deps ?? []), ATTACHMENTS_DEP_SENTINEL]);
      expect(Array.isArray(deps) && deps.every(olderDepParses)).toBe(false);
    }
    // Without a manifest nothing changes.
    expect(await sealedDeps(base.spec)).toBeUndefined();
    expect(await sealedDeps({ ...base.spec, deps: withDeps.deps })).toEqual(withDeps.deps);
  });

  test("`requires` is sealed with its own dep sentinel, both sentinels beside a manifest, and reads back without them", async () => {
    const attachments = [
      { id: "0b6f0c9e-1a2b-4c3d-8e9f-001122334455", name: "t.txt", type: "text/plain", size: 1, hash: "A".repeat(43) },
    ];
    const base = queued();
    const sealedDeps = async (spec: Task["spec"]): Promise<unknown> => {
      const task = { ...base, spec };
      const env = await sealTaskRecord(key, APP_ID, { version: 1, task });
      // Reopened through this build's reader, the spec is the one sealed: no sentinel reaches it.
      expect(await openTaskRecord(key, { key: taskKey(task.id), version: 1, env }, NOW)).toEqual({ version: 1, task });
      const { payload } = await openAtRest(key, env, "task");
      return field(field(field(payload, "task"), "spec"), "deps");
    };
    const olderDepParses = (dep: unknown): boolean => isTaskId(field(dep, "task"));
    const requires = ["atlas"];
    const real = [{ task: "t-1", after: "done" as const }];
    const alone = await sealedDeps({ ...base.spec, requires });
    expect(alone).toEqual([REQUIRES_DEP_SENTINEL]);
    expect(Array.isArray(alone) && alone.every(olderDepParses)).toBe(false);
    expect(await sealedDeps({ ...base.spec, requires, deps: real })).toEqual([...real, REQUIRES_DEP_SENTINEL]);
    expect(await sealedDeps({ ...base.spec, requires, attachments })).toEqual([
      ATTACHMENTS_DEP_SENTINEL,
      REQUIRES_DEP_SENTINEL,
    ]);
    expect(await sealedDeps({ ...base.spec, requires, attachments, deps: real })).toEqual([
      ...real,
      ATTACHMENTS_DEP_SENTINEL,
      REQUIRES_DEP_SENTINEL,
    ]);
    // Without `requires` the manifest's sentinel stands alone, and no deps are invented.
    expect(await sealedDeps({ ...base.spec, attachments })).toEqual([ATTACHMENTS_DEP_SENTINEL]);
    expect(await sealedDeps(base.spec)).toBeUndefined();
  });

  describe("`tags`", () => {
    const tagged = (tags: Readonly<Record<string, string>>, over: Partial<Task["spec"]> = {}): Task => {
      const base = queued();
      return { ...base, spec: { ...base.spec, tags, ...over } };
    };
    const open = async (task: Task, version: number, payload?: unknown): Promise<unknown> => {
      const env =
        payload === undefined
          ? await sealTaskRecord(key, APP_ID, { version, task })
          : await sealAtRest(key, { to: SCHEDULER_ID, from: APP_ID }, "task", payload);
      return openTaskRecord(key, { key: taskKey(task.id), version, env }, NOW);
    };
    const sealedDeps = async (task: Task): Promise<unknown> => {
      const env = await sealTaskRecord(key, APP_ID, { version: 2, task });
      const { payload } = await openAtRest(key, env, "task");
      return field(field(field(payload, "task"), "spec"), "deps");
    };
    // The previous release's dep reader (52544564, `parseDep`): a dep is a task id and an `after` it knows.
    const olderDepParses = (dep: unknown): boolean =>
      isTaskId(field(dep, "task")) && ["opened", "merged", "done"].includes(String(field(dep, "after")));

    test("seals with the sentinel in deps, an older dep reader refuses it, and it reads back equal to what was sealed", async () => {
      const task = tagged({ "creator.ref": "linear:ENG-1", "owner.label": "mine" });
      const deps = await sealedDeps(task);
      expect(deps).toEqual([TAGS_DEP_SENTINEL]);
      expect(Array.isArray(deps) && deps.every(olderDepParses)).toBe(false);
      expect(await open(task, 2)).toEqual({ version: 2, task });
      const real = [{ task: "t-1", after: "done" as const }];
      expect(await sealedDeps(tagged({ "creator.ref": "linear:ENG-1" }, { deps: real }))).toEqual([
        ...real,
        TAGS_DEP_SENTINEL,
      ]);
    });

    test("beside a manifest and `requires`, or beside `requires` and `succeeds`, every sentinel is sealed in order and dropped on read", async () => {
      const attachments = [
        {
          id: "0b6f0c9e-1a2b-4c3d-8e9f-001122334455",
          name: "t.txt",
          type: "text/plain",
          size: 1,
          hash: "A".repeat(43),
        },
      ];
      const at = { deviceId: "a", exclave: "main", clone: "app" };
      const real = [{ task: "t-1", after: "done" as const }];
      const tags = { "creator.ref": "linear:ENG-1", "owner.label": "mine" };
      const files = tagged(tags, { attachments, requires: ["atlas"], deps: real });
      expect(await sealedDeps(files)).toEqual([
        ...real,
        ATTACHMENTS_DEP_SENTINEL,
        REQUIRES_DEP_SENTINEL,
        TAGS_DEP_SENTINEL,
      ]);
      expect(await open(files, 2)).toEqual({ version: 2, task: files });
      // A successor carries no manifest (`parseTaskSpec` refuses the pair), so its three never meet the fourth.
      const successor = tagged(tags, {
        requires: ["atlas"],
        succeeds: { task: "t-0", account: "org:a", trigger: "manual", at },
      });
      expect(await sealedDeps(successor)).toEqual([REQUIRES_DEP_SENTINEL, SUCCESSOR_DEP_SENTINEL, TAGS_DEP_SENTINEL]);
      expect(await open(successor, 2)).toEqual({ version: 2, task: successor });
    });

    test("a payload carrying the sentinel without tags is malformed, and tags without the sentinel read", async () => {
      const task = tagged({ "creator.ref": "linear:ENG-1" });
      const { spec, ...rest } = task;
      const { tags: _tags, ...bare } = spec;
      expect(await open(task, 2, { version: 2, task: { ...rest, spec: { ...bare, deps: [TAGS_DEP_SENTINEL] } } })).toBe(
        "malformed",
      );
      expect(await open(task, 2, { version: 2, task })).toEqual({ version: 2, task });
    });

    test("a record whose only tag this build drops reads with no tags, and is not nulled", async () => {
      const task = tagged({ "seance.x": "1" });
      const read = await open(task, 2, {
        version: 2,
        task: { ...task, spec: { ...task.spec, deps: [TAGS_DEP_SENTINEL] } },
      });
      if (typeof read === "string" || typeof read !== "object" || read === null) throw new Error(`unreadable: ${read}`);
      expect(field(field(field(read, "task"), "spec"), "tags")).toBeUndefined();
    });

    test("a version-1 record keeps only its creator tags, and version 2 keeps the owner's too", async () => {
      const tags = { "creator.ref": "linear:ENG-1", "owner.label": "mine" };
      const task = tagged(tags);
      expect(await open(task, 1)).toEqual({
        version: 1,
        task: { ...task, spec: { ...task.spec, tags: { "creator.ref": "linear:ENG-1" } } },
      });
      expect(await open(task, 2)).toEqual({ version: 2, task });
    });

    test("a legacy `linear` with no tags re-seals with no sentinel, keeps `linear`, and joins as `creator.ref`", async () => {
      const base = queued();
      const task: Task = {
        ...base,
        spec: { ...base.spec, linear: { issue: "ENG-1", url: "https://linear.app/x/issue/ENG-1" } },
      };
      const deps = await sealedDeps(task);
      expect(deps).toBeUndefined();
      expect(await open(task, 2)).toEqual({ version: 2, task });
      const joined = joinTags(taskTagEntries(task.spec, task.createdAt));
      expect(joined["creator.ref"]).toEqual({ value: "linear:ENG-1", at: task.createdAt, scope: "task" });
      expect(joined["creator.ref-url"]?.value).toBe("https://linear.app/x/issue/ENG-1");
    });
  });

  test("a continuation keeps its mode and link through seal and open; the link without the mode is unreadable", async () => {
    const at = { deviceId: "dev-a", exclave: "default", clone: "app" };
    const base = queued();
    const task: Task = { ...base, spec: { ...base.spec, mode: "continue", continues: { task: "t-old", at } } };
    const read = async (t: Task): Promise<unknown> => {
      const env = await sealTaskRecord(key, APP_ID, { version: 1, task: t });
      return openTaskRecord(key, { key: taskKey(t.id), version: 1, env }, NOW);
    };
    expect(await read(task)).toEqual({ version: 1, task });
    // What an older leader's parse would have left: the field it cannot know is dropped with the mode refused,
    // so the pair never reads half-way here either.
    expect(await read({ ...task, spec: { ...task.spec, mode: "worktree" } })).toBe("malformed");
  });

  test("a body that opens but is no task record is malformed", async () => {
    const id = crypto.randomUUID();
    const env = await sealAtRest(key, { to: SCHEDULER_ID, from: APP_ID }, "task", { version: 1, task: { id } });
    expect(await openTaskRecord(key, { key: taskKey(id), version: 1, env }, NOW)).toBe("malformed");
  });

  describe("`agent`", () => {
    const open = async (payload: unknown, id: string): Promise<unknown> => {
      const env = await sealAtRest(key, { to: SCHEDULER_ID, from: APP_ID }, "task", payload);
      return openTaskRecord(key, { key: taskKey(id), version: 1, env }, NOW);
    };
    const sealed = async (task: Task): Promise<unknown> => {
      const env = await sealTaskRecord(key, APP_ID, { version: 1, task });
      return (await openAtRest(key, env, "task")).payload;
    };
    const codex = (over: Partial<Task["spec"]> = {}): Task => {
      const base = queued();
      return { ...base, spec: { ...base.spec, agent: "codex", autonomy: "auto", ...over } };
    };
    // The previous release's dep reader (`parseDep`): a dep is a task id and an `after` it knows.
    const olderDepParses = (dep: unknown): boolean =>
      isTaskId(field(dep, "task")) && ["opened", "merged", "done"].includes(String(field(dep, "after")));

    test("seals the sentinel after the others, an older dep reader refuses it, and it reads back equal", async () => {
      const task = codex();
      const deps = field(field(field(await sealed(task), "task"), "spec"), "deps");
      expect(deps).toEqual([AGENT_DEP_SENTINEL]);
      expect(Array.isArray(deps) && deps.every(olderDepParses)).toBe(false);
      expect(await open(await sealed(task), task.id)).toEqual({ version: 1, task });
      const real = [{ task: "t-1", after: "done" as const }];
      const tagged = codex({ deps: real, requires: ["atlas"], tags: { "creator.ref": "linear:ENG-1" } });
      expect(field(field(field(await sealed(tagged), "task"), "spec"), "deps")).toEqual([
        ...real,
        REQUIRES_DEP_SENTINEL,
        TAGS_DEP_SENTINEL,
        AGENT_DEP_SENTINEL,
      ]);
      expect(await open(await sealed(tagged), tagged.id)).toEqual({ version: 1, task: tagged });
    });

    test("a family adds its own dep marker and reads back as the family", async () => {
      const task = codex({ model: "astra" });
      const record = await sealed(task);
      expect(field(field(field(record, "task"), "spec"), "deps")).toEqual([
        AGENT_DEP_SENTINEL,
        CODEX_FAMILY_DEP_SENTINEL,
      ]);
      expect(await open(record, task.id)).toEqual({ version: 1, task });
      expect(olderDepParses(CODEX_FAMILY_DEP_SENTINEL)).toBe(false);
    });

    test("a Claude record seals byte for byte as before: `claude` is dropped and no sentinel is added", async () => {
      const task = queued();
      const said = { ...task, spec: { ...task.spec, agent: "claude" } };
      expect(await sealed(task)).toEqual({ version: 1, task });
      expect(await open({ version: 1, task: said }, task.id)).toEqual({ version: 1, task });
    });

    test("the sentinel without `agent` is malformed, and an agent this build does not know nulls the spec", async () => {
      const task = codex();
      const { agent: _agent, ...bare } = task.spec;
      const stripped = { ...task, spec: { ...bare, deps: [AGENT_DEP_SENTINEL] } };
      expect(await open({ version: 1, task: stripped }, task.id)).toBe("malformed");
      const unknown = { ...task, spec: { ...task.spec, agent: "agy", deps: [AGENT_DEP_SENTINEL] } };
      expect(await open({ version: 1, task: unknown }, task.id)).toBe("malformed");
    });

    test("a record carrying what V1 refuses beside it stays readable", async () => {
      const task = codex({ effort: "max", model: "gpt-5-codex", autonomy: "steer", plan: true });
      expect(await open(await sealed(task), task.id)).toEqual({ version: 1, task });
    });
  });
});

describe("a task listing", () => {
  test("reports a key outside task: and every copy of a repeated key; the rest open", async () => {
    const good = queued();
    const twice = queued();
    const outside = queued();
    const env = (task: Task) => sealTaskRecord(key, APP_ID, { version: 1, task });
    const copy = { key: taskKey(twice.id), version: 1, env: await env(twice) };
    const records = [
      { key: taskKey(good.id), version: 1, env: await env(good) },
      copy,
      { ...copy, env: await env(twice) },
      { key: `queue:${outside.id}`, version: 1, env: await env(outside) },
    ];
    const { tasks, unreadable } = await openTaskListing(key, records, NOW);
    expect(tasks).toEqual([{ version: 1, task: good }]);
    expect(unreadable.map((u) => [u.key, u.reason])).toEqual([
      [taskKey(twice.id), "key_mismatch"],
      [taskKey(twice.id), "key_mismatch"],
      [`queue:${outside.id}`, "key_mismatch"],
    ]);
  });
});

describe("queuedTask", () => {
  test("is a version-1 queued task that binds, with a minted id unless one is given", async () => {
    const spec = { repo: "git@github.com:m/seance.git", mode: "worktree" } as const;
    const task = queuedTask(spec, NOW);
    expect(task).toEqual({ id: task.id, spec, state: "queued", createdAt: NOW });
    expect(queuedTask(spec, NOW).id).not.toBe(task.id);
    const env = await sealTaskRecord(key, APP_ID, { version: 1, task });
    expect(await openTaskRecord(key, { key: taskKey(task.id), version: 1, env }, NOW)).toEqual({ version: 1, task });
    expect(queuedTask(spec, NOW, "fixed").id).toBe("fixed");
  });
});
