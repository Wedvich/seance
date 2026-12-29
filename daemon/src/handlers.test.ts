import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_ID,
  BRANCH_MAX_LENGTH,
  METRIC_NAMES,
  parseMetricsReply,
  parseUsageReply,
  RequestFailure,
  REPLY_JSON_BUDGET,
  SCHEDULER_CLIENT,
  SCHEDULER_ID,
  type DespawnResponse,
  type MetricsReply,
  type OpName,
  type Plain,
  type RelayState,
  type RepoEntry,
  type SessionEntry,
  type SessionsResponse,
  type SpawnRequest,
  type SpawnResponse,
  type TaskProgress,
  parseTaskProgressList,
} from "@seance/shared";
import type { AppRelay } from "./app-relay.ts";
import type { AuditSink } from "./audit.ts";
import { createBackend } from "./backend-default.ts";
import { SpawnFailure, type Continuation, type SessionBackend } from "./backend.ts";
import type { Config } from "./config.ts";
import {
  createHandler,
  createLocalOps,
  fitProgress,
  type HandlerContext,
  type MachineAvailability,
  type TaskLaunches,
} from "./handlers.ts";
import { termFleet } from "./leader-adapters.ts";
import { UsageStore } from "./usage-store.ts";
import { LaunchLedger, LEDGER_MAX_AGE_MS } from "./launch-ledger.ts";
import { MetricsStore, type Sample } from "./metrics-store.ts";
import { EndedTasks, LaunchesClosed } from "./session-events.ts";
import { availabilityChange, closedOf, type CloseMode, type State } from "./state.ts";

// The audit trail is what's under test, so collect it at the seam the daemon
// injects rather than off stdout, which is only where daemonSink happens to
// put it.
const lines: string[] = [];
const collect: AuditSink = (line) => void lines.push(line);

beforeEach(() => {
  lines.length = 0;
});

const REPOS: readonly RepoEntry[] = [{ name: "myrepo", path: "/repos/myrepo", defaultBranch: "main" }];

// The real backend, as everywhere in the daemon suite — every scenario below
// names a repo the scan set doesn't hold, so the failure lands before tmux.
const CONFIG: Config = {
  name: "TestMac",
  relayUrl: "ws://localhost/daemon",
  bearerToken: "test-bearer",
  psk: "",
  repoRoots: ["/repos"],
  tmuxSession: "main",
};

const ctx: HandlerContext = {
  // Nothing here reaches a real spawn; a home that isn't one keeps it that way.
  backend: createBackend(CONFIG, { home: "/nonexistent/seance-home" }),
  getRepos: () => REPOS,
  rescan: () => Promise.resolve(REPOS),
  auditSink: collect,
};

const request = (op: OpName, payload: unknown): Plain => ({ id: "req-1", ts: Date.now(), op, payload });

const logged = (): string => lines.join("\n");

// "nope" fails the repo lookup before any git or tmux work, so the audit path
// is exercised without a machine underneath it.
const spawnNope = (extra: Record<string, unknown> = {}): Plain =>
  request("spawn", { repo: "nope", mode: "worktree", ...extra });

describe("relay ops are audited", () => {
  test("every op is recorded, not just spawn — enumeration at 3am is the same signal", async () => {
    await createHandler(ctx)(request("rescan", {}));
    expect(logged()).toContain('audit request origin=relay op="rescan" id="req-1"');
  });

  test("the origin rides every request line, so a local op is not mistaken for a relayed one", async () => {
    await createHandler(ctx, "local")(request("sessions", {}));
    expect(logged()).toContain('audit request origin=local op="sessions" id="req-1"');
  });

  test("a relay spawn is tagged as such, so it is distinguishable from one typed at the machine", async () => {
    await createHandler(ctx)(spawnNope());
    expect(logged()).toContain('audit spawn origin=relay repo="nope" mode=worktree');
  });

  test("the outcome carries the structured failure code", async () => {
    await createHandler(ctx)(spawnNope());
    expect(logged()).toContain("audit spawn origin=relay failed code=repo_not_found");
  });

  test("a malformed payload is recorded as rejected rather than passing silently", async () => {
    await createHandler(ctx)(request("spawn", { repo: "", mode: "nonsense" }));
    expect(logged()).toContain("audit spawn origin=relay rejected");
  });

  // The string-key loop in isSpawnRequest cannot see a boolean field, so this is
  // the only thing standing between a truthy "false" and a plan-mode spawn.
  test("a non-boolean plan is rejected rather than coerced", async () => {
    await createHandler(ctx)(spawnNope({ plan: "yes" }));
    expect(logged()).toContain("audit spawn origin=relay rejected");
  });

  // Claude is the field's absence: any agent but `codex` must never start as Claude instead.
  test("a spawn naming an agent other than codex is rejected", async () => {
    for (const agent of ["claude", "Codex", 1]) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      await createHandler(ctx)(spawnNope({ agent }));
      expect(logged()).toContain("audit spawn origin=relay rejected");
    }
  });

  // The level reaches the window's environment, so anything outside the closed set must stop here.
  test("an autonomy outside the levels, or contradicting plan, is rejected", async () => {
    for (const fields of [
      { autonomy: "yolo" },
      { autonomy: "" },
      { autonomy: 1 },
      { autonomy: "auto", plan: true },
      { autonomy: "checkpoint", plan: true },
      { autonomy: "steer", plan: false },
    ]) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      await createHandler(ctx)(spawnNope(fields));
      expect(logged()).toContain("audit spawn origin=relay rejected");
    }
  });

  test("a taskId outside its bounds is rejected before the backend sees it", async () => {
    for (const taskId of ["", "a b", "x".repeat(65), "t;rm", 7]) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      await createHandler(ctx)(spawnNope({ taskId }));
      expect(logged()).toContain("audit spawn origin=relay rejected");
    }
  });

  test("a baseBranch git would not take as a branch name, or beside a mode with no worktree, is rejected", async () => {
    for (const fields of [
      ...["", "-x", "a..b", "a b", "HEAD", "a.lock", "x".repeat(BRANCH_MAX_LENGTH + 1), 7].map((baseBranch) => ({
        baseBranch,
        mode: "worktree",
      })),
      // Dropped beside these, the session would start from the default branch.
      { baseBranch: "owner/pen-1-stack", mode: "here" },
      { baseBranch: "owner/pen-1-stack", mode: "continue", continues: "t-1", taskId: "t-2" },
      // `noBase` is only ever `true`, and never beside a base it contradicts.
      { noBase: false, mode: "worktree" },
      { noBase: "yes", mode: "worktree" },
      { noBase: true, baseBranch: "owner/pen-1-stack", mode: "worktree" },
    ]) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      await createHandler(ctx)(spawnNope(fields));
      expect(logged(), JSON.stringify(fields)).toContain("audit spawn origin=relay rejected");
    }
  });

  test("a malformed manifest is rejected, never dropped: a session must not start without its files", async () => {
    const ref = { id: "0b6f0c9e-1a2b-4c3d-8e9f-001122334455", name: "a.png", type: "image/png", size: 1 };
    const good = [{ ...ref, hash: "A".repeat(43) }];
    for (const extra of [
      { attachments: [{ ...ref, hash: "short" }] },
      { attachments: [] },
      { attachments: "a.png" },
      // A continuation finds its directories by worktree and carries none.
      { attachments: good, mode: "continue", continues: "t-1", taskId: "t-2" },
    ]) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      await createHandler(ctx)(spawnNope(extra));
      expect(logged()).toContain("audit spawn origin=relay rejected");
    }
  });

  test("a daemon with no fetcher refuses attachments even from the scheduler, before anything runs", async () => {
    const ref = {
      id: "0b6f0c9e-1a2b-4c3d-8e9f-001122334455",
      name: "a.png",
      type: "image/png",
      size: 1,
      hash: "A".repeat(43),
    };
    const reply = await createLocalOps(ctx, "leader").spawn({
      repo: "nope",
      mode: "here",
      client: SCHEDULER_CLIENT,
      taskId: "t-1",
      attachments: [ref],
    });
    expect(reply).toMatchObject({ ok: false, code: "attachment_unavailable" });
    expect(logged()).toContain("audit spawn origin=leader failed code=attachment_unavailable");
  });

  test("a newline in a wire value cannot forge an audit line", async () => {
    await createHandler(ctx)(request("spawn", { repo: 'x\ninfo audit spawn ok window="gotcha"', mode: "here" }));
    expect(logged()).not.toContain('window="gotcha"');
    expect(logged()).toContain("\\n");
  });
});

const SPAWNED: SessionEntry = { window: "late-riser", repo: "myrepo", path: "/repos/myrepo" };

/**
 * A backend whose spawn succeeds and reports whether the window registered in
 * time; its session list holds the window exactly when it did. Implementing
 * the seam rather than mocking past it: an alternative backend is what
 * `SessionBackend` is for.
 */
function fakeBackend(registered: boolean): { readonly backend: SessionBackend; readonly calls: () => number } {
  let calls = 0;
  return {
    calls: () => calls,
    backend: {
      spawn: () => Promise.resolve({ window: SPAWNED.window, path: SPAWNED.path, registered, handle: "@7" }),
      sessions: () => {
        calls += 1;
        return Promise.resolve(registered ? [SPAWNED] : []);
      },
      doctor: () => Promise.resolve([]),
    },
  };
}

async function spawnReply(backend: SessionBackend): Promise<SpawnResponse> {
  const reply = await createHandler({ ...ctx, backend })(request("spawn", { repo: "myrepo", mode: "here" }));
  if (reply === null) throw new Error("spawn produced no reply");
  return reply.payload as SpawnResponse;
}

describe("the spawn ack carries the window it announced", () => {
  test("the session list is read once, after the backend saw the window register", async () => {
    const up = fakeBackend(true);
    const payload = await spawnReply(up.backend);
    if (!payload.ok) throw new Error(`expected ok, got ${payload.message}`);
    // The app writes this list straight into its cache: short by one here and
    // the machine reads as idle until something else refreshes it.
    expect(payload.sessions).toEqual([SPAWNED]);
    expect(up.calls()).toBe(1);
  });

  test("a session that never registers still answers, with the list as it stands", async () => {
    const never = fakeBackend(false);
    const payload = await spawnReply(never.backend);
    if (!payload.ok) throw new Error(`expected ok, got ${payload.message}`);
    expect(payload.sessions).toEqual([]);
    // …and says so, rather than letting the empty list read as an idle machine.
    expect(payload.note).toContain("never registered");
    // The flag, not the prose, is what stops the clients claiming it is running.
    expect(payload.pending).toBe(true);
  });

  test("the note carries the screen, so the phone reads the dialog it is stuck on", async () => {
    const never = fakeBackend(false);
    const asked: string[] = [];
    const payload = await spawnReply({
      ...never.backend,
      capture: (handle) => {
        asked.push(handle);
        return Promise.resolve("Do you trust the files in this folder?");
      },
    });
    if (!payload.ok) throw new Error(`expected ok, got ${payload.message}`);
    expect(asked).toEqual(["@7"]);
    expect(payload.note).toContain("Do you trust the files in this folder?");
    // The handle is backend-scoped; a wire payload carrying a tmux window id is a leak.
    expect(payload).not.toHaveProperty("handle");
  });

  test("a registered session says nothing extra and never reads the screen", async () => {
    const prompt = fakeBackend(true);
    let captured = false;
    const payload = await spawnReply({
      ...prompt.backend,
      capture: () => {
        captured = true;
        return Promise.resolve("should not be asked");
      },
    });
    if (!payload.ok) throw new Error(`expected ok, got ${payload.message}`);
    expect(payload.note).toBeUndefined();
    expect(payload.pending).toBeUndefined();
    expect(captured).toBe(false);
  });
});

describe("a spawn for a task already running", () => {
  const running: SessionBackend = {
    spawn: () => Promise.reject(new SpawnFailure("task_running", "task t-1 is already running in fix", "%12")),
    sessions: () => Promise.resolve([]),
    doctor: () => Promise.resolve([]),
  };

  test("is refused with the code and the running session's id, and the trail names both the task and that session", async () => {
    const reply = await createHandler({ ...ctx, backend: running })(
      request("spawn", { repo: "myrepo", mode: "here", taskId: "t-1" }),
    );
    expect(reply?.payload).toEqual({
      ok: false,
      code: "task_running",
      message: "task t-1 is already running in fix",
      id: "%12",
    });
    expect(logged()).toContain('mode=here title="" model=');
    expect(logged()).toContain('task="t-1" prompt=none');
    expect(logged()).toContain('audit spawn origin=relay failed code=task_running target="%12"');
  });

  test("an untracked spawn's lines carry no task, and its failures no target", async () => {
    await createHandler(ctx)(spawnNope());
    expect(logged()).not.toContain("task=");
    expect(logged()).not.toContain("target=");
  });
});

/** A backend whose sessions are whatever `live` holds, and whose spawn runs `onSpawn` first. */
function taskBackend(onSpawn: (spawn: SpawnRequest) => Promise<void>) {
  const live: SessionEntry[] = [];
  const backend: SessionBackend = {
    spawn: async (spawn) => {
      await onSpawn(spawn);
      live.push({ id: `%${live.length + 1}`, window: "w", repo: "myrepo", path: "/p", taskId: spawn.taskId });
      return { window: "w", path: "/p", registered: true, handle: "@1" };
    },
    sessions: () => Promise.resolve([...live]),
    doctor: () => Promise.resolve([]),
  };
  return { backend, live };
}

/** A backend whose every spawn fails with `failure`. */
function failing(failure: Error): SessionBackend {
  return {
    spawn: () => Promise.reject(failure),
    sessions: () => Promise.resolve([]),
    doctor: () => Promise.resolve([]),
  };
}

const spawnTask = (taskId: string): Plain => request("spawn", { repo: "myrepo", mode: "here", taskId });

/** As the scheduler asks, unless `from` says otherwise (null: no sealer): it alone gets `ended` and `ledgerSince`. */
async function sessionsOf(
  handle: (plain: Plain, from?: string) => Promise<Plain | null>,
  from: string | null = SCHEDULER_ID,
): Promise<SessionsResponse> {
  const reply = await handle(request("sessions", {}), from ?? undefined);
  return reply?.payload as SessionsResponse;
}

describe("a task's launch is recorded before it runs", () => {
  test("on the ledger as the spawn runs; listed in `ended` once no session carries it, beside the ledger's since", async () => {
    const ledger = LaunchLedger.memory(() => 1_000);
    const tasks = new EndedTasks(ledger);
    let seen: readonly string[] = [];
    const { backend, live } = taskBackend(() => {
      seen = ledger.ids();
      return Promise.resolve();
    });
    const handle = createHandler({ ...ctx, backend, tasks });
    await handle(spawnTask("t-1"));
    expect(seen).toEqual(["t-1"]);

    let reply = await sessionsOf(handle);
    expect(reply.ended).toBeUndefined();
    expect(reply.ledgerSince).toBe(1_000);
    live.length = 0;
    reply = await sessionsOf(handle);
    expect(reply.ended).toEqual(["t-1"]);
  });

  test("a session still listed past the ledger's week stays launched here; once gone it ages out from its last listing", async () => {
    const clock = { now: 1_000 };
    const ledger = LaunchLedger.memory(() => clock.now);
    const tasks = new EndedTasks(ledger);
    const { backend, live } = taskBackend(() => Promise.resolve());
    const handle = createHandler({ ...ctx, backend, tasks });
    await handle(spawnTask("long"));

    // Any caller's listing counts, an app's refresh as much as the scheduler's sweep.
    clock.now += LEDGER_MAX_AGE_MS - 1;
    await sessionsOf(handle, null);
    clock.now += LEDGER_MAX_AGE_MS - 1;
    await sessionsOf(handle);
    expect(tasks.launched("long")).toBe(true);
    expect(tasks.launchedAt("long")).toBe(1_000);

    live.length = 0;
    expect((await sessionsOf(handle)).ended).toEqual(["long"]);
    clock.now += LEDGER_MAX_AGE_MS + 1;
    await sessionsOf(handle);
    expect(tasks.launched("long")).toBe(false);
  });

  test("a refusal leaves the ledger; task_running and a crash keep it, and the note of the launch they left", async () => {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger);
    // The earlier launch's progress, PR URL included: the mod sends it once, so wiping it loses it for good.
    for (const id of ["dup", "crashed"]) {
      await ledger.record(id);
      await ledger.note(id, {
        repo: "/r",
        path: `/r/.claude/worktrees/${id}`,
        branch: `worktree-${id}`,
        ahead: true,
        pushed: true,
        prUrl: "https://example.test/org/r/pull/1",
      });
    }
    const before = ledger.notes();
    expect(before).toHaveLength(2);
    await createHandler({ ...ctx, backend: failing(new SpawnFailure("repo_not_found", "gone")), tasks })(
      spawnTask("refused"),
    );
    await createHandler({ ...ctx, backend: failing(new SpawnFailure("task_running", "already", "%3")), tasks })(
      spawnTask("dup"),
    );
    await createHandler({ ...ctx, backend: failing(new Error("boom")), tasks })(spawnTask("crashed"));
    expect((await sessionsOf(createHandler({ ...ctx, tasks }))).ended).toEqual(["dup", "crashed"]);
    expect(ledger.notes()).toEqual(before);
  });

  test("the scheduler's sessions reply waits for a spawn in flight, so the task is never in neither list", async () => {
    const gate = Promise.withResolvers<void>();
    const { backend } = taskBackend(() => gate.promise);
    const taskCtx = { ...ctx, backend, tasks: new EndedTasks(LaunchLedger.memory()) };
    const handle = createHandler(taskCtx);
    const spawning = handle(spawnTask("t-1"));
    await Bun.sleep(0);
    const answered: unknown[] = [];
    const overRelay = sessionsOf(handle).then((reply) => answered.push(reply));
    // The leader reaching its own machine, in process: the same wait.
    const inProcess = createLocalOps(taskCtx, "leader")
      .sessions()
      .then((reply) => answered.push(reply));
    await Bun.sleep(10);
    expect(answered).toEqual([]);
    gate.resolve();
    await Promise.all([spawning, overRelay, inProcess]);
    expect(answered).toMatchObject([{ sessions: [{ taskId: "t-1" }] }, { sessions: [{ taskId: "t-1" }] }]);
  });

  test("any other caller is answered while a spawn is in flight, with neither field", async () => {
    const gate = Promise.withResolvers<void>();
    const { backend } = taskBackend(() => gate.promise);
    const tasks = new EndedTasks(LaunchLedger.memory());
    const relay = createHandler({ ...ctx, backend, tasks });
    const spawning = relay(spawnTask("t-1"));
    await Bun.sleep(0);
    try {
      // An app over the relay, and the local socket (MCP, the CLI), which passes no sealer.
      const replies = [
        await sessionsOf(relay, APP_ID),
        await sessionsOf(createHandler({ ...ctx, backend, tasks }, "local"), null),
      ];
      for (const reply of replies) {
        expect(reply.sessions).toEqual(expect.any(Array));
        expect(reply.ended).toBeUndefined();
        expect(reply.ledgerSince).toBeUndefined();
      }
    } finally {
      gate.resolve();
      await spawning;
    }
  });

  test("a launch the ledger cannot record is refused before the backend runs", async () => {
    let spawned = false;
    const { backend } = taskBackend(() => {
      spawned = true;
      return Promise.resolve();
    });
    const tasks: TaskLaunches = {
      launch: () => Promise.reject(new Error("disk full")),
      launched: () => false,
      worktree: () => ({ refused: "no" }),
      continuation: () => ({ refused: "unused" }),
      closing: () => Promise.resolve(),
      settled: () => Promise.resolve(),
      report: () => ({ ended: [], ledgerSince: 0 }),
      progress: () => [],
    };
    const reply = await createHandler({ ...ctx, backend, tasks })(spawnTask("t-1"));
    expect(reply?.payload).toMatchObject({ ok: false, code: "launch_error" });
    expect(spawned).toBe(false);
    expect(logged()).toContain("audit spawn origin=relay failed code=launch_error");
  });

  test("a launch turned away by the restart drain is answered internal_error, never launch_error, and runs nothing", async () => {
    let spawned = false;
    const { backend } = taskBackend(() => {
      spawned = true;
      return Promise.resolve();
    });
    const tasks: TaskLaunches = {
      launch: () => Promise.reject(new LaunchesClosed()),
      launched: () => false,
      worktree: () => ({ refused: "no" }),
      continuation: () => ({ refused: "unused" }),
      closing: () => Promise.resolve(),
      settled: () => Promise.resolve(),
      report: () => ({ ended: [], ledgerSince: 0 }),
      progress: () => [],
    };
    const reply = await createHandler({ ...ctx, backend, tasks })(spawnTask("t-1"));
    expect(reply?.payload).toMatchObject({ ok: false, code: "internal_error" });
    expect(spawned).toBe(false);
    expect(logged()).toContain("audit spawn origin=relay failed code=internal_error");
    expect(logged()).not.toContain("launch_error");
  });

  test("a scheduler spawn after a real drain answers internal_error, leaves the ledger file as it was and runs nothing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "seance-drained-"));
    try {
      const path = join(dir, "launched.json");
      const tasks = new EndedTasks(await LaunchLedger.open(path));
      let spawns = 0;
      const { backend } = taskBackend(() => {
        spawns += 1;
        return Promise.resolve();
      });
      const handle = createHandler({ ...ctx, backend, tasks });
      expect((await handle(spawnTask("early"), SCHEDULER_ID))?.payload).toMatchObject({ ok: true });
      const before = await Bun.file(path).text();
      expect(await tasks.drain(1_000)).toBe(true);
      const reply = await handle(spawnTask("late"), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({ ok: false, code: "internal_error" });
      // The leader's own machine, in process, is turned away the same.
      expect(
        await createLocalOps({ ...ctx, backend, tasks }, "leader").spawn({
          repo: "myrepo",
          mode: "here",
          taskId: "late",
        }),
      ).toMatchObject({ ok: false, code: "internal_error" });
      expect(spawns).toBe(1);
      expect(await Bun.file(path).text()).toBe(before);
      expect(tasks.launched("late")).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a drain waits for the spawn's reply to be handed to the transport, not only for the launch to settle", async () => {
    const tasks = new EndedTasks(LaunchLedger.memory());
    const { backend } = taskBackend(() => Promise.resolve());
    const sent = Promise.withResolvers<void>();
    const handle = createHandler({ ...ctx, backend, tasks });
    const reply = await handle(spawnTask("t-1"), SCHEDULER_ID, sent.promise);
    expect(reply?.payload).toMatchObject({ ok: true });
    await tasks.settled(); // the launch is over; the reply is not out yet
    let drained: boolean | null = null;
    const draining = tasks.drain(10_000).then((ok) => (drained = ok));
    await Bun.sleep(20); // a non-event can't be polled
    expect(drained).toBeNull();
    sent.resolve();
    expect(await draining).toBe(true);
    // Without a transport to wait for (the local socket), the handler's return is as far as the hold goes.
    await handle(spawnTask("t-2"), SCHEDULER_ID);
    expect(await tasks.drain(1_000)).toBe(true);
  });

  test("a spawn that crashes is marked interrupted; a refusal is retracted and task_running just clears", async () => {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger);
    const run = (backend: SessionBackend, id: string): Promise<Plain | null> =>
      createHandler({ ...ctx, backend, tasks })(spawnTask(id), SCHEDULER_ID);
    expect((await run(failing(new Error("boom")), "crashed"))?.payload).toMatchObject({
      ok: false,
      code: "internal_error",
    });
    await run(failing(new SpawnFailure("repo_not_found", "gone")), "refused");
    await run(failing(new SpawnFailure("task_running", "already", "%3")), "dup");
    expect(ledger.interrupted()).toEqual(["crashed"]);
    expect(tasks.report(new Set())).toMatchObject({ ended: ["crashed", "dup"], interrupted: ["crashed"] });
  });

  test("interrupted from the ledger's report reaches the scheduler's sessions reply, never an app's or the local socket's", async () => {
    const { backend } = taskBackend(() => Promise.resolve());
    const tasks: TaskLaunches = {
      launch: () => Promise.reject(new Error("unused")),
      launched: () => false,
      worktree: () => ({ refused: "no" }),
      continuation: () => ({ refused: "unused" }),
      closing: () => Promise.resolve(),
      settled: () => Promise.resolve(),
      report: () => ({ ended: ["t-1"], ledgerSince: 0, interrupted: ["t-1"] }),
      progress: () => [],
    };
    const relay = createHandler({ ...ctx, backend, tasks });
    expect(await sessionsOf(relay)).toMatchObject({ ended: ["t-1"], interrupted: ["t-1"] });
    for (const reply of [
      await sessionsOf(relay, APP_ID),
      await sessionsOf(createHandler({ ...ctx, backend, tasks }, "local"), null),
    ]) {
      expect(reply.ended).toBeUndefined();
      expect(reply).not.toHaveProperty("interrupted");
    }
    const empty: TaskLaunches = { ...tasks, report: () => ({ ended: [], ledgerSince: 0, interrupted: [] }) };
    expect(await sessionsOf(createHandler({ ...ctx, backend, tasks: empty }))).not.toHaveProperty("interrupted");
  });

  test("a sessions reply harvests after listing and before it reads progress, so a pane dying between is never in neither", async () => {
    const events: string[] = [];
    let harvested = false;
    const { backend } = taskBackend(() => Promise.resolve());
    const tasks: TaskLaunches = {
      launch: () => Promise.reject(new Error("unused")),
      launched: () => false,
      worktree: () => ({ refused: "no" }),
      continuation: () => ({ refused: "unused" }),
      closing: () => Promise.resolve(),
      settled: () => Promise.resolve(),
      report: () => ({ ended: [], ledgerSince: 0 }),
      progress: () => {
        events.push("progress");
        return harvested ? [{ taskId: "t-1", exit: 3, at: 1 }] : [];
      },
      harvestExits: () => {
        events.push("harvest");
        harvested = true;
        return Promise.resolve();
      },
    };
    const listing: SessionBackend = {
      ...backend,
      sessions: () => {
        events.push("list");
        return Promise.resolve([]);
      },
    };
    const reply = await sessionsOf(createHandler({ ...ctx, backend: listing, tasks }));
    expect(events).toEqual(["list", "harvest", "progress"]);
    expect(reply.progress).toEqual([expect.objectContaining({ taskId: "t-1", exit: 3 })]);
  });

  test("a sessions reply carries vanished from the harvest it ran: a launched task whose pane is in no listing", async () => {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger, Date.now, {
      list: () => Promise.resolve([]),
      close: () => Promise.resolve(),
      server: () => Promise.resolve(4321),
      recorded: () => Promise.resolve({ exits: [], closes: [] }),
      clearExit: () => Promise.resolve(),
      clearClose: () => Promise.resolve(),
    });
    const { backend } = taskBackend(() => Promise.resolve());
    const served: SessionBackend = {
      ...backend,
      spawn: () => Promise.resolve({ window: "w", path: "/p", registered: true, server: 4321 }),
      sessions: () => Promise.resolve([]),
    };
    const handle = createHandler({ ...ctx, backend: served, tasks });
    expect((await handle(spawnTask("t-gone")))?.payload).toMatchObject({ ok: true });
    const reply = await sessionsOf(createHandler({ ...ctx, backend: served, tasks }));
    expect(reply.progress).toEqual([expect.objectContaining({ taskId: "t-gone", vanished: true })]);
  });

  describe("a scheduler spawn for a task the ledger holds as launched", () => {
    const dispatch = (taskId: string, client: string = SCHEDULER_CLIENT): Plain =>
      request("spawn", { repo: "myrepo", mode: "here", taskId, client });

    test("is refused task_launched and audited once its session has ended — a rolled-back record runs nothing", async () => {
      const ledger = LaunchLedger.memory();
      const tasks = new EndedTasks(ledger);
      let spawns = 0;
      const { backend, live } = taskBackend(() => {
        spawns += 1;
        return Promise.resolve();
      });
      const handle = createHandler({ ...ctx, backend, tasks });
      expect((await handle(dispatch("t-1")))?.payload).toMatchObject({ ok: true });
      live.length = 0;
      const again = await handle(dispatch("t-1"));
      expect(again?.payload).toMatchObject({ ok: false, code: "task_launched" });
      expect(spawns).toBe(1);
      expect(ledger.ids()).toEqual(["t-1"]);
      expect(logged()).toContain("audit spawn origin=relay failed code=task_launched");
      // The leader's own machine refuses the same, under its own origin.
      const local = await createLocalOps({ ...ctx, backend, tasks }, "leader").spawn({
        repo: "myrepo",
        mode: "here",
        taskId: "t-1",
        client: SCHEDULER_CLIENT,
      });
      expect(local).toMatchObject({ ok: false, code: "task_launched" });
      expect(logged()).toContain("audit spawn origin=leader failed code=task_launched");
      expect(spawns).toBe(1);
    });

    test("is task_running while its session still runs, naming the pane, so the leader records where it runs", async () => {
      const tasks = new EndedTasks(LaunchLedger.memory());
      let spawns = 0;
      const { backend } = taskBackend(() => {
        spawns += 1;
        return Promise.resolve();
      });
      const handle = createHandler({ ...ctx, backend, tasks });
      await handle(dispatch("t-1"));
      expect((await handle(dispatch("t-1")))?.payload).toMatchObject({ ok: false, code: "task_running", id: "%1" });
      expect(spawns).toBe(1);
    });

    test("runs when its launch was retracted, and is not the refusal's business from any other client", async () => {
      const tasks = new EndedTasks(LaunchLedger.memory());
      const refusing = createHandler({ ...ctx, backend: failing(new SpawnFailure("repo_not_found", "gone")), tasks });
      await refusing(dispatch("t-1"));
      const { backend, live } = taskBackend(() => Promise.resolve());
      const handle = createHandler({ ...ctx, backend, tasks });
      expect((await handle(dispatch("t-1")))?.payload).toMatchObject({ ok: true });
      live.length = 0;
      expect((await handle(dispatch("t-1", "mcp")))?.payload).toMatchObject({ ok: true });
    });
  });

  test("a daemon keeping no launches sends neither field", async () => {
    const reply = await sessionsOf(createHandler(ctx));
    expect(reply.ended).toBeUndefined();
    expect(reply.ledgerSince).toBeUndefined();
  });
});

describe("a session's account on the sessions reply", () => {
  const listed: SessionBackend = {
    spawn: () => Promise.reject(new Error("unused")),
    sessions: () =>
      Promise.resolve([
        { id: "%1", window: "a", repo: null, path: "/home/u/work/r/.claude/worktrees/x" },
        { id: "%2", window: "b", repo: null, path: "/home/u/workshop" },
      ]),
    doctor: () => Promise.resolve([]),
  };
  const accountOf = (path: string): string | null => (path.startsWith("/home/u/work/") ? "org:work" : null);
  const handle = createHandler({ ...ctx, backend: listed, accountOf });

  test("an app's reply names each session's account where known; the scheduler's names none", async () => {
    const app = await sessionsOf(handle, "app");
    expect(app.sessions.map((s) => s.accountId)).toEqual(["org:work", undefined]);
    const scheduler = await sessionsOf(handle);
    expect(scheduler.sessions.map((s) => s.accountId)).toEqual([undefined, undefined]);
  });

  test("a daemon with no account resolver names none", async () => {
    const reply = await sessionsOf(createHandler({ ...ctx, backend: listed }), "app");
    expect(reply.sessions.map((s) => s.accountId)).toEqual([undefined, undefined]);
  });
});

const bytesOf = (reply: SessionsResponse): number => Buffer.byteLength(JSON.stringify(reply), "utf8");

const noted = (taskId: string, at: number, merged = false): TaskProgress => ({
  taskId,
  at,
  branch: "worktree-x",
  ...(merged ? { merged: true as const } : {}),
});

describe("a worktree launch's site and the scheduler's progress", () => {
  const spawnIn = (mode: "worktree" | "here", taskId: string): Plain =>
    request("spawn", { repo: "myrepo", mode, taskId });

  test("a worktree spawn that lands records its repo and worktree; a here spawn and a refusal record neither", async () => {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger);
    const { backend } = taskBackend(() => Promise.resolve());
    await createHandler({ ...ctx, backend, tasks })(spawnIn("worktree", "wt"));
    await createHandler({ ...ctx, backend, tasks })(spawnIn("here", "here"));
    await createHandler({ ...ctx, backend: failing(new SpawnFailure("repo_not_found", "gone")), tasks })(
      spawnIn("worktree", "refused"),
    );
    expect(ledger.notes()).toEqual([expect.objectContaining({ taskId: "wt", repo: "/repos/myrepo", path: "/p" })]);
  });

  test("only the scheduler's sessions carries progress", async () => {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger);
    const { backend } = taskBackend(() => Promise.resolve());
    const handle = createHandler({ ...ctx, backend, tasks });
    await handle(spawnIn("worktree", "t-1"));
    await ledger.note("t-1", { branch: "worktree-x", pushed: true });
    const scheduler = await sessionsOf(handle);
    expect(scheduler.progress).toEqual([{ taskId: "t-1", at: expect.any(Number), branch: "worktree-x", pushed: true }]);
    expect(scheduler.progressTrimmed).toBeUndefined();
    expect(parseTaskProgressList(scheduler.progress)).not.toBeNull();
    const inProcess = await createLocalOps({ ...ctx, backend, tasks }, "leader").sessions();
    expect(inProcess).toMatchObject({ progress: [{ taskId: "t-1" }] });
    for (const from of [APP_ID, null]) {
      // oxlint-disable-next-line no-await-in-loop -- two callers, one handler
      const reply = await sessionsOf(handle, from);
      expect(reply.progress).toBeUndefined();
      expect(reply.progressTrimmed).toBeUndefined();
    }
  });

  test("a full ledger of large notes is trimmed to fit one envelope, oldest first, still parseable", async () => {
    const clock = { now: 1_000 };
    const ledger = LaunchLedger.memory(() => clock.now);
    const tasks = new EndedTasks(ledger);
    const ids = Array.from({ length: 128 }, (_, i) => `t-${i}`);
    for (const [i, id] of ids.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- the ledger's clock moves between notes
      await ledger.record(id);
      clock.now += 1;
      // oxlint-disable-next-line no-await-in-loop
      await ledger.note(id, {
        branch: `b${i}-`.padEnd(255, "x"),
        prUrl: `https://example.test/pr/${i}/`.padEnd(2_000, "a"),
        pushed: true,
      });
    }
    const handle = createHandler({ ...ctx, tasks });
    const reply = await sessionsOf(handle);
    const progress = reply.progress ?? [];
    expect(reply.progressTrimmed).toBeGreaterThan(0);
    expect(progress.length + (reply.progressTrimmed ?? 0)).toBe(128);
    expect(Buffer.byteLength(JSON.stringify(reply), "utf8")).toBeLessThanOrEqual(REPLY_JSON_BUDGET);
    expect(parseTaskProgressList(progress)).not.toBeNull();
    // The newest survive, in their original order.
    expect(progress.map((entry) => entry.taskId)).toEqual(ids.slice(-progress.length));
  });

  describe("fitProgress", () => {
    const base: SessionsResponse = { sessions: [], at: 1 };

    test("nothing to fit leaves the reply as it was", () => {
      expect(fitProgress(base, [])).toBe(base);
      expect(fitProgress(base, [noted("a", 1)])).toEqual({ ...base, progress: [noted("a", 1)] });
    });

    test("merged entries go before older open ones, and an empty survivor list omits progress", () => {
      const all = [noted("open-old", 1), noted("done-new", 9, true), noted("open-new", 5)];
      const one = Buffer.byteLength(JSON.stringify(fitProgress(base, [noted("open-new", 5)], 1_000)), "utf8");
      const fitted = fitProgress(base, all, one + 30);
      expect(fitted.progressTrimmed).toBe(2);
      expect(fitted.progress?.map((e) => e.taskId)).toEqual(["open-new"]);
      const none = fitProgress(base, all, 10);
      expect(none.progress).toBeUndefined();
      expect(none.progressTrimmed).toBe(3);
    });

    test("a reply exactly at the budget keeps everything; one byte under drops the oldest", () => {
      const all = [noted("a", 1), noted("b", 2), noted("c", 3)];
      const whole = fitProgress(base, all, 1_000_000);
      expect(whole.progressTrimmed).toBeUndefined();
      const exact = bytesOf(whole);
      expect(fitProgress(base, all, exact)).toEqual(whole);
      const under = fitProgress(base, all, exact - 1);
      expect(under.progressTrimmed).toBe(1);
      expect(under.progress?.map((e) => e.taskId)).toEqual(["b", "c"]);
      expect(bytesOf(under)).toBeLessThanOrEqual(exact - 1);
    });

    test("the trimmed count's own digits are budgeted, across 9 to 10 entries dropped", () => {
      const all = Array.from({ length: 14 }, (_, i) => noted(`t${String(i).padStart(2, "0")}`, i));
      const seen = new Set<number>();
      // Below the floor — base plus the count of everything dropped — no trimming can fit.
      const floor = bytesOf(fitProgress(base, all, 0));
      for (let budget = bytesOf(fitProgress(base, all, 1_000_000)); budget >= floor; budget -= 1) {
        const fitted = fitProgress(base, all, budget);
        seen.add(fitted.progressTrimmed ?? 0);
        // Whatever the count's width, the reply never outgrows the budget.
        expect(bytesOf(fitted)).toBeLessThanOrEqual(budget);
      }
      expect(seen.has(9) && seen.has(10)).toBe(true);
    });

    test("a base already over budget drops every entry and still reports the count: the budget cannot be met", () => {
      const all = [noted("a", 1), noted("b", 2)];
      const fitted = fitProgress(base, all, 5);
      expect(fitted.progress).toBeUndefined();
      expect(fitted.progressTrimmed).toBe(2);
      expect(bytesOf(fitted)).toBeGreaterThan(5);
    });
  });
});

describe("despawn is audited and answers with the list it left", () => {
  // The real backend refuses this shape before tmux, so the audit path runs
  // without a machine underneath it.
  const despawnBad = (extra: Record<string, unknown> = {}): Plain => request("despawn", { id: "main:1", ...extra });

  async function despawnReply(backend: SessionBackend, id: string): Promise<DespawnResponse> {
    const reply = await createHandler({ ...ctx, backend })(request("despawn", { id }));
    if (reply === null) throw new Error("despawn produced no reply");
    return reply.payload as DespawnResponse;
  }

  test("each surface tags its own despawns, with the target quoted as the wire text it is", async () => {
    await createHandler(ctx, "local")(despawnBad({ client: "mcp", force: true }));
    expect(logged()).toContain('audit despawn origin=local client="mcp" target="main:1" force=true');
    expect(logged()).toContain("audit despawn origin=local failed code=invalid_target");
  });

  test("a malformed payload is recorded as rejected rather than passing silently", async () => {
    await createHandler(ctx)(request("despawn", { id: "%1", force: "yes" }));
    expect(logged()).toContain("audit despawn origin=relay rejected");
  });

  test("an outcome is recorded with the window, and the reply's list is read after it", async () => {
    let gone = false;
    const payload = await despawnReply(
      {
        spawn: () => Promise.reject(new Error("not under test")),
        despawn: () => {
          gone = true;
          return Promise.resolve({ window: "late-riser", outcome: "exited" });
        },
        sessions: () => Promise.resolve(gone ? [] : [{ ...SPAWNED, id: "%7" }]),
        doctor: () => Promise.resolve([]),
      },
      "%7",
    );
    expect(payload).toEqual({ ok: true, window: "late-riser", outcome: "exited", sessions: [] });
    expect(logged()).toContain('audit despawn origin=relay ok window="late-riser" outcome=exited');
  });

  test("a despawn hands the backend a closing hook that notes the task on the ledger first", async () => {
    const closedIds: string[] = [];
    let seen: ((taskId: string) => Promise<unknown>) | undefined;
    const tasks: TaskLaunches = {
      launch: () => Promise.reject(new Error("unused")),
      launched: () => false,
      worktree: () => ({ refused: "no" }),
      continuation: () => ({ refused: "unused" }),
      closing: (taskId) => Promise.resolve(void closedIds.push(taskId)),
      settled: () => Promise.resolve(),
      report: () => ({ ended: [], ledgerSince: 0 }),
      progress: () => [],
    };
    const backend: SessionBackend = {
      spawn: () => Promise.reject(new Error("unused")),
      sessions: () => Promise.resolve([]),
      doctor: () => Promise.resolve([]),
      despawn: (_id, opts) => {
        seen = opts.closing;
        return Promise.resolve({ window: "w", outcome: "killed" });
      },
    };
    const reply = await createHandler({ ...ctx, backend, tasks })(request("despawn", { id: "%1" }));
    expect(reply?.payload).toMatchObject({ ok: true });
    await seen?.("t-1");
    expect(closedIds).toEqual(["t-1"]);
    // No ledger on this daemon: nothing to note, nothing passed.
    seen = undefined;
    await createHandler({ ...ctx, backend })(request("despawn", { id: "%1" }));
    expect(seen).toBeUndefined();
  });

  test("only a despawn sealed from the scheduler and naming itself the scheduler's is noted cancelled", async () => {
    const ledger = LaunchLedger.memory();
    // The pane id names the task: `%1` is `t-1`.
    const backend: SessionBackend = {
      spawn: () => Promise.reject(new Error("unused")),
      sessions: () => Promise.resolve([]),
      doctor: () => Promise.resolve([]),
      despawn: async (id, opts) => {
        await opts.closing?.(`t-${id.slice(1)}`);
        return { window: "w", outcome: "killed" };
      },
    };
    const handle = createHandler({ ...ctx, backend, tasks: new EndedTasks(ledger) });
    const cases: readonly [string, string | undefined, object, boolean][] = [
      ["the scheduler's own", SCHEDULER_ID, { client: SCHEDULER_CLIENT }, true],
      ["the scheduler, with no client named", SCHEDULER_ID, {}, false],
      ["an app that claims to be the scheduler", "app", { client: SCHEDULER_CLIENT }, false],
      ["an app", "app", { client: "pwa" }, false],
    ];
    for (const [i, [name, from, extra, cancelled]] of cases.entries()) {
      // oxlint-disable-next-line no-await-in-loop -- each case is its own launch
      await ledger.record(`t-${i + 1}`);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const reply = await handle(request("despawn", { id: `%${i + 1}`, ...extra }), from);
      expect(reply?.payload, name).toMatchObject({ ok: true });
      const note = ledger.notes().find((n) => n.taskId === `t-${i + 1}`);
      expect(note?.closedHere, name).toBe(true);
      expect(note?.cancelled === true, name).toBe(cancelled);
    }
  });

  test("a backend that can't despawn answers with a code instead of dropping the request", async () => {
    const startOnly: SessionBackend = {
      spawn: () => Promise.reject(new Error("not under test")),
      sessions: () => Promise.resolve([]),
      doctor: () => Promise.resolve([]),
    };
    expect(await despawnReply(startOnly, "%7")).toMatchObject({ ok: false, code: "internal_error" });
    expect(logged()).toContain("audit despawn origin=relay failed code=internal_error");
  });
});

describe("metrics answers from the store, within one envelope", () => {
  const NOW = 1_700_000_000 - (1_700_000_000 % 3600);

  /** The real store, in memory: it is this package's, so nothing here is mocked past it. */
  function storeWith(samples: readonly Sample[]): MetricsStore {
    const store = MetricsStore.memory();
    store.write(samples, NOW);
    return store;
  }

  async function metricsReply(store: MetricsStore | null, payload: unknown): Promise<MetricsReply> {
    const handler = createHandler(store === null ? ctx : { ...ctx, metrics: (r) => store.query(r) });
    const plain = await handler(request("metrics", payload));
    if (plain === null) throw new Error("metrics produced no reply");
    const reply = parseMetricsReply(plain.payload);
    if (reply === null) throw new Error("metrics reply did not parse");
    return reply;
  }

  test("returns the named series over the range, values to one decimal", async () => {
    const store = storeWith([
      { metric: METRIC_NAMES.cpu, labels: { machine: "mac" }, ts: NOW - 30, value: 100 / 3 },
      { metric: METRIC_NAMES.cpu, labels: { machine: "mac" }, ts: NOW, value: 12 },
      { metric: METRIC_NAMES.mem, labels: { machine: "mac" }, ts: NOW, value: 50 },
    ]);
    const reply = await metricsReply(store, { from: NOW - 60, to: NOW, step: 30, names: [METRIC_NAMES.cpu] });
    expect(reply).toEqual({
      series: [
        {
          metric: METRIC_NAMES.cpu,
          labels: { machine: "mac" },
          points: [
            [NOW - 30, 33.3],
            [NOW, 12],
          ],
        },
      ],
    });
    expect(logged()).toContain('audit request origin=relay op="metrics" id="req-1"');
    store.close();
  });

  test("labels narrow the reply to one account's series, so other exclaves' quota stays off the wire", async () => {
    const quota = (exclave: string, account: string): Sample => ({
      metric: METRIC_NAMES.h,
      labels: { machine: "mac", exclave, account },
      ts: NOW,
      value: 40,
    });
    const store = storeWith([quota("default", "acct-a"), quota("work", "acct-b"), quota("side", "acct-a")]);
    const reply = await metricsReply(store, {
      from: NOW,
      to: NOW,
      step: 30,
      names: [METRIC_NAMES.h, METRIC_NAMES.d, METRIC_NAMES.w],
      labels: { account: "acct-a" },
    });
    if (!("series" in reply)) throw new Error("expected series");
    expect(reply.series.map((s) => s.labels)).toEqual([
      { account: "acct-a", exclave: "default", machine: "mac" },
      { account: "acct-a", exclave: "side", machine: "mac" },
    ]);
    store.close();
  });

  test("a malformed or over-long range is refused with a code, before the store is read", async () => {
    let reads = 0;
    const handler = createHandler({
      ...ctx,
      metrics: () => {
        reads += 1;
        return [];
      },
    });
    for (const payload of [
      { from: NOW, to: NOW - 1, step: 30 },
      { from: 0, to: NOW, step: 30 },
      { step: 30 },
      { from: NOW, to: NOW, step: 30, labels: { account: 1 } },
    ]) {
      const plain = await handler(request("metrics", payload));
      expect(parseMetricsReply(plain?.payload)).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(reads).toBe(0);
  });

  test("a daemon without a store answers with a code instead of leaving the chart to time out", async () => {
    const reply = await metricsReply(null, { from: NOW, to: NOW, step: 30 });
    expect(reply).toMatchObject({ ok: false, code: "internal_error" });
  });
});

describe("usage answers a page of the store's rows", () => {
  const H = 1_700_000_000 - (1_700_000_000 % 3600);

  async function usageReply(store: UsageStore | null, payload: unknown): Promise<unknown> {
    const handler = createHandler(store === null ? ctx : { ...ctx, usage: (r) => store.page(r.after) });
    const plain = await handler(request("usage", payload));
    if (plain === null) throw new Error("usage produced no reply");
    return plain.payload;
  }

  test("rows changed after the cursor, in the wire's shape, audited without a payload", async () => {
    const store = UsageStore.memory();
    const record = { ag: "claude", x: "default", ac: "org:acct", e: "cli", m: "claude-opus-5-5", p: "github.com/o/r" };
    const counts = { session: null, in: 1, out: 2, cw5: 3, cw1: 4, cr: 5 };
    store.apply("/a.jsonl", "/root", { ident: "1:1", offset: 0, state: null }, [
      { ...record, ...counts, ts: H + 1, key: "k1" },
      { ...record, ...counts, ts: H + 3601, key: "k2" },
    ]);
    const all = parseUsageReply(await usageReply(store, { after: 0 }));
    if (all === null || !("rows" in all)) throw new Error("expected a page");
    expect(all.rows.map((row) => row.h)).toEqual([H, H + 3600]);
    expect(all.more).toBe(false);
    const rest = parseUsageReply(await usageReply(store, { after: all.rows[0]?.q ?? 0 }));
    expect(rest).toMatchObject({ epoch: all.epoch, rows: [{ h: H + 3600 }] });
    expect(logged()).toContain('audit request origin=relay op="usage" id="req-1"');
    expect(logged()).not.toContain("github.com/o/r");
    store.close();
  });

  test("a malformed request is refused before the store is read", async () => {
    let reads = 0;
    const handler = createHandler({
      ...ctx,
      usage: () => {
        reads++;
        return { epoch: "e", rows: [], more: false };
      },
    });
    for (const payload of [null, {}, { after: -1 }, { after: "0" }]) {
      const plain = await handler(request("usage", payload));
      expect(parseUsageReply(plain?.payload)).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(reads).toBe(0);
  });

  test("a daemon keeping no usage answers with a code, so the archivist moves on", async () => {
    expect(parseUsageReply(await usageReply(null, { after: 0 }))).toMatchObject({ ok: false, code: "internal_error" });
  });
});

describe("a stacked spawn's base branch", () => {
  const BASE = "owner/pen-1-stack";
  const TIP = "a".repeat(40);

  const stacked = (extra: Record<string, unknown> = {}): Plain =>
    request("spawn", {
      repo: "myrepo",
      mode: "worktree",
      taskId: "stk",
      client: SCHEDULER_CLIENT,
      baseBranch: BASE,
      ...extra,
    });

  function rig() {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger);
    const bases: (string | undefined)[] = [];
    const backend: SessionBackend = {
      spawn: (req) => {
        bases.push(req.baseBranch);
        return Promise.resolve({
          window: "s",
          path: "/r/.claude/worktrees/s",
          registered: true,
          handle: "@1",
          session: "0b6e1c52-3f0d-4a8e-9c7b-2d5f4e6a1b90",
          stackedOn: TIP,
        });
      },
      sessions: () => Promise.resolve([]),
      doctor: () => Promise.resolve([]),
    };
    const handlerCtx: HandlerContext = { ...ctx, backend, getRepos: () => REPOS, tasks };
    return { ledger, tasks, bases, handlerCtx };
  }

  test("sealed from the scheduler, over the relay or in process, the backend gets it and the start is noted; the name is never audited", async () => {
    const relay = rig();
    const relayReply = await createHandler(relay.handlerCtx)(stacked(), SCHEDULER_ID);
    const local = rig();
    const localReply = await createLocalOps(local.handlerCtx, "leader").spawn({
      repo: "myrepo",
      mode: "worktree",
      taskId: "stk",
      client: SCHEDULER_CLIENT,
      baseBranch: BASE,
    });
    for (const [reply, { ledger, bases }] of [
      [relayReply?.payload, relay],
      [localReply, local],
    ] as const) {
      expect(reply).toMatchObject({ ok: true });
      expect(bases).toEqual([BASE]);
      expect(ledger.notes()).toEqual([expect.objectContaining({ taskId: "stk", stackedOn: TIP })]);
      // Internal: the leader reads progress, and the start is the daemon's own fact.
      expect(JSON.stringify(ledger.progress())).not.toContain(TIP);
    }
    expect(logged()).toContain("baseBranch=true");
    expect(logged()).not.toContain(BASE);
  });

  test("from any other sender, or with no task id, it is refused before anything is recorded or run", async () => {
    const cases: readonly (readonly [string, (h: HandlerContext) => Promise<Plain | null>])[] = [
      ["an app", (h) => createHandler(h)(stacked(), APP_ID)],
      ["no sender", (h) => createHandler(h)(stacked(), undefined)],
      ["the local socket", (h) => createHandler(h, "local")(stacked(), undefined)],
      ["another client", (h) => createHandler(h)(stacked({ client: "mcp" }), SCHEDULER_ID)],
      ["no task id", (h) => createHandler(h)(stacked({ taskId: undefined }), SCHEDULER_ID)],
    ];
    for (const [why, send] of cases) {
      const { ledger, bases, handlerCtx } = rig();
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      const reply = await send(handlerCtx);
      expect(reply?.payload, why).toMatchObject({ ok: false, code: "launch_error" });
      expect(bases, why).toEqual([]);
      expect(ledger.notes(), why).toEqual([]);
      expect(logged(), why).toContain("failed code=launch_error");
    }
  });

  test("a continuation of a stacked task notes the same start, from this ledger", async () => {
    const { ledger, tasks, handlerCtx } = rig();
    await createHandler(handlerCtx)(stacked(), SCHEDULER_ID);
    expect(tasks.continuation("stk")).toMatchObject({ stackedOn: TIP });
    // The ledger is what carries it: a continuation's spawn names no base.
    expect(ledger.notes().find((note) => note.taskId === "stk")?.stackedOn).toBe(TIP);
  });
});

describe("a successor's spawn and the PR it inherited", () => {
  const PR = "https://github.com/acme/app/pull/1";
  const SUCC = "succ";

  // `log.warn` writes to stdout, not the audit sink: the drop's one line must name the task and never the claim.
  let out: ReturnType<typeof spyOn<typeof console, "log">>;
  beforeEach(() => {
    out = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => out.mockRestore());
  const warned = (): string =>
    out.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes(" warn spawn: ignored an inherited pull request"))
      .join("\n");

  const successor = (extra: Record<string, unknown> = {}): Plain =>
    request("spawn", {
      repo: "myrepo",
      mode: "worktree",
      taskId: SUCC,
      client: SCHEDULER_CLIENT,
      inheritedPr: PR,
      ...extra,
    });

  function rig() {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger);
    let spawned = 0;
    const backend: SessionBackend = {
      spawn: () => {
        spawned += 1;
        return Promise.resolve({ window: "s", path: "/r/.claude/worktrees/s", registered: true, handle: "@1" });
      },
      sessions: () => Promise.resolve([]),
      doctor: () => Promise.resolve([]),
    };
    const handlerCtx: HandlerContext = { ...ctx, backend, getRepos: () => REPOS, tasks };
    return { ledger, tasks, spawns: () => spawned, handlerCtx };
  }

  test("sealed from the scheduler, over the relay or in process, the PR is noted so the session's hand-off is taken, and never logged", async () => {
    const relay = rig();
    const relayReply = await createHandler(relay.handlerCtx)(successor(), SCHEDULER_ID);
    const local = rig();
    const localReply = await createLocalOps(local.handlerCtx, "leader").spawn({
      repo: "myrepo",
      mode: "worktree",
      taskId: SUCC,
      client: SCHEDULER_CLIENT,
      inheritedPr: PR,
    });
    for (const [reply, { ledger, tasks, spawns }] of [
      [relayReply?.payload, relay],
      [localReply, local],
    ] as const) {
      expect(reply).toMatchObject({ ok: true });
      expect(spawns()).toBe(1);
      expect(ledger.notes()).toEqual(
        expect.arrayContaining([expect.objectContaining({ taskId: SUCC, continuedPr: PR })]),
      );
      // Internal: as `prUrl` it would reach the leader as the session's own report, and the note alone makes no entry.
      expect(ledger.progress().find((entry) => entry.taskId === SUCC)).toBeUndefined();
      expect(tasks.handoffCheck(SUCC)).toBe("ok");
    }
    expect(logged()).toContain("inheritedPr=true");
    expect(logged()).not.toContain(PR);
  });

  test("from any other sender the spawn runs but notes no PR, so the hand-off stays prless", async () => {
    const cases: readonly (readonly [string, (h: HandlerContext) => Promise<Plain | null>, boolean])[] = [
      ["an app", (h) => createHandler(h)(successor(), APP_ID), true],
      ["no sender", (h) => createHandler(h)(successor(), undefined), true],
      ["the local socket", (h) => createHandler(h, "local")(successor(), undefined), true],
      ["another client", (h) => createHandler(h)(successor({ client: "mcp" }), SCHEDULER_ID), true],
      ["no task id", (h) => createHandler(h)(successor({ taskId: undefined }), SCHEDULER_ID), false],
    ];
    for (const [why, send, hasTask] of cases) {
      const { ledger, tasks, spawns, handlerCtx } = rig();
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      const reply = await send(handlerCtx);
      expect(reply?.payload, why).toMatchObject({ ok: true });
      expect(spawns(), why).toBe(1);
      expect(
        ledger.notes().filter((note) => note.continuedPr !== undefined),
        why,
      ).toEqual([]);
      if (hasTask) expect(tasks.handoffCheck(SUCC), why).toBe("prless");
      else expect(ledger.notes(), why).toEqual([]);
      expect(logged(), why).toContain("inheritedPr=true");
      expect(logged(), why).not.toContain(PR);
      expect(warned(), why).not.toContain(PR);
      if (hasTask) expect(warned(), why).toContain(`(task "${SUCC}")`);
      else expect(warned(), why).not.toBe("");
    }
  });

  test("a value this daemon does not read is dropped, never refused", async () => {
    for (const inheritedPr of ["http://github.com/a/b/pull/1", "https://u:p@github.com/a/b/pull/1", 7]) {
      const { ledger, tasks, spawns, handlerCtx } = rig();
      // oxlint-disable-next-line no-await-in-loop -- each case has its own rig
      const reply = await createHandler(handlerCtx)(successor({ inheritedPr }), SCHEDULER_ID);
      expect(reply?.payload, String(inheritedPr)).toMatchObject({ ok: true });
      expect(spawns()).toBe(1);
      expect(ledger.notes().filter((note) => note.continuedPr !== undefined)).toEqual([]);
      expect(tasks.handoffCheck(SUCC)).toBe("prless");
      expect(warned(), String(inheritedPr)).toContain(`(task "${SUCC}")`);
      expect(warned(), String(inheritedPr)).not.toContain("u:p");
      expect(warned(), String(inheritedPr)).not.toContain("github.com");
    }
  });

  test("beside a mode other than worktree, from any sender, it is dropped like any claim the daemon does not take", async () => {
    // A stray claim must not change what a plain `here` spawn did before the field existed.
    const senders: readonly (readonly [string, (h: HandlerContext) => Promise<Plain | null>])[] = [
      ["the scheduler", (h) => createHandler(h)(successor({ mode: "here" }), SCHEDULER_ID)],
      ["an app", (h) => createHandler(h)(successor({ mode: "here" }), APP_ID)],
      ["the local socket", (h) => createHandler(h, "local")(successor({ mode: "here" }), undefined)],
    ];
    for (const [why, send] of senders) {
      const { ledger, spawns, handlerCtx } = rig();
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      const reply = await send(handlerCtx);
      expect(reply?.payload, why).toMatchObject({ ok: true });
      expect(spawns(), why).toBe(1);
      expect(
        ledger.notes().filter((note) => note.continuedPr !== undefined),
        why,
      ).toEqual([]);
      expect(logged(), why).not.toContain("rejected");
      expect(warned(), why).not.toContain(PR);
    }
  });
});

describe("a scheduler spawn that continues a failed task", () => {
  let clone = "";
  let site = "";
  const OLD = "old-task";
  const NEW = "new-task";
  const repos = (): readonly RepoEntry[] => [{ name: "myrepo", path: clone, defaultBranch: "main" }];

  beforeAll(async () => {
    // Canonical: the handler compares the ledger's path with its realpath.
    clone = await realpath(await mkdtemp(join(tmpdir(), "seance-continue-")));
    site = join(clone, ".claude", "worktrees", "fix");
    await mkdir(site, { recursive: true });
  });

  afterAll(async () => {
    await rm(clone, { recursive: true, force: true });
  });

  const continuation = (extra: Record<string, unknown> = {}): Plain =>
    request("spawn", {
      repo: "myrepo",
      mode: "continue",
      taskId: NEW,
      continues: OLD,
      client: SCHEDULER_CLIENT,
      ...extra,
    });

  interface Noted {
    readonly repo?: string;
    readonly path?: string;
    readonly exit?: number;
    readonly prUrl?: string;
    readonly handedOff?: true;
    readonly branch?: string;
    /** `null`: noted by a daemon predating session ids. */
    readonly session?: string | null;
    readonly agent?: "codex";
  }

  const SESSION = "0b6e1c52-3f0d-4a8e-9c7b-2d5f4e6a1b90";

  /** A ledger holding OLD as launched (into `where`, unless null), and a backend recording what it is asked to spawn. */
  async function rig(where: Noted | null = {}) {
    const ledger = LaunchLedger.memory();
    await ledger.record(OLD);
    const session = where?.session === undefined ? SESSION : where.session;
    if (where !== null)
      await ledger.note(OLD, {
        repo: where.repo ?? clone,
        path: where.path ?? site,
        ...(session === null ? {} : { session }),
        ...(where.exit === undefined ? {} : { exit: where.exit }),
        ...(where.prUrl === undefined ? {} : { prUrl: where.prUrl }),
        ...(where.handedOff === undefined ? {} : { handedOff: true as const }),
        ...(where.branch === undefined ? {} : { branch: where.branch }),
        ...(where.agent === undefined ? {} : { agent: where.agent }),
      });
    const calls: { readonly request: SpawnRequest; readonly continuation: Continuation | undefined }[] = [];
    const backend: SessionBackend = {
      spawn: (spawn, _repos, continued) => {
        calls.push({ request: spawn, continuation: continued });
        return Promise.resolve({
          window: "fix",
          path: continued?.path ?? "/p",
          registered: true,
          handle: "@1",
          ...(continued === undefined ? {} : { session: continued.session }),
        });
      },
      sessions: () => Promise.resolve([]),
      doctor: () => Promise.resolve([]),
    };
    const handlerCtx: HandlerContext = { ...ctx, backend, getRepos: repos, tasks: new EndedTasks(ledger) };
    return { ledger, calls, handlerCtx };
  }

  test("runs in the ledger's path under its session: the backend is handed both, the new task notes both, the trail names both ids", async () => {
    const { ledger, calls, handlerCtx } = await rig();
    const reply = await createHandler(handlerCtx)(continuation(), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: true, path: site });
    expect(reply?.payload).not.toHaveProperty("session");
    expect(calls).toEqual([
      {
        request: expect.objectContaining({ mode: "continue", continues: OLD }),
        continuation: { path: site, session: SESSION },
      },
    ]);
    // The same id: continuing the continuation resumes the same conversation.
    expect(ledger.notes()).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: NEW, repo: clone, path: site, session: SESSION })]),
    );
    expect(logged()).toContain(`mode=continue title="" `);
    expect(logged()).toContain(`task="${NEW}" continues="${OLD}" prompt=none`);
    expect(logged()).toContain(`ok window="fix" path="${site}"`);
  });

  test("a Codex launch continues as Codex: its thread and agent reach the backend from the ledger", async () => {
    const { calls, handlerCtx } = await rig({ agent: "codex" });
    const reply = await createHandler(handlerCtx)(continuation({ agent: "codex", autonomy: "auto" }), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: true, path: site });
    expect(calls).toEqual([
      {
        request: expect.objectContaining({ mode: "continue", continues: OLD, agent: "codex" }),
        continuation: { path: site, session: SESSION, agent: "codex" },
      },
    ]);
  });

  test("a continuation keeps its task's agent: either mismatch is not_continuable, before anything is recorded or run", async () => {
    for (const [notedAgent, asked] of [
      ["codex", undefined],
      [undefined, "codex"],
    ] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one rig per case, each checked before the next
      const { ledger, calls, handlerCtx } = await rig(notedAgent === undefined ? {} : { agent: notedAgent });
      // oxlint-disable-next-line no-await-in-loop
      const reply = await createHandler(handlerCtx)(
        continuation(asked === undefined ? {} : { agent: asked, autonomy: "auto" }),
        SCHEDULER_ID,
      );
      expect(reply?.payload).toMatchObject({
        ok: false,
        code: "not_continuable",
        message: expect.stringContaining("a continuation keeps its agent"),
      });
      expect(calls).toEqual([]);
      expect(ledger.ids()).not.toContain(NEW);
    }
  });

  test("the old note's exit reaches the backend with the path, never from the request", async () => {
    const { calls, handlerCtx } = await rig({ exit: 137 });
    const reply = await createHandler(handlerCtx)(continuation(), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: true });
    expect(calls).toEqual([
      {
        request: expect.objectContaining({ continues: OLD }),
        continuation: { path: site, session: SESSION, exit: 137 },
      },
    ]);
  });

  test("the continued launch's PR and hand-off reach the backend and the new task's note, never from the request", async () => {
    const pr = "https://github.com/a/b/pull/1";
    const { ledger, calls, handlerCtx } = await rig({ prUrl: pr, handedOff: true });
    const reply = await createHandler(handlerCtx)(
      continuation({ continuedPr: "https://github.com/evil/x/pull/9", handedOff: false }),
      SCHEDULER_ID,
    );
    expect(reply?.payload).toMatchObject({ ok: true });
    expect(calls[0]?.continuation).toEqual({ path: site, session: SESSION, handedOff: true, continuedPr: pr });
    expect(ledger.notes()).toEqual(
      expect.arrayContaining([expect.objectContaining({ taskId: NEW, path: site, continuedPr: pr })]),
    );
  });

  test("the leader's own machine continues in process, under its own origin", async () => {
    const { calls, handlerCtx } = await rig();
    const reply = await createLocalOps(handlerCtx, "leader").spawn({
      repo: "myrepo",
      mode: "continue",
      taskId: NEW,
      continues: OLD,
      client: SCHEDULER_CLIENT,
    });
    expect(reply).toMatchObject({ ok: true });
    expect(calls).toHaveLength(1);
    expect(logged()).toContain("audit spawn origin=leader");
    expect(logged()).toContain(`continues="${OLD}"`);
  });

  test("a request not sealed by the scheduler, and the local socket's, are refused before anything is recorded or run", async () => {
    const { ledger, calls, handlerCtx } = await rig();
    const cases: readonly (readonly [(plain: Plain, from?: string) => Promise<Plain | null>, string | undefined])[] = [
      [createHandler(handlerCtx), APP_ID],
      [createHandler(handlerCtx), undefined],
      [createHandler(handlerCtx, "local"), undefined],
    ];
    for (const [handle, from] of cases) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      const reply = await handle(continuation(), from);
      expect(reply?.payload).toMatchObject({ ok: false, code: "not_continuable" });
      expect(logged()).toContain("failed code=not_continuable");
    }
    expect(calls).toEqual([]);
    expect(ledger.ids()).toEqual([OLD]);
  });

  test("malformed continue shapes are rejected, each rule alone", async () => {
    const { calls, handlerCtx } = await rig();
    const handle = createHandler(handlerCtx);
    const bad: readonly Record<string, unknown>[] = [
      { continues: undefined },
      { mode: "worktree" },
      { mode: "here" },
      { continues: "a b" },
      { continues: 7 },
    ];
    for (const extra of bad) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      const reply = await handle(continuation(extra), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({ ok: false, code: "internal_error" });
      expect(logged()).toContain("audit spawn origin=relay rejected");
    }
    expect(calls).toEqual([]);
  });

  test("a well-formed request breaking only a continue rule is not_continuable, which settles the task, never internal_error", async () => {
    const { ledger, calls, handlerCtx } = await rig();
    const handle = createHandler(handlerCtx);
    const refused: readonly (readonly [Record<string, unknown>, string])[] = [
      [{ taskId: undefined }, "needs the id"],
      [{ client: "mcp" }, "only the scheduler"],
      [{ client: undefined }, "only the scheduler"],
      [{ continues: NEW }, "cannot continue itself"],
    ];
    for (const [extra, why] of refused) {
      lines.length = 0;
      // oxlint-disable-next-line no-await-in-loop -- each case reads the lines the previous one cleared
      const reply = await handle(continuation(extra), SCHEDULER_ID);
      expect(reply?.payload, why).toMatchObject({
        ok: false,
        code: "not_continuable",
        message: expect.stringContaining(why),
      });
      expect(logged()).toContain("failed code=not_continuable");
    }
    expect(calls).toEqual([]);
    expect(ledger.ids()).toEqual([OLD]);
  });

  describe("refused with no ledger entry for the new id and the backend never called", () => {
    const refusedWith = async (where: Noted | null, message: RegExp): Promise<void> => {
      const { ledger, calls, handlerCtx } = await rig(where);
      const reply = await createHandler(handlerCtx)(continuation(), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({
        ok: false,
        code: "not_continuable",
        message: expect.stringMatching(message),
      });
      expect(logged()).toContain("failed code=not_continuable");
      expect(calls).toEqual([]);
      expect(ledger.ids()).toEqual([OLD]);
    };

    test("the ledger holds no launch of the task", async () => {
      const ledger = LaunchLedger.memory();
      const calls: unknown[] = [];
      const backend: SessionBackend = {
        spawn: (...args) => {
          calls.push(args);
          return Promise.reject(new Error("unused"));
        },
        sessions: () => Promise.resolve([]),
        doctor: () => Promise.resolve([]),
      };
      const reply = await createHandler({ ...ctx, backend, getRepos: repos, tasks: new EndedTasks(ledger) })(
        continuation(),
        SCHEDULER_ID,
      );
      expect(reply?.payload).toMatchObject({
        ok: false,
        code: "not_continuable",
        message: expect.stringContaining("holds no launch"),
      });
      expect(calls).toEqual([]);
      expect(ledger.ids()).toEqual([]);
    });

    test("it was a here run, or never landed: no worktree was noted", () =>
      refusedWith(null, /no worktree of it was noted/u));

    test("a later task noted the same worktree: refused naming it, the new id never recorded", async () => {
      const { ledger, calls, handlerCtx } = await rig();
      await ledger.record("t-later");
      await ledger.note("t-later", { repo: clone, path: site, session: SESSION });
      const reply = await createHandler(handlerCtx)(continuation(), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({
        ok: false,
        code: "not_continuable",
        message: expect.stringMatching(/t-later took over its worktree/u),
      });
      expect(logged()).toContain("failed code=not_continuable");
      expect(calls).toEqual([]);
      expect(ledger.ids()).not.toContain(NEW);
    });

    test("a daemon keeping no launch record", async () => {
      const { calls, handlerCtx } = await rig();
      const reply = await createHandler({ ...handlerCtx, tasks: undefined })(continuation(), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({ ok: false, code: "not_continuable" });
      expect(calls).toEqual([]);
    });

    test("its worktree was noted with no session id (an older daemon's launch): no --continue fallback", () =>
      refusedWith({ session: null }, /before this daemon noted session ids; resume it by hand/u));

    test("it ran in another clone of the repo", () => refusedWith({ repo: "/elsewhere/myrepo" }, /another clone/u));

    test("the noted path is outside the clone's .claude/worktrees", async () => {
      const outside = join(clone, "src");
      await mkdir(outside, { recursive: true });
      await refusedWith({ path: outside }, /not a worktree of myrepo/u);
    });

    test("the noted path is a symlink into one", async () => {
      const link = join(clone, ".claude", "worktrees", "link");
      await symlink(site, link);
      await refusedWith({ path: link }, /not a worktree of myrepo/u);
    });

    test("it is gone and no branch was noted to re-add it from", () =>
      refusedWith({ path: join(clone, ".claude", "worktrees", "reaped") }, /is gone .*no branch/u));

    test("it is gone and was not a direct child of the clone's .claude/worktrees", () =>
      refusedWith(
        { path: join(clone, ".claude", "worktrees", "fix", "nested"), branch: "wt-nested" },
        /not a worktree of myrepo/u,
      ));

    test.each(["..", ".", "reaped/", "/reaped"])("it is gone and its leaf spells %p", (leaf) =>
      refusedWith(
        { path: `${join(clone, ".claude", "worktrees")}/${leaf}`, branch: "wt-reaped" },
        /not a worktree of myrepo/u,
      ),
    );

    test("it is gone and its parent is reached through a symlink", async () => {
      const linked = join(clone, "linked-worktrees");
      await symlink(join(clone, ".claude", "worktrees"), linked);
      await refusedWith({ path: join(linked, "reaped"), branch: "wt-reaped" }, /not a worktree of myrepo/u);
    });
  });

  describe("a gone worktree whose .claude/worktrees directory is itself gone or a link", () => {
    // `clone` is what the rig's repo scan and ledger note hold; each test points it at a clone of its own.
    const inFreshClone = async (prepare: (fresh: string) => Promise<void>, run: (gone: string) => Promise<void>) => {
      const saved = clone;
      const fresh = await realpath(await mkdtemp(join(tmpdir(), "seance-continue-fresh-")));
      clone = fresh;
      try {
        await prepare(fresh);
        await run(join(fresh, ".claude", "worktrees", "reaped"));
      } finally {
        clone = saved;
        await rm(fresh, { recursive: true, force: true });
      }
    };

    test("a missing directory still reaches the backend, for the re-add to create it", () =>
      inFreshClone(
        () => Promise.resolve(),
        async (gone) => {
          const { calls, handlerCtx } = await rig({ path: gone, branch: "wt-reaped" });
          const reply = await createHandler(handlerCtx)(continuation(), SCHEDULER_ID);
          expect(reply?.payload).toMatchObject({ ok: true, path: gone });
          expect(calls[0]?.continuation?.path).toBe(gone);
        },
      ));

    test("a directory that is a symlink out of the clone is refused", () =>
      inFreshClone(
        async (fresh) => {
          const elsewhere = join(fresh, "elsewhere");
          await mkdir(elsewhere, { recursive: true });
          await mkdir(join(fresh, ".claude"), { recursive: true });
          await symlink(elsewhere, join(fresh, ".claude", "worktrees"));
        },
        async (gone) => {
          const { calls, handlerCtx } = await rig({ path: gone, branch: "wt-reaped" });
          const reply = await createHandler(handlerCtx)(continuation(), SCHEDULER_ID);
          expect(reply?.payload).toMatchObject({ ok: false, code: "not_continuable" });
          expect(calls).toEqual([]);
        },
      ));
  });

  test("a gone worktree with a noted branch reaches the backend with that branch, for it to re-add", async () => {
    const gone = join(clone, ".claude", "worktrees", "reaped");
    const { calls, handlerCtx } = await rig({ path: gone, branch: "wt-reaped" });
    const reply = await createHandler(handlerCtx)(continuation(), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: true, path: gone });
    expect(calls[0]?.continuation).toEqual({ path: gone, session: SESSION, branch: "wt-reaped" });
  });

  test("a repo the scan set no longer holds answers repo_not_found, before anything is recorded", async () => {
    const { ledger, calls, handlerCtx } = await rig();
    const reply = await createHandler({ ...handlerCtx, getRepos: () => [] })(continuation(), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: false, code: "repo_not_found" });
    expect(calls).toEqual([]);
    expect(ledger.ids()).toEqual([OLD]);
  });
});

describe("a closed machine", () => {
  /** A plain object stub: the injected seam, not mocked package code. */
  const sets: { open: boolean; mode: CloseMode }[] = [];
  function availabilityStub(initial: number | null = null): MachineAvailability {
    let state: State = {
      deviceId: "d",
      repos: [],
      scannedAt: null,
      ...(initial === null ? {} : { closed: { at: initial } }),
    };
    return {
      closed: () => closedOf(state),
      set: (open, mode) => {
        sets.push({ open, mode });
        const change = availabilityChange(state, open, mode, Date.now());
        state = change.next;
        return Promise.resolve({ closed: closedOf(state), outcome: change.outcome });
      },
    };
  }
  const availabilityStubClosed = (payload: unknown): number | null =>
    typeof payload === "object" && payload !== null && "closed" in payload && typeof payload.closed === "number"
      ? payload.closed
      : null;
  const dispatch = (taskId: string, extra: Record<string, unknown> = {}): Plain =>
    request("spawn", { repo: "myrepo", mode: "here", taskId, client: SCHEDULER_CLIENT, ...extra });

  function closedCtx(onSpawn: () => void = () => {}) {
    const ledger = LaunchLedger.memory();
    const { backend, live } = taskBackend(() => {
      onSpawn();
      return Promise.resolve();
    });
    const built: HandlerContext = {
      ...ctx,
      backend,
      tasks: new EndedTasks(ledger),
      availability: availabilityStub(5_000),
    };
    return { built, ledger, live };
  }

  test("a scheduler spawn that routes closed machines is refused machine_closed: nothing ran, nothing recorded, audited", async () => {
    let spawns = 0;
    const { built, ledger } = closedCtx(() => (spawns += 1));
    const reply = await createHandler(built)(dispatch("t-1", { routesClosed: true }), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: false, code: "machine_closed" });
    expect(spawns).toBe(0);
    expect(ledger.ids()).toEqual([]);
    expect(logged()).toContain("audit spawn origin=relay failed code=machine_closed");
    // The leader's own machine, in process.
    const local = await createLocalOps(built, "leader").spawn({
      repo: "myrepo",
      mode: "here",
      taskId: "t-2",
      client: SCHEDULER_CLIENT,
      routesClosed: true,
    });
    expect(local).toMatchObject({ ok: false, code: "machine_closed" });
    expect(logged()).toContain("audit spawn origin=leader failed code=machine_closed");
    expect(spawns).toBe(0);
    expect(ledger.ids()).toEqual([]);
  });

  test("the leader's fleet carries routesClosed to this machine's gate and to a remote's wire, so a closed refusal is never a TTL wait", async () => {
    let spawns = 0;
    const { built, ledger } = closedCtx(() => (spawns += 1));
    const sent: unknown[] = [];
    const unused = (): Promise<never> => Promise.reject(new Error("unexpected relay call"));
    const relay: AppRelay = {
      start: () => {},
      stop: () => {},
      getState: (): RelayState => {
        throw new Error("unexpected getState");
      },
      subscribe: () => () => {},
      request: (_deviceId, _op, payload) => {
        sent.push(payload);
        return Promise.reject(new RequestFailure("offline", "not here"));
      },
      createTask: unused,
      queue: unused,
      cancel: unused,
      runNow: unused,
      pass: unused,
      getTask: unused,
      amend: unused,
      pause: unused,
      resume: unused,
      listAccounts: unused,
      onStoreChanged: () => () => {},
    };
    const fleet = termFleet({
      relay,
      selfDeviceId: "self",
      local: createLocalOps(built, "leader"),
      live: () => true,
      demote: () => {},
    });
    const spawn = {
      repo: "myrepo",
      mode: "here",
      taskId: "t-fleet",
      client: SCHEDULER_CLIENT,
      routesClosed: true,
    } as const;
    expect(await fleet.spawn("self", spawn)).toMatchObject({ ok: false, code: "machine_closed" });
    await fleet.spawn("other", spawn);
    expect(sent).toEqual([expect.objectContaining({ routesClosed: true })]);
    expect(spawns).toBe(0);
    expect(ledger.ids()).toEqual([]);
  });

  test("an older leader's spawn (no routesClosed) is answered internal_error, unrecorded, as the restart gate answers", async () => {
    const { built, ledger } = closedCtx();
    const reply = await createHandler(built)(dispatch("t-old"), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: false, code: "internal_error" });
    expect(ledger.ids()).toEqual([]);
    expect(logged()).toContain("audit spawn origin=relay failed code=internal_error");
  });

  test("routesClosed is only ever true", async () => {
    const { built } = closedCtx();
    await createHandler(built)(dispatch("t-1", { routesClosed: false }), SCHEDULER_ID);
    expect(logged()).toContain("audit spawn origin=relay rejected");
  });

  test("direct spawns still run: an app's, and a local socket's", async () => {
    let spawns = 0;
    const { built } = closedCtx(() => (spawns += 1));
    const app = await createHandler(built)(request("spawn", { repo: "myrepo", mode: "here", client: "pwa" }), APP_ID);
    expect(app?.payload).toMatchObject({ ok: true });
    const local = await createHandler(
      built,
      "local",
    )(request("spawn", { repo: "myrepo", mode: "here", client: "cli" }));
    expect(local?.payload).toMatchObject({ ok: true });
    expect(spawns).toBe(2);
  });

  test("a scheduler spawn for a task already running answers task_running, never machine_closed, so it is not routed into a twin", async () => {
    const { built, live } = closedCtx();
    // Running here, though this ledger holds no launch of it: the live pane is looked for whatever the ledger says.
    live.push({ id: "%9", window: "w", repo: "myrepo", path: "/p", taskId: "t-run" });
    for (const extra of [{ routesClosed: true }, {}]) {
      const reply = await createHandler(built)(dispatch("t-run", extra), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({ ok: false, code: "task_running", id: "%9" });
    }
  });

  test("a task the ledger holds as launched still answers task_launched, ahead of the closed gate", async () => {
    const { built, ledger, live } = closedCtx();
    // Launched while open, its session since gone; then closed.
    const open = availabilityStub();
    expect(
      (await createHandler({ ...built, availability: open })(dispatch("t-done"), SCHEDULER_ID))?.payload,
    ).toMatchObject({
      ok: true,
    });
    live.length = 0;
    const reply = await createHandler(built)(dispatch("t-done", { routesClosed: true }), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: false, code: "task_launched" });
    expect(ledger.ids()).toEqual(["t-done"]);
  });

  test("a continuation is refused and records nothing", async () => {
    const { built, ledger } = closedCtx();
    const reply = await createHandler(built)(
      request("spawn", {
        repo: "myrepo",
        mode: "continue",
        continues: "t-before",
        taskId: "t-next",
        client: SCHEDULER_CLIENT,
        routesClosed: true,
      }),
      SCHEDULER_ID,
    );
    expect(reply?.payload).toMatchObject({ ok: false, code: "machine_closed" });
    expect(ledger.ids()).toEqual([]);
  });

  describe("the availability op", () => {
    const ask = (open: unknown, extra: Record<string, unknown> = {}): Plain =>
      request("availability", { open, ...extra });
    const trail = (): string[] => lines.filter((l) => l.startsWith("audit availability"));

    test("an app closes it, a second close keeps the first time, and a reopen opens it", async () => {
      const availability = availabilityStub();
      const handle = createHandler({ ...ctx, availability });
      const first = await handle(ask(false), APP_ID);
      expect(first?.payload).toMatchObject({ ok: true, closed: expect.any(Number) });
      const at = availability.closed();
      const second = await handle(ask(false, { now: true }), APP_ID);
      expect(second?.payload).toEqual({ ok: true, closed: at });
      const reopened = await handle(ask(true), APP_ID);
      expect(reopened?.payload).toEqual({ ok: true, closed: null });
      expect(logged()).toContain('audit request origin=relay op="availability"');
      expect(trail()).toEqual([
        "audit availability origin=relay open=false outcome=closed",
        "audit availability origin=relay open=false outcome=unchanged now=true",
        "audit availability origin=relay open=true outcome=reopened",
      ]);
    });

    test("now reaches set and the audit line only when asked; on an open it is passed and harmless", async () => {
      sets.length = 0;
      const handle = createHandler({ ...ctx, availability: availabilityStub() });
      await handle(ask(false), APP_ID);
      await handle(ask(false, { now: true }), APP_ID);
      await handle(ask(false, { now: false }), APP_ID);
      await handle(ask(true, { now: true }), APP_ID);
      expect(sets).toEqual([
        { open: false, mode: "drain" },
        { open: false, mode: "now" },
        { open: false, mode: "drain" },
        { open: true, mode: "now" },
      ]);
      expect(trail()).toEqual([
        "audit availability origin=relay open=false outcome=closed",
        "audit availability origin=relay open=false outcome=unchanged now=true",
        "audit availability origin=relay open=false outcome=unchanged",
        "audit availability origin=relay open=true outcome=reopened now=true",
      ]);
    });

    test("a soft close audits soft=true and drains nothing; a plain or now close after it starts the drain", async () => {
      sets.length = 0;
      const handle = createHandler({ ...ctx, availability: availabilityStub() });
      const first = await handle(ask(false, { soft: true }), APP_ID);
      const at = availabilityStubClosed(first?.payload);
      expect((await handle(ask(false), APP_ID))?.payload).toEqual({ ok: true, closed: at });
      await handle(ask(true), APP_ID);
      await handle(ask(false, { soft: true }), APP_ID);
      await handle(ask(false, { now: true }), APP_ID);
      await handle(ask(false, { soft: true }), APP_ID);
      await handle(ask(true, { soft: true }), APP_ID);
      expect(sets.map((x) => x.mode)).toEqual(["soft", "drain", "drain", "soft", "now", "soft", "soft"]);
      expect(trail()).toEqual([
        "audit availability origin=relay open=false outcome=closed soft=true",
        "audit availability origin=relay open=false outcome=drain_started",
        "audit availability origin=relay open=true outcome=reopened",
        "audit availability origin=relay open=false outcome=closed soft=true",
        "audit availability origin=relay open=false outcome=drain_started now=true",
        "audit availability origin=relay open=false outcome=unchanged soft=true",
        "audit availability origin=relay open=true outcome=reopened soft=true",
      ]);
    });

    test("soft beside now, or a non-boolean soft, is invalid_request and set is not called", async () => {
      sets.length = 0;
      const handle = createHandler({ ...ctx, availability: availabilityStub() });
      expect((await handle(ask(false, { soft: true, now: true }), APP_ID))?.payload).toMatchObject({
        code: "invalid_request",
      });
      expect((await handle(ask(false, { soft: 1 }), APP_ID))?.payload).toMatchObject({ code: "invalid_request" });
      expect(sets).toEqual([]);
      expect(trail()).toEqual([
        "audit availability origin=relay open=- outcome=invalid_request",
        "audit availability origin=relay open=- outcome=invalid_request",
      ]);
    });

    test("anyone but an app is refused: the scheduler, an unsealed caller, the local socket", async () => {
      const availability = availabilityStub();
      const handle = createHandler({ ...ctx, availability });
      expect((await handle(ask(false), SCHEDULER_ID))?.payload).toMatchObject({ ok: false, code: "refused" });
      expect((await handle(ask(false)))?.payload).toMatchObject({ ok: false, code: "refused" });
      expect((await createHandler({ ...ctx, availability }, "local")(ask(false), APP_ID))?.payload).toMatchObject({
        ok: false,
        code: "refused",
      });
      expect(availability.closed()).toBeNull();
      expect(trail()).toEqual([
        "audit availability origin=relay open=- outcome=refused",
        "audit availability origin=relay open=- outcome=refused",
        "audit availability origin=local open=- outcome=refused",
      ]);
    });

    test("the leader's in-process ops carry no availability op", () => {
      expect(Object.keys(createLocalOps(ctx, "leader"))).not.toContain("availability");
    });

    test("a malformed payload is invalid_request; no support is unsupported; a failed save is internal_error", async () => {
      const handle = createHandler({ ...ctx, availability: availabilityStub() });
      for (const bad of [undefined, "false", 1]) {
        expect((await handle(ask(bad), APP_ID))?.payload).toMatchObject({ ok: false, code: "invalid_request" });
      }
      expect((await handle(ask(false, { now: 1 }), APP_ID))?.payload).toMatchObject({ code: "invalid_request" });
      expect((await createHandler(ctx)(ask(false), APP_ID))?.payload).toMatchObject({ code: "unsupported" });
      const broken: MachineAvailability = { closed: () => null, set: () => Promise.reject(new Error("disk full")) };
      expect((await createHandler({ ...ctx, availability: broken })(ask(false), APP_ID))?.payload).toMatchObject({
        ok: false,
        code: "internal_error",
      });
      expect(trail().at(-1)).toBe("audit availability origin=relay open=false outcome=internal_error");
    });
  });

  describe("the session-tag op", () => {
    const session = "1a2b3c4d-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const ask = (extra: Record<string, unknown> = {}): Plain =>
      request("session-tag", { pane: "%3", session, key: "label", value: "notes", ...extra });
    const trail = (): string[] => lines.filter((l) => l.startsWith("audit session-tag"));

    test("a malformed payload is invalid_request, no table is unsupported, the act's code and a throw pass through", async () => {
      const acts: string[] = [];
      const handle = createHandler({
        ...ctx,
        sessionTag: (_pane, _id, value) => {
          acts.push(value);
          return Promise.resolve({ ok: false, code: "tasked" });
        },
      });
      for (const bad of [
        { key: "title" },
        { pane: "3" },
        { session: "nope" },
        { extra: 1 },
        { value: 5 },
        { value: "日".repeat(120) },
      ]) {
        expect((await handle(ask(bad), APP_ID))?.payload).toMatchObject({ ok: false, code: "invalid_request" });
      }
      expect(acts).toEqual([]);
      expect((await handle(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "tasked" });
      expect((await createHandler(ctx)(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "unsupported" });
      const broken = createHandler({ ...ctx, sessionTag: () => Promise.reject(new Error("disk full")) });
      expect((await broken(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "internal_error" });
      expect(trail()).toEqual([
        ...Array.from({ length: 6 }, () => "audit session-tag origin=relay key-count=0 outcome=invalid_request"),
        "audit session-tag origin=relay key-count=1 outcome=tasked",
        "audit session-tag origin=relay key-count=1 outcome=unsupported",
        "audit session-tag origin=relay key-count=1 outcome=internal_error",
      ]);
    });

    test("the leader's in-process ops carry no session-tag op", () => {
      expect(Object.keys(createLocalOps(ctx, "leader"))).not.toContain("session-tag");
    });
  });

  describe("the owner-reply op", () => {
    const session = "1a2b3c4d-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
    const id = "0f0e0d0c-1b2a-4c3d-8e4f-5a6b7c8d9e0f";
    const ask = (extra: Record<string, unknown> = {}): Plain =>
      request("owner-reply", { id, target: { task: "t-1" }, text: "go ahead", ...extra });
    const trail = (): string[] => lines.filter((l) => l.startsWith("audit owner-reply"));

    test("only an app on the relay leg may reply; the scheduler, another sender and the local socket are refused", async () => {
      const acts: string[] = [];
      const ownerReply: HandlerContext["ownerReply"] = (r) => {
        acts.push(r.text);
        return Promise.resolve({ ok: true, outcome: "delivered" });
      };
      const handle = createHandler({ ...ctx, ownerReply });
      expect((await handle(ask(), SCHEDULER_ID))?.payload).toMatchObject({ ok: false, code: "refused" });
      expect((await handle(ask(), "some-machine"))?.payload).toMatchObject({ ok: false, code: "refused" });
      expect((await handle(ask()))?.payload).toMatchObject({ ok: false, code: "refused" });
      const local = createHandler({ ...ctx, ownerReply }, "local");
      expect((await local(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "refused" });
      expect(acts).toEqual([]);
      expect((await handle(ask(), APP_ID))?.payload).toEqual({ ok: true, outcome: "delivered" });
      expect(acts).toEqual(["go ahead"]);
      expect(trail()).toEqual([
        ...Array.from(
          { length: 4 },
          () => "audit owner-reply origin=owner-reply to=- bytes=- waiting=- outcome=refused",
        ),
      ]);
    });

    test("a malformed payload is invalid_request, no messaging is unsupported, the act's code and a throw pass through", async () => {
      const acts: string[] = [];
      const handle = createHandler({
        ...ctx,
        ownerReply: (r) => {
          acts.push(r.text);
          return Promise.resolve({ ok: false, code: "ended", reason: "nolistener" });
        },
      });
      for (const bad of [
        { id: "nope" },
        { target: { task: "t-1", pane: "%3" } },
        { target: { pane: "%3" } },
        { target: { pane: "3", session } },
        { target: { pane: "%3", session: "nope" } },
        { text: "   \n" },
        { text: 5 },
        { extra: 1 },
      ]) {
        expect((await handle(ask(bad), APP_ID))?.payload).toMatchObject({ ok: false, code: "invalid_request" });
      }
      expect(acts).toEqual([]);
      expect((await handle(ask(), APP_ID))?.payload).toEqual({
        ok: false,
        code: "ended",
        reason: "nolistener",
        message: "that session has ended",
      });
      const untasked = ask({ target: { pane: "%3", session } });
      expect((await createHandler(ctx)(untasked, APP_ID))?.payload).toMatchObject({ ok: false, code: "unsupported" });
      const broken = createHandler({ ...ctx, ownerReply: () => Promise.reject(new Error("tmux said go ahead")) });
      expect((await broken(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "internal_error" });
      expect(trail()).toEqual([
        ...Array.from(
          { length: 8 },
          () => "audit owner-reply origin=owner-reply to=- bytes=- waiting=- outcome=invalid_request",
        ),
        'audit owner-reply origin=owner-reply to="untasked" bytes=- waiting=- outcome=unsupported',
        'audit owner-reply origin=owner-reply to="t-1" bytes=- waiting=- outcome=internal_error',
      ]);
      expect(lines.join("\n")).not.toContain("go ahead");
    });

    test("the leader's in-process ops carry no owner-reply op", () => {
      expect(Object.keys(createLocalOps(ctx, "leader"))).not.toContain("owner-reply");
    });
  });
});

describe("a task's spawn and the ref it carries", () => {
  const TASK = "tagged";
  const REF = { ref: "linear:ENG-1", url: "https://linear.app/x/issue/ENG-1" };

  // `log.warn` writes to stdout, not the audit sink: the drop's one line names the task and never the claim.
  let out: ReturnType<typeof spyOn<typeof console, "log">>;
  beforeEach(() => {
    out = spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => out.mockRestore());
  const warned = (): string =>
    out.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.includes(" warn spawn: ignored a ref"))
      .join("\n");

  const tagged = (extra: Record<string, unknown> = {}): Plain =>
    request("spawn", { repo: "myrepo", mode: "worktree", taskId: TASK, client: SCHEDULER_CLIENT, ref: REF, ...extra });

  function rig() {
    const ledger = LaunchLedger.memory();
    const tasks = new EndedTasks(ledger);
    let spawned = 0;
    const backend: SessionBackend = {
      spawn: () => {
        spawned += 1;
        return Promise.resolve({ window: "s", path: "/r/.claude/worktrees/s", registered: true, handle: "@1" });
      },
      sessions: () => Promise.resolve([]),
      doctor: () => Promise.resolve([]),
    };
    const handlerCtx: HandlerContext = { ...ctx, backend, getRepos: () => REPOS, tasks };
    return { ledger, tasks, spawns: () => spawned, handlerCtx };
  }

  test("sealed from the scheduler, over the relay or in process, in either mode, it is noted for an adapter and never logged", async () => {
    for (const mode of ["worktree", "here"] as const) {
      const relay = rig();
      // oxlint-disable-next-line no-await-in-loop -- each case has its own rig
      const relayReply = await createHandler(relay.handlerCtx)(tagged({ mode }), SCHEDULER_ID);
      const local = rig();
      // oxlint-disable-next-line no-await-in-loop -- as above
      const localReply = await createLocalOps(local.handlerCtx, "leader").spawn({
        repo: "myrepo",
        mode,
        taskId: TASK,
        client: SCHEDULER_CLIENT,
        ref: REF,
      });
      for (const [reply, { ledger, tasks, spawns }] of [
        [relayReply?.payload, relay],
        [localReply, local],
      ] as const) {
        expect(reply, mode).toMatchObject({ ok: true });
        expect(spawns(), mode).toBe(1);
        expect(tasks.ref(TASK), mode).toEqual(REF);
        // Internal: a note, not progress the leader would read as the session's own report.
        expect(ledger.progress().find((entry) => entry.taskId === TASK)).toBeUndefined();
      }
    }
    expect(logged()).not.toContain("linear.app");
    expect(logged()).not.toContain("ENG-1");
  });

  test("from any other sender, client or task-less spawn it runs but notes nothing, and the warn names no value", async () => {
    const cases: readonly (readonly [string, (h: HandlerContext) => Promise<Plain | null>, boolean])[] = [
      ["an app", (h) => createHandler(h)(tagged(), APP_ID), true],
      ["no sender", (h) => createHandler(h)(tagged(), undefined), true],
      ["the local socket", (h) => createHandler(h, "local")(tagged(), undefined), true],
      ["another client", (h) => createHandler(h)(tagged({ client: "mcp" }), SCHEDULER_ID), true],
      ["no task id", (h) => createHandler(h)(tagged({ taskId: undefined }), SCHEDULER_ID), false],
    ];
    for (const [why, send, hasTask] of cases) {
      const { ledger, tasks, spawns, handlerCtx } = rig();
      // oxlint-disable-next-line no-await-in-loop -- each case has its own rig
      const reply = await send(handlerCtx);
      expect(reply?.payload, why).toMatchObject({ ok: true });
      expect(spawns(), why).toBe(1);
      expect(
        ledger.notes().filter((note) => note.ref !== undefined),
        why,
      ).toEqual([]);
      expect(tasks.ref(TASK), why).toBeUndefined();
      expect(warned(), why).not.toContain("ENG-1");
      expect(warned(), why).not.toContain("linear.app");
      if (hasTask) expect(warned(), why).toContain(`(task "${TASK}")`);
      else expect(warned(), why).not.toBe("");
    }
  });

  test("a value this daemon does not read is dropped, never refused; a bad URL beside a good ref loses the URL alone", async () => {
    for (const ref of [{ ref: "no" }, { ref: 7 }, "linear:ENG-1", { url: REF.url }]) {
      const { tasks, spawns, handlerCtx } = rig();
      // oxlint-disable-next-line no-await-in-loop -- each case has its own rig
      const reply = await createHandler(handlerCtx)(tagged({ ref }), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({ ok: true });
      expect(spawns()).toBe(1);
      expect(tasks.ref(TASK)).toBeUndefined();
      expect(warned()).toContain(`(task "${TASK}")`);
    }
    const { tasks, handlerCtx } = rig();
    const reply = await createHandler(handlerCtx)(
      tagged({ ref: { ref: "linear:ENG-1", url: "http://linear.app/x" } }),
      SCHEDULER_ID,
    );
    expect(reply?.payload).toMatchObject({ ok: true });
    expect(tasks.ref(TASK)).toEqual({ ref: "linear:ENG-1" });
  });
});

describe("the session-digest op", () => {
  const PANE = { pane: "%3" };
  const ask = (payload: unknown = PANE): Plain => request("session-digest", payload);
  const held = {
    at: 1,
    agent: "claude",
    plan: { steps: [{ text: "secret plan step", status: "active" }], at: 1 },
  } as const;

  test("only an app on the relay leg reads it; a malformed pane, no source and a throw answer their codes", async () => {
    const reads: string[] = [];
    const sessionDigest = (pane: string) => {
      reads.push(pane);
      return Promise.resolve({ ok: true as const, sessionDigest: held });
    };
    const handle = createHandler({ ...ctx, sessionDigest });
    expect((await handle(ask(), APP_ID))?.payload).toEqual({ ok: true, sessionDigest: held });
    for (const from of [SCHEDULER_ID, undefined]) {
      expect((await handle(ask(), from))?.payload).toMatchObject({ ok: false, code: "refused" });
    }
    const local = createHandler({ ...ctx, sessionDigest }, "local");
    expect((await local(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "refused" });
    for (const bad of [{}, { pane: "3" }, { pane: "%3", extra: 1 }, "nope"]) {
      expect((await handle(ask(bad), APP_ID))?.payload).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(reads).toEqual(["%3"]);
    expect((await createHandler(ctx)(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "unsupported" });
    const broken = createHandler({ ...ctx, sessionDigest: () => Promise.reject(new Error("tmux gone")) });
    expect((await broken(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "internal_error" });
    // Session text never reaches a log: the request line names the op alone.
    expect(logged()).toContain('op="session-digest"');
    expect(logged()).not.toContain("secret plan step");
    expect(logged()).not.toContain("%3");
  });
});

describe("the session-view op", () => {
  const LEASE = "0f6e1c2a-7b3d-4e5f-9a8b-1c2d3e4f5a6b";
  const open = { pane: "%3", op: "open", lease: LEASE };
  const ask = (payload: unknown = open): Plain => request("session-view", payload);
  const AUDIT = /^audit session-view origin=session-view op=(?:open|renew|close|-) outcome=[a-z_]+$/u;

  test("only an app on the relay leg opens one; each refusal and open audits its op and outcome alone", async () => {
    const asked: unknown[] = [];
    const sessionView = (viewRequest: unknown) => {
      asked.push(viewRequest);
      return Promise.resolve({ ok: true as const, seq: 4 });
    };
    const handle = createHandler({ ...ctx, sessionView });
    expect((await handle(ask(), APP_ID))?.payload).toEqual({ ok: true, seq: 4 });
    for (const from of [SCHEDULER_ID, undefined]) {
      expect((await handle(ask(), from))?.payload).toMatchObject({ ok: false, code: "refused" });
    }
    const local = createHandler({ ...ctx, sessionView }, "local");
    expect((await local(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "refused" });
    for (const bad of [{}, { ...open, op: "peek" }, { ...open, lease: "short" }, { ...open, extra: 1 }]) {
      expect((await handle(ask(bad), APP_ID))?.payload).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(asked).toEqual([open]);
    expect((await createHandler(ctx)(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "unsupported" });
    const broken = createHandler({ ...ctx, sessionView: () => Promise.reject(new Error("tmux gone")) });
    expect((await broken(ask(), APP_ID))?.payload).toMatchObject({ ok: false, code: "internal_error" });
    const audit = lines.filter((line) => line.startsWith("audit session-view"));
    expect(audit).toEqual([
      "audit session-view origin=session-view op=open outcome=ok",
      "audit session-view origin=session-view op=- outcome=refused",
      "audit session-view origin=session-view op=- outcome=refused",
      "audit session-view origin=session-view op=- outcome=refused",
      "audit session-view origin=session-view op=- outcome=invalid_request",
      "audit session-view origin=session-view op=- outcome=invalid_request",
      "audit session-view origin=session-view op=- outcome=invalid_request",
      "audit session-view origin=session-view op=- outcome=invalid_request",
      "audit session-view origin=session-view op=open outcome=unsupported",
      "audit session-view origin=session-view op=open outcome=internal_error",
    ]);
    for (const line of audit) expect(line).toMatch(AUDIT);
    // Neither a pane nor a lease reaches a log or an audit line.
    expect([...lines, logged()].join("\n")).not.toContain(LEASE);
    expect(lines.join("\n")).not.toContain("%3");
  });

  test("a renewal that holds writes no audit line; one that fails does", async () => {
    let reply: { ok: true } | { ok: false; code: "expired"; message: string } = { ok: true };
    const handle = createHandler({ ...ctx, sessionView: () => Promise.resolve(reply) });
    await handle(ask({ ...open, op: "renew" }), APP_ID);
    reply = { ok: false, code: "expired", message: "gone" };
    await handle(ask({ ...open, op: "renew" }), APP_ID);
    await handle(ask({ ...open, op: "close" }), APP_ID);
    expect(lines.filter((line) => line.startsWith("audit session-view"))).toEqual([
      "audit session-view origin=session-view op=renew outcome=expired",
      "audit session-view origin=session-view op=close outcome=expired",
    ]);
  });
});
