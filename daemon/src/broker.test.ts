import { describe, expect, test } from "bun:test";
import { CONNECT_TIMEOUT_MS, LazyRelay } from "./app-relay.ts";
import {
  OP_TIMEOUT_MS,
  AGENT_DEP_SENTINEL,
  CAPABILITIES,
  depsBasis,
  promptBasis,
  QUEUE_MAX_TASKS,
  RequestFailure,
  STORE_LIST_TIMEOUT_MS,
  STORE_TIMEOUT_MS,
  type AccountRecord,
  type Capability,
  type RequestOp,
  type SchedulerAvailability,
  type Task,
} from "@seance/shared";
import { fakeRelay, machine, type FakeRelay } from "../test/fake-app-relay.ts";
import { pollUntil } from "../test/fixtures.ts";
import { AMEND_DEPS_UNSUPPORTED, CODEX_FAMILIES_UNSUPPORTED } from "./auto.ts";
import { createBroker, parseBrokerRequest, type Broker } from "./broker.ts";
import {
  brokerDeadlineMs,
  brokerSchedulerDeadlineMs,
  parseBrokerReply,
  parseMachines,
  parseSchedulerAvailability,
  parseTaskCreated,
  type BrokerReply,
} from "./broker-protocol.ts";

const SELF = "device-self";
const REMOTE = machine({ deviceId: "device-2", name: "Linux Box" });

interface Rig {
  readonly broker: Broker;
  readonly fakes: FakeRelay[];
  readonly lines: string[];
}

function rig(
  respond: (op: RequestOp, payload: unknown) => unknown = () => ({ sessions: [], at: 1 }),
  opts: {
    readonly status?: "open" | "rejected";
    readonly maxInFlight?: number;
    /** Holds the dial: the relay client is built only once this settles, as a cold connect would be. */
    readonly dial?: Promise<void>;
    readonly idleMs?: number;
    readonly now?: () => number;
    readonly scheduler?: SchedulerAvailability;
    readonly accounts?: readonly AccountRecord[];
    /** What this machine's registry entry advertises: the leader's, in a test that makes it the leader. */
    readonly capabilities?: readonly Capability[];
  } = {},
): Rig {
  const fakes: FakeRelay[] = [];
  const lines: string[] = [];
  const relay = new LazyRelay({
    create: async () => {
      await opts.dial;
      const self = machine({
        deviceId: SELF,
        name: "This Box",
        ...(opts.capabilities === undefined ? {} : { capabilities: opts.capabilities }),
      });
      const fake = fakeRelay([self, REMOTE], respond, opts.status);
      if (opts.scheduler !== undefined) fake.setState({ scheduler: opts.scheduler });
      if (opts.accounts !== undefined) fake.accounts = opts.accounts;
      fakes.push(fake);
      return fake;
    },
    ...(opts.idleMs === undefined ? {} : { idleMs: opts.idleMs }),
  });
  const broker = createBroker({
    selfDeviceId: SELF,
    relay,
    auditSink: (line) => void lines.push(line),
    ...(opts.maxInFlight === undefined ? {} : { maxInFlight: opts.maxInFlight }),
    ...(opts.now === undefined ? {} : { now: opts.now }),
  });
  return { broker, fakes, lines };
}

function request(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    v: 1,
    kind: "broker",
    id: "r1",
    action: "request",
    deviceId: "device-2",
    remoteOp: "sessions",
    payload: {},
    ...extra,
  };
}

const TASK_ID = "11111111-2222-4333-8444-555555555555";
const LEADING: SchedulerAvailability = { kind: "ready", deviceId: SELF, term: 4 };
const CONTINUES = {
  task: "22222222-3333-4444-8555-666666666666",
  at: { deviceId: "device-2", exclave: "default", clone: "seance" },
};

function frame(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { v: 1, kind: "broker", id: "s1", action: "scheduler", ...extra };
}

function enqueue(
  specExtra: Record<string, unknown> = {},
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return frame({
    schedulerOp: "enqueue",
    taskId: TASK_ID,
    spec: { repo: "github.com/m/seance", mode: "worktree", prompt: "secret plans", client: "mcp", ...specExtra },
    ...extra,
  });
}

function parsedRequest(raw: Record<string, unknown>): Record<string, unknown> {
  const parsed = parseBrokerRequest(raw, SELF);
  if (!("request" in parsed)) throw new Error(`expected a request, got ${parsed.code}: ${parsed.message}`);
  return { ...parsed.request };
}

function refusedCode(raw: Record<string, unknown>): string {
  const parsed = parseBrokerRequest(raw, SELF);
  if (!("code" in parsed)) throw new Error("expected a refusal");
  return parsed.code;
}

function failed(reply: BrokerReply): { code: string; message: string; reason?: string } {
  if (reply.ok) throw new Error(`expected a failure, got ${JSON.stringify(reply)}`);
  return reply;
}

describe("parseBrokerRequest refuses everything off the allowlist", () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ["an encryption request", request({ action: "seal" }), "unsupported"],
    ["a decryption request", request({ action: "open" }), "unsupported"],
    ["a key export", request({ action: "export-key" }), "unsupported"],
    ["a registry delete", request({ action: "forget" }), "unsupported"],
    ["a newer protocol version", request({ v: 2 }), "unsupported"],
    ["remote rescan", request({ remoteOp: "rescan" }), "op_not_allowed"],
    [
      "remote availability (a keyless machine closes nothing)",
      request({ remoteOp: "availability", payload: { open: false } }),
      "op_not_allowed",
    ],
    [
      "remote custodian (the owner's app act, never brokered)",
      request({ remoteOp: "custodian", payload: { act: "pause" } }),
      "op_not_allowed",
    ],
    ["remote update-available", request({ remoteOp: "update-available" }), "op_not_allowed"],
    ["remote machine-info", request({ remoteOp: "machine-info" }), "op_not_allowed"],
    ["a forget smuggled in as an op", request({ remoteOp: "forget" }), "op_not_allowed"],
    ["the group address", request({ deviceId: "machines" }), "invalid_target"],
    ["the app address", request({ deviceId: "app" }), "invalid_target"],
    ["this machine", request({ deviceId: SELF }), "self_target"],
    ["no deviceId", request({ deviceId: undefined }), "invalid_request"],
    ["a malformed spawn", request({ remoteOp: "spawn", payload: { repo: "" } }), "invalid_request"],
    [
      "a spawn with a non-boolean plan",
      request({ remoteOp: "spawn", payload: { repo: "r", mode: "here", plan: "yes" } }),
      "invalid_request",
    ],
    [
      "a remote continue spawn, which only the scheduler makes",
      request({
        remoteOp: "spawn",
        payload: { repo: "r", mode: "continue", taskId: TASK_ID, continues: "t-0", client: "scheduler" },
      }),
      "invalid_request",
    ],
    ["a malformed despawn", request({ remoteOp: "despawn", payload: { id: 12 } }), "invalid_request"],
    ["no id", request({ id: undefined }), "invalid_request"],
    ["not an object", { length: 3 }, "invalid_request"],
  ];
  for (const [label, raw, code] of cases) {
    test(label, () => {
      const parsed = parseBrokerRequest(raw, SELF);
      const got: string | null = "code" in parsed ? parsed.code : null;
      expect(got).toBe(code);
    });
  }

  test("a spawn payload is rebuilt from validated fields, so nothing else reaches the wire", () => {
    const parsed = parseBrokerRequest(
      request({
        remoteOp: "spawn",
        payload: { repo: "seance", mode: "worktree", prompt: "p", client: "mcp", plan: true, smuggled: "x" },
      }),
      SELF,
    );
    if (!("request" in parsed) || parsed.request.action !== "request") throw new Error("expected a request");
    expect(parsed.request.payload).toEqual({
      repo: "seance",
      mode: "worktree",
      prompt: "p",
      plan: true,
      client: "mcp",
    });
  });

  test("a brokered steer travels with plan, for a target daemon that drops the level", () => {
    const parsed = parseBrokerRequest(
      request({ remoteOp: "spawn", payload: { repo: "seance", mode: "here", autonomy: "steer" } }),
      SELF,
    );
    if (!("request" in parsed) || parsed.request.action !== "request") throw new Error("expected a request");
    expect(parsed.request.payload).toEqual({
      repo: "seance",
      mode: "here",
      autonomy: "steer",
      plan: true,
      client: "mcp",
    });
  });

  test("sessions carries no payload at all", () => {
    const parsed = parseBrokerRequest(request({ payload: { anything: 1 } }), SELF);
    if (!("request" in parsed) || parsed.request.action !== "request") throw new Error("expected a request");
    expect(parsed.request.payload).toEqual({});
  });
});

describe("parseBrokerRequest on scheduler frames", () => {
  test("fleet and every allowlisted scheduler op parse", () => {
    expect(parsedRequest({ v: 1, kind: "broker", id: "f", action: "fleet" })).toMatchObject({ action: "fleet" });
    expect(parsedRequest(frame({ schedulerOp: "queue" }))).toMatchObject({ schedulerOp: "queue" });
    expect(parsedRequest(frame({ schedulerOp: "accounts" }))).toMatchObject({ schedulerOp: "accounts" });
    expect(parsedRequest(frame({ schedulerOp: "cancel", taskId: TASK_ID }))).toMatchObject({
      schedulerOp: "cancel",
      taskId: TASK_ID,
    });
    expect(parsedRequest(frame({ schedulerOp: "run-now", taskId: TASK_ID }))).toMatchObject({
      schedulerOp: "run-now",
      taskId: TASK_ID,
    });
    expect(parsedRequest(frame({ schedulerOp: "pass", taskId: TASK_ID }))).toMatchObject({
      schedulerOp: "pass",
      taskId: TASK_ID,
    });
    expect(parsedRequest(enqueue())).toMatchObject({ schedulerOp: "enqueue", taskId: TASK_ID });
    // A deferred enqueue and amend carry the time through the parsers; a bad one is refused.
    expect(parsedRequest(enqueue({ notBefore: 1_900_000_000_000 }))["spec"]).toMatchObject({
      notBefore: 1_900_000_000_000,
    });
    expect(refusedCode(enqueue({ notBefore: -1 }))).toBe("invalid_request");
    expect(
      parsedRequest(frame({ schedulerOp: "amend", amend: { taskId: TASK_ID, notBefore: null } }))["amend"],
    ).toEqual({
      taskId: TASK_ID,
      notBefore: null,
    });
    // A keyless peer names no basis: its broker's daemon reads the prompt for one.
    const append = { taskId: TASK_ID, prompt: { mode: "append", text: "more" } };
    const parsed = parsedRequest(frame({ schedulerOp: "amend", amend: { ...append } }));
    expect(parsed).toMatchObject({ schedulerOp: "amend" });
    expect(parsed["amend"]).toEqual(append);
    // A deps change is a change, never a list: a malformed one is refused here, never dropped on the way.
    expect(refusedCode(frame({ schedulerOp: "amend", amend: { ...append, deps: [] } }))).toBe("invalid_request");
    expect(refusedCode(frame({ schedulerOp: "amend", amend: { ...append, deps: { add: [], extra: 1 } } }))).toBe(
      "invalid_request",
    );
    expect(refusedCode(frame({ schedulerOp: "amend", amend: { ...append, state: "running" } }))).toBe(
      "invalid_request",
    );
    expect(
      parsedRequest(frame({ schedulerOp: "amend", amend: { taskId: TASK_ID, deps: { drop: ["t-0"] } } }))["amend"],
    ).toEqual({ taskId: TASK_ID, deps: { drop: ["t-0"] } });
    // The owner's labels are the PWA's alone: a session's broker never carries them.
    expect(refusedCode(frame({ schedulerOp: "amend", amend: { taskId: TASK_ID, ownerTags: { label: "x" } } }))).toBe(
      "invalid_request",
    );
    expect(refusedCode(frame({ schedulerOp: "amend", amend: { ...append, ownerTags: { label: "x" } } }))).toBe(
      "invalid_request",
    );
  });

  const refused: [string, Record<string, unknown>, string][] = [
    ["mark-done", frame({ schedulerOp: "mark-done", taskId: TASK_ID }), "op_not_allowed"],
    ["pause", frame({ schedulerOp: "pause" }), "op_not_allowed"],
    ["discard", frame({ schedulerOp: "discard", taskId: TASK_ID, version: 1 }), "op_not_allowed"],
    ["route-preview", frame({ schedulerOp: "route-preview" }), "op_not_allowed"],
    ["no scheduler op", frame(), "op_not_allowed"],
    ["a cancel without a task id", frame({ schedulerOp: "cancel" }), "invalid_request"],
    ["a cancel of an id that is not one", frame({ schedulerOp: "cancel", taskId: "../x" }), "invalid_request"],
    ["a run-now of an id that is not one", frame({ schedulerOp: "run-now", taskId: "../x" }), "invalid_request"],
    ["a pass of an id that is not one", frame({ schedulerOp: "pass", taskId: "../x" }), "invalid_request"],
    ["a pass with no task id", frame({ schedulerOp: "pass" }), "invalid_request"],
    ["an amend with no amendment", frame({ schedulerOp: "amend" }), "invalid_request"],
    ["an amend that changes nothing", frame({ schedulerOp: "amend", amend: { taskId: TASK_ID } }), "invalid_request"],
    [
      "an amend of an id that is not one",
      frame({ schedulerOp: "amend", amend: { taskId: "../x", title: "t" } }),
      "invalid_request",
    ],
    [
      "an amend with a mode it does not know",
      frame({ schedulerOp: "amend", amend: { taskId: TASK_ID, prompt: { mode: "rewrite", text: "x" } } }),
      "invalid_request",
    ],
    [
      "an amend past the prompt bound",
      frame({ schedulerOp: "amend", amend: { taskId: TASK_ID, prompt: { mode: "append", text: "x".repeat(8_193) } } }),
      "invalid_request",
    ],
    [
      "an amend whose basis is not one",
      frame({
        schedulerOp: "amend",
        amend: { taskId: TASK_ID, prompt: { mode: "append", text: "x" }, basis: "nope" },
      }),
      "invalid_request",
    ],
    ["an enqueue with a bad task id", enqueue({}, { taskId: "not an id" }), "invalid_request"],
    ["an enqueue with no spec", frame({ schedulerOp: "enqueue", taskId: TASK_ID }), "invalid_request"],
    ["an unparseable spec", enqueue({ mode: "sideways" }), "invalid_request"],
    ["a spec over the prompt bound", enqueue({ prompt: "x".repeat(100_000) }), "invalid_request"],
    ["a continue spec without continues", enqueue({ mode: "continue" }), "invalid_request"],
    ["continues on a worktree spec", enqueue({ continues: CONTINUES }), "invalid_request"],
    ["a spec with lineage", enqueue({ lineage: { deviceId: "device-2", exclave: "default" } }), "invalid_request"],
    ["a spec with base", enqueue({ base: { deviceId: "device-2", exclave: "default" } }), "invalid_request"],
    ["the PWA as client", enqueue({ client: "pwa" }), "invalid_request"],
    ["raycast as client", enqueue({ client: "raycast" }), "invalid_request"],
    ["the scheduler as client", enqueue({ client: "scheduler" }), "invalid_request"],
    ["no client", enqueue({ client: undefined }), "invalid_request"],
  ];
  for (const [label, raw, code] of refused) {
    test(`${label} is refused`, () => {
      expect(refusedCode(raw)).toBe(code);
    });
  }

  test("the cli is a client a keyless peer may claim", () => {
    expect(parsedRequest(enqueue({ client: "cli" }))).toMatchObject({ spec: { client: "cli" } });
  });

  test("B4: repeat is not brokered, on an enqueue or an amend", () => {
    const repeat = { start: "2026-12-07T09:00:00", timeZone: "Europe/Oslo", recurrenceRules: [{ frequency: "daily" }] };
    expect(refusedCode(enqueue({ repeat }))).toBe("invalid_request");
    expect(refusedCode(frame({ schedulerOp: "amend", amend: { taskId: TASK_ID, repeat } }))).toBe("invalid_request");
    expect(refusedCode(frame({ schedulerOp: "amend", amend: { taskId: TASK_ID, repeat: null } }))).toBe(
      "invalid_request",
    );
  });

  test("a continue spec parses with its continues, and lineage beside it is still refused", () => {
    const spec = { mode: "continue", continues: CONTINUES };
    expect(parsedRequest(enqueue(spec))["spec"]).toEqual({
      repo: "github.com/m/seance",
      mode: "continue",
      prompt: "secret plans",
      client: "mcp",
      continues: CONTINUES,
    });
    expect(refusedCode(enqueue({ ...spec, lineage: { deviceId: "device-2", exclave: "default" } }))).toBe(
      "invalid_request",
    );
  });

  test("what is sealed is the parsed spec: fields it does not know never survive, pins keep only what they carry", () => {
    const parsed = parsedRequest(
      enqueue({
        smuggled: "x",
        createdAt: 1,
        pin: { deviceId: "device-2", exclave: "default", account: "org-a:me", also: 1 },
        avoid: ["device-3"],
      }),
    );
    expect(parsed["spec"]).toEqual({
      repo: "github.com/m/seance",
      mode: "worktree",
      prompt: "secret plans",
      client: "mcp",
      pin: { deviceId: "device-2", account: "org-a:me" },
      avoid: ["device-3"],
    });
  });

  test("queue and accounts forward nothing the peer put beside them", () => {
    expect(parsedRequest(frame({ schedulerOp: "queue", taskId: TASK_ID, spec: { repo: "x" }, key: "k" }))).toEqual({
      v: 1,
      kind: "broker",
      id: "s1",
      action: "scheduler",
      schedulerOp: "queue",
    });
  });

  test("queue carries a tasks filter only as the leader's parser holds it", () => {
    expect(parsedRequest(frame({ schedulerOp: "queue", tasks: [TASK_ID] }))).toEqual({
      v: 1,
      kind: "broker",
      id: "s1",
      action: "scheduler",
      schedulerOp: "queue",
      tasks: [TASK_ID],
    });
    const tooMany = Array.from({ length: QUEUE_MAX_TASKS + 1 }, () => TASK_ID);
    for (const tasks of [["not a task id"], TASK_ID, tooMany]) {
      expect(parseBrokerRequest(frame({ schedulerOp: "queue", tasks }), SELF)).toMatchObject({
        code: "invalid_request",
      });
    }
  });

  test("queue carries a remote filter only as the leader's parser holds it", () => {
    expect(parsedRequest(frame({ schedulerOp: "queue", remote: "session_01Abc" }))).toMatchObject({
      schedulerOp: "queue",
      remote: "session_01Abc",
    });
    expect(parseBrokerRequest(frame({ schedulerOp: "queue", remote: "cshk_01Abc" }), SELF)).toMatchObject({
      code: "invalid_request",
    });
  });

  test("a remote filter reaches only a leader advertising queueRemote", async () => {
    const queue = { at: 1, tasks: [] };
    for (const [capabilities, sent] of [
      [[CAPABILITIES.queueRemote], { remote: "session_01Abc" }],
      [[], {}],
    ] as const) {
      const { broker, fakes } = rig(() => queue, { scheduler: LEADING, capabilities });
      // oxlint-disable-next-line no-await-in-loop -- one rig at a time
      await broker.handle(frame({ schedulerOp: "queue", remote: "session_01Abc" }));
      expect(fakes[0]?.requests.map((r) => [r.op, r.payload])).toEqual([["queue", sent]]);
      broker.stop();
    }
  });
});

describe("the broker's scheduler actions", () => {
  test("an enqueue is sealed from the parsed spec: the daemon's clock, the peer's id and claimed client", async () => {
    const { broker, fakes, lines } = rig(undefined, { now: () => 5_000 });
    const reply = await broker.handle(enqueue({ client: "cli" }));
    expect(reply).toMatchObject({ ok: true, re: "s1", data: { ok: true, landedEarlier: false } });
    expect(fakes[0]?.creates).toEqual([
      {
        id: TASK_ID,
        state: "queued",
        createdAt: 5_000,
        spec: { repo: "github.com/m/seance", mode: "worktree", prompt: "secret plans", client: "cli" },
      },
    ]);
    expect(lines).toContain(
      `audit broker origin=local-broker action=scheduler op="enqueue" task="${TASK_ID}" claimed_client="cli" id="s1"`,
    );
    expect(lines).toContain(
      `audit enqueue origin=local-broker claimed_client=cli task="${TASK_ID}" createdAt=5000 queued`,
    );
    expect(lines.join("\n")).not.toContain("secret plans");
    broker.stop();
  });

  describe("a continue enqueue", () => {
    const spec = { mode: "continue", continues: CONTINUES };

    test("is sealed with its continues and audited with the id it continues, once the leader advertises the capability", async () => {
      const { broker, fakes, lines } = rig(undefined, {
        now: () => 5_000,
        scheduler: LEADING,
        capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession],
      });
      const reply = await broker.handle(enqueue({ ...spec, client: "cli" }));
      expect(reply).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates).toEqual([
        expect.objectContaining({
          id: TASK_ID,
          spec: expect.objectContaining({ mode: "continue", continues: CONTINUES }),
        }),
      ]);
      expect(lines).toContain(
        `audit enqueue origin=local-broker claimed_client=cli task="${TASK_ID}" continues="${CONTINUES.task}" createdAt=5000 queued`,
      );
      expect(lines).toContainEqual(
        expect.stringMatching(
          new RegExp(
            `^audit broker origin=local-broker action=scheduler op="enqueue" task="${TASK_ID}" claimed_client="cli" continues="${CONTINUES.task}" id=`,
            "u",
          ),
        ),
      );
      broker.stop();
    });

    test("is refused, nothing stored, when the leader lacks the capability, is unverified, or there is none", async () => {
      const cases = [
        rig(undefined, { scheduler: LEADING }),
        rig(undefined, {
          scheduler: { kind: "unverified", deviceId: SELF, term: 4 },
          capabilities: [CAPABILITIES.continueTask, CAPABILITIES.continueSession],
        }),
        rig(),
      ];
      for (const { broker, fakes } of cases) {
        // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
        expect(failed(await broker.handle(enqueue(spec)))).toMatchObject({ code: "invalid_request" });
        expect(fakes[0]?.creates ?? []).toEqual([]);
        broker.stop();
      }
    });

    test("an ordinary enqueue needs no capability and its audit line has no continues", async () => {
      const { broker, fakes, lines } = rig(undefined, { now: () => 5_000, scheduler: LEADING });
      await broker.handle(enqueue());
      expect(fakes[0]?.creates).toHaveLength(1);
      expect(lines.join("\n")).not.toContain("continues=");
      broker.stop();
    });
  });

  describe("an enqueue carrying requires", () => {
    const spec = { requires: ["atlas"] };

    test("is sealed with it once the leader advertises traits", async () => {
      const { broker, fakes } = rig(undefined, {
        now: () => 5_000,
        scheduler: LEADING,
        capabilities: [CAPABILITIES.traits],
      });
      expect(await broker.handle(enqueue({ ...spec, client: "cli" }))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates).toEqual([expect.objectContaining({ spec: expect.objectContaining(spec) })]);
      broker.stop();
    });

    test("is refused, nothing stored, when the leader lacks the capability, is unverified, or there is none", async () => {
      const cases = [
        rig(undefined, { scheduler: LEADING }),
        rig(undefined, {
          scheduler: { kind: "unverified", deviceId: SELF, term: 4 },
          capabilities: [CAPABILITIES.traits],
        }),
        rig(),
      ];
      for (const { broker, fakes } of cases) {
        // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
        expect(failed(await broker.handle(enqueue(spec)))).toMatchObject({ code: "invalid_request" });
        expect(fakes[0]?.creates ?? []).toEqual([]);
        broker.stop();
      }
    });
  });

  describe("an enqueue carrying tags", () => {
    const spec = { tags: { "creator.ref": "linear:ENG-1" } };

    test("is sealed with them once the leader advertises taskTags", async () => {
      const { broker, fakes } = rig(undefined, {
        now: () => 5_000,
        scheduler: LEADING,
        capabilities: [CAPABILITIES.taskTags],
      });
      expect(await broker.handle(enqueue({ ...spec, client: "cli" }))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates).toEqual([expect.objectContaining({ spec: expect.objectContaining(spec) })]);
      broker.stop();
    });

    test("is refused, nothing stored, when the leader lacks the capability, is unverified, or there is none", async () => {
      const cases = [
        rig(undefined, { scheduler: LEADING }),
        rig(undefined, {
          scheduler: { kind: "unverified", deviceId: SELF, term: 4 },
          capabilities: [CAPABILITIES.taskTags],
        }),
        rig(),
      ];
      for (const { broker, fakes } of cases) {
        // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
        expect(failed(await broker.handle(enqueue(spec)))).toMatchObject({ code: "invalid_request" });
        expect(fakes[0]?.creates ?? []).toEqual([]);
        broker.stop();
      }
    });

    test("is refused when a tag's value or key would be dropped, not queued untagged", async () => {
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.taskTags] });
      for (const tags of [
        { "creator.ref": "ENG-1" },
        { "creator.ref": "linear:ENG-1", "creator.ref-url": "http://linear.app/x" },
        { "creator.ref": "linear:ENG-1", "unknown.key": "x" },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
        expect(failed(await broker.handle(enqueue({ tags })))).toMatchObject({ code: "invalid_request" });
      }
      expect(fakes[0]?.creates ?? []).toEqual([]);
      broker.stop();
    });

    test("is refused beside a key that is not the creator's, even to a leader that takes tags", async () => {
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.taskTags] });
      const reply = failed(
        await broker.handle(enqueue({ tags: { "creator.ref": "linear:ENG-1", "owner.label": "x" } })),
      );
      expect(reply).toMatchObject({ code: "invalid_request" });
      expect(fakes[0]?.creates ?? []).toEqual([]);
      broker.stop();
    });
  });

  describe("an enqueue carrying agent codex", () => {
    const spec = { agent: "codex", autonomy: "auto" };

    test("is sealed with it once the leader advertises codex", async () => {
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.codex] });
      expect(await broker.handle(enqueue({ ...spec, client: "cli" }))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates).toEqual([expect.objectContaining({ spec: expect.objectContaining(spec) })]);
      broker.stop();
    });

    test("takes the sentinel a client sends ahead beside agent, and stores no copy of it in deps", async () => {
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.codex] });
      const sent = { ...spec, deps: [AGENT_DEP_SENTINEL] };
      expect(await broker.handle(enqueue(sent))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates[0]?.spec).toMatchObject(spec);
      expect(fakes[0]?.creates[0]?.spec.deps ?? []).toEqual([]);
      broker.stop();
    });

    test("is refused, nothing stored, when the leader lacks the capability, is unverified, or there is none", async () => {
      const cases = [
        rig(undefined, { scheduler: LEADING }),
        rig(undefined, {
          scheduler: { kind: "unverified", deviceId: SELF, term: 4 },
          capabilities: [CAPABILITIES.codex],
        }),
        rig(),
      ];
      for (const { broker, fakes } of cases) {
        // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
        expect(failed(await broker.handle(enqueue(spec)))).toMatchObject({ code: "invalid_request" });
        expect(fakes[0]?.creates ?? []).toEqual([]);
        broker.stop();
      }
    });

    test("at checkpoint, explicit or the default, only to a leader advertising codexCheckpoint", async () => {
      const older = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.codex] });
      for (const fields of [{ autonomy: "checkpoint" }, { autonomy: undefined }]) {
        // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
        expect(failed(await older.broker.handle(enqueue({ ...spec, ...fields })))).toMatchObject({
          code: "invalid_request",
        });
      }
      expect(older.fakes[0]?.creates ?? []).toEqual([]);
      older.broker.stop();

      const capabilities = [CAPABILITIES.codex, CAPABILITIES.codexCheckpoint];
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities });
      const checkpoint = { agent: "codex", autonomy: "checkpoint" };
      expect(await broker.handle(enqueue(checkpoint))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates[0]?.spec).toMatchObject(checkpoint);
      broker.stop();
    });

    test("at effort max, only to a leader advertising codexMax", async () => {
      const older = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.codex] });
      expect(failed(await older.broker.handle(enqueue({ ...spec, effort: "max" })))).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("runs no Codex task at effort max"),
      });
      expect(older.fakes[0]?.creates ?? []).toEqual([]);
      older.broker.stop();

      const { broker, fakes } = rig(undefined, {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.codex, CAPABILITIES.codexMax],
      });
      expect(await broker.handle(enqueue({ ...spec, effort: "max" }))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates[0]?.spec).toMatchObject({ ...spec, effort: "max" });
      broker.stop();
    });

    test("at steer, only to a leader advertising codexSteer", async () => {
      const steer = { ...spec, autonomy: "steer" };
      const older = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.codex] });
      expect(failed(await older.broker.handle(enqueue(steer)))).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("runs no Codex task at autonomy steer"),
      });
      expect(older.fakes[0]?.creates ?? []).toEqual([]);
      older.broker.stop();

      const { broker, fakes } = rig(undefined, {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.codex, CAPABILITIES.codexSteer],
      });
      expect(await broker.handle(enqueue(steer))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates[0]?.spec).toMatchObject({ agent: "codex", autonomy: "steer", plan: true });
      broker.stop();
    });

    test("with files, only to a leader advertising codexAttachments", async () => {
      const attachments = [
        {
          id: "0b6f0c9e-1a2b-4c3d-8e9f-000000000001",
          name: "shot.png",
          type: "image/png",
          size: 1024,
          hash: "A".repeat(43),
        },
      ];
      const older = rig(undefined, {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.codex, CAPABILITIES.attachments],
      });
      expect(failed(await older.broker.handle(enqueue({ ...spec, attachments })))).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining("does not give Codex tasks files"),
      });
      expect(older.fakes[0]?.creates ?? []).toEqual([]);
      // The same spec without files is what the older leader takes: the new clause is what refused.
      expect(await older.broker.handle(enqueue(spec))).toMatchObject({ ok: true, data: { ok: true } });
      older.broker.stop();

      // A Claude task's manifest needs the leader's `attachments` flag alone.
      const bare = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.codex] });
      expect(failed(await bare.broker.handle(enqueue({ ...spec, attachments })))).toMatchObject({
        message: expect.stringContaining("does not take attachments"),
      });
      bare.broker.stop();

      const capabilities = [CAPABILITIES.codex, CAPABILITIES.attachments, CAPABILITIES.codexAttachments];
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities });
      expect(await broker.handle(enqueue({ ...spec, attachments }))).toMatchObject({ ok: true, data: { ok: true } });
      expect(fakes[0]?.creates[0]?.spec).toMatchObject({ ...spec, attachments });
      broker.stop();
    });

    test("is refused beside a field V1 does not run, even to a leader that takes codex", async () => {
      const capabilities = [CAPABILITIES.codex, CAPABILITIES.codexCheckpoint];
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities });
      for (const fields of [
        { effort: "max", model: "gpt-5-codex" },
        { autonomy: "steer" },
        { autonomy: undefined, plan: true },
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
        expect(failed(await broker.handle(enqueue({ ...spec, ...fields })))).toMatchObject({
          code: "invalid_request",
        });
      }
      expect(fakes[0]?.creates ?? []).toEqual([]);
      broker.stop();
    });
  });

  test("a peer's createdAt is ignored, not honoured", async () => {
    const { broker, fakes } = rig(undefined, { now: () => 7_000 });
    await broker.handle(enqueue({ createdAt: 1 }, { createdAt: 1, task: { createdAt: 1 } }));
    expect(fakes[0]?.creates.map((task) => task.createdAt)).toEqual([7_000]);
    broker.stop();
  });

  // The fake takes the `Task`, not the store frame, so `expect: 0` is not observable here. The shared client's
  // `createTask` suite (pwa/test/client-store.test.ts) asserts the put is at `expect: 0` and that a repeat
  // reads `landedEarlier`. This is the broker's half: the answer and its audit line.
  test("a repeated id's landedEarlier answer is relayed and audited as such", async () => {
    const { broker, fakes, lines } = rig(undefined, { now: () => 5_000 });
    const seen = new Set<string>();
    // The relay's answer to a create at `expect: 0` on a key that holds a record.
    const onCreate = (task: Task): { ok: true; landedEarlier: boolean } => {
      const again = seen.has(task.id);
      seen.add(task.id);
      return { ok: true, landedEarlier: again };
    };
    const first = await broker.handle(enqueue());
    // The first dial made the fake; point its answers at the stateful relay.
    const fake = fakes[0];
    if (fake === undefined) throw new Error("expected a relay");
    fake.onCreate = onCreate;
    seen.add(TASK_ID);
    const second = await broker.handle(enqueue({}, { id: "s2" }));
    expect(first).toMatchObject({ data: { ok: true, landedEarlier: false } });
    expect(second).toMatchObject({ ok: true, re: "s2", data: { ok: true, landedEarlier: true } });
    expect(lines).toContain(
      `audit enqueue origin=local-broker claimed_client=mcp task="${TASK_ID}" createdAt=5000 queued landedEarlier=true`,
    );
    broker.stop();
  });

  test("a refused create is relayed with its code and audited as refused", async () => {
    const { broker, fakes, lines } = rig();
    await broker.handle(enqueue({}, { id: "warm" }));
    const fake = fakes[0];
    if (fake === undefined) throw new Error("expected a relay");
    fake.onCreate = () => ({ ok: false, code: "rate_limited" });
    const reply = await broker.handle(enqueue({}, { id: "s2" }));
    expect(reply).toMatchObject({ ok: true, data: { ok: false, code: "rate_limited" } });
    expect(
      lines.some((line) => line.includes("claimed_client=mcp") && line.endsWith('refused code="rate_limited"')),
    ).toBe(true);
    broker.stop();
  });

  test("a create the relay never answered is relayed as null and audited as unanswered", async () => {
    const { broker, fakes, lines } = rig();
    await broker.handle(enqueue({}, { id: "warm" }));
    const fake = fakes[0];
    if (fake === undefined) throw new Error("expected a relay");
    fake.onCreate = () => null;
    const reply = await broker.handle(enqueue({}, { id: "s2" }));
    expect(reply).toMatchObject({ ok: true, data: null });
    expect(
      lines.some((line) => line.startsWith("audit enqueue origin=local-broker") && line.endsWith("unanswered")),
    ).toBe(true);
    broker.stop();
  });

  test("a create that fails in flight keeps its reason and target and still leaves an outcome line", async () => {
    const { broker, fakes, lines } = rig();
    await broker.handle(enqueue({}, { id: "warm" }));
    const fake = fakes[0];
    if (fake === undefined) throw new Error("expected a relay");
    fake.onCreate = () => new RequestFailure("timeout", "store-put timed out", "relay");
    const reply = failed(await broker.handle(enqueue({}, { id: "s2" })));
    expect(reply).toMatchObject({ code: "request_failed", reason: "timeout", target: "relay" });
    expect(
      lines.some((line) => line.startsWith("audit enqueue origin=local-broker") && line.endsWith("unanswered")),
    ).toBe(true);
    broker.stop();
  });

  test("a create that never left the daemon leaves no outcome line, since nothing can have been stored", async () => {
    const { broker, fakes, lines } = rig();
    await broker.handle(enqueue({}, { id: "warm" }));
    const fake = fakes[0];
    if (fake === undefined) throw new Error("expected a relay");
    const before = lines.length;
    fake.onCreate = () => new RequestFailure("disconnected", "the relay hung up");
    const reply = failed(await broker.handle(enqueue({}, { id: "s2" })));
    expect(reply).toMatchObject({ code: "request_failed", reason: "disconnected" });
    expect(lines.slice(before).filter((line) => line.startsWith("audit enqueue "))).toEqual([]);
    // The failure itself is still on record, as for any brokered request.
    expect(lines.slice(before).some((line) => line.includes("failed code=request_failed reason=disconnected"))).toBe(
      true,
    );
    broker.stop();
  });

  test("queue, cancel and run-now ask the leader as an app, and refuse before sending when none is ready", async () => {
    const queue = { at: 1, tasks: [] };
    const { broker, fakes, lines } = rig((op) => (op === "queue" ? queue : { task: { id: TASK_ID } }), {
      scheduler: LEADING,
      capabilities: [CAPABILITIES.successor],
    });
    expect(await broker.handle(frame({ schedulerOp: "queue" }))).toMatchObject({ ok: true, data: queue });
    await broker.handle(frame({ id: "q2", schedulerOp: "queue", tasks: [TASK_ID] }));
    await broker.handle(frame({ id: "c1", schedulerOp: "cancel", taskId: TASK_ID }));
    await broker.handle(frame({ id: "r1", schedulerOp: "run-now", taskId: TASK_ID, extra: "dropped" }));
    await broker.handle(frame({ id: "p1", schedulerOp: "pass", taskId: TASK_ID, extra: "dropped" }));
    // Rebuilt from the id alone: nothing else the peer sent reaches the leader.
    expect(fakes[0]?.requests.map((sent) => [sent.op, sent.payload])).toEqual([
      ["queue", {}],
      ["queue", { tasks: [TASK_ID] }],
      ["cancel", { taskId: TASK_ID }],
      ["run-now", { taskId: TASK_ID }],
      ["pass", { taskId: TASK_ID }],
    ]);
    expect(lines).toContain(`audit broker origin=local-broker action=scheduler op="cancel" task="${TASK_ID}" id="c1"`);
    expect(lines).toContain('audit broker origin=local-broker ok id="c1"');
    expect(lines).toContain(`audit broker origin=local-broker action=scheduler op="run-now" task="${TASK_ID}" id="r1"`);
    expect(lines).toContain(`audit broker origin=local-broker action=scheduler op="pass" task="${TASK_ID}" id="p1"`);
    broker.stop();

    const none = rig();
    for (const raw of [
      frame({ schedulerOp: "queue" }),
      frame({ schedulerOp: "cancel", taskId: TASK_ID }),
      frame({ schedulerOp: "run-now", taskId: TASK_ID }),
      frame({ schedulerOp: "pass", taskId: TASK_ID }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential: each is its own broker reply
      expect(failed(await none.broker.handle(raw))).toMatchObject({ code: "request_failed", reason: "no_leader" });
    }
    expect(none.fakes[0]?.requests).toEqual([]);
    none.broker.stop();
  });

  test("a pass to a verified leader that does not advertise it is refused with the reason, nothing sent", async () => {
    const { broker, fakes } = rig(undefined, { scheduler: LEADING });
    const reply = failed(await broker.handle(frame({ schedulerOp: "pass", taskId: TASK_ID })));
    expect(reply).toMatchObject({ code: "invalid_request" });
    expect(reply.message).toContain("cannot pass a task to a successor");
    expect(fakes[0]?.requests).toEqual([]);
    broker.stop();
  });

  describe("an amend", () => {
    const amend = (draft: Record<string, unknown>, extra: Record<string, unknown> = {}): Record<string, unknown> =>
      frame({ id: "a1", schedulerOp: "amend", amend: { taskId: TASK_ID, ...draft }, ...extra });
    const stored = (prompt: string): Task => ({
      id: TASK_ID,
      spec: { repo: "github.com/m/seance", mode: "worktree", prompt },
      state: "queued",
      createdAt: 1,
    });

    test("is sent with the basis the broker's daemon read for its keyless peer, audited by task and never by text", async () => {
      const { broker, fakes, lines } = rig(() => ({ task: { id: TASK_ID } }), {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.amend],
      });
      await broker.handle(frame({ id: "warm", schedulerOp: "queue" }));
      const fake = fakes[0];
      if (fake === undefined) throw new Error("expected a relay");
      fake.stored.set(TASK_ID, stored("secret plans"));
      const reply = await broker.handle(amend({ prompt: { mode: "append", text: "more secret" } }));
      expect(reply).toMatchObject({ ok: true, data: { task: { id: TASK_ID } } });
      const sent = fake.requests.find((r) => r.op === "amend");
      // Rebuilt from the parsed draft, with the basis the broker's daemon read.
      expect(sent?.payload).toEqual({
        taskId: TASK_ID,
        prompt: { mode: "append", text: "more secret" },
        basis: await promptBasis("secret plans"),
      });
      expect(lines).toContain(`audit broker origin=local-broker action=scheduler op="amend" task="${TASK_ID}" id="a1"`);
      expect(lines).toContain('audit broker origin=local-broker ok id="a1"');
      expect(lines.some((line) => line.includes("secret"))).toBe(false);
      broker.stop();
    });

    test("a draft naming its own basis, or no prompt, is sent as it is, with no read", async () => {
      const { broker, fakes } = rig(() => ({ task: { id: TASK_ID } }), {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.amend],
      });
      const basis = await promptBasis("whatever the peer read");
      await broker.handle(amend({ prompt: { mode: "replace", text: "new" }, basis }));
      await broker.handle(amend({ title: null, model: "opus" }, { id: "a2" }));
      expect(fakes[0]?.requests.map((r) => r.payload)).toEqual([
        { taskId: TASK_ID, prompt: { mode: "replace", text: "new" }, basis },
        { taskId: TASK_ID, title: null, model: "opus" },
      ]);
      broker.stop();
    });

    test("a task the store does not hold is answered as a read failure, nothing sent to the leader", async () => {
      const { broker, fakes } = rig(undefined, { scheduler: LEADING, capabilities: [CAPABILITIES.amend] });
      const reply = await broker.handle(amend({ prompt: { mode: "append", text: "x" } }));
      expect(reply).toMatchObject({ ok: true, data: { ok: false, code: "task_not_found" } });
      expect(fakes[0]?.requests).toEqual([]);
      broker.stop();
    });

    test("to a verified leader that does not advertise it is refused with the reason, nothing read or sent", async () => {
      const { broker, fakes } = rig(undefined, { scheduler: LEADING });
      const reply = failed(await broker.handle(amend({ title: "t" })));
      expect(reply).toMatchObject({ code: "invalid_request" });
      expect(reply.message).toContain("cannot amend a queued task");
      expect(fakes[0]?.requests).toEqual([]);
      broker.stop();
    });

    test("a deps change is applied to the list the broker's daemon read, sent at that list's basis, audited without an id", async () => {
      const { broker, fakes, lines } = rig(() => ({ task: { id: TASK_ID } }), {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.amend, CAPABILITIES.amendDeps],
      });
      await broker.handle(frame({ id: "warm", schedulerOp: "queue" }));
      const fake = fakes[0];
      if (fake === undefined) throw new Error("expected a relay");
      const held = [{ task: "secret-pred", after: "done" }] as const;
      fake.stored.set(TASK_ID, { ...stored("x"), spec: { ...stored("x").spec, deps: held } });
      const reply = await broker.handle(amend({ deps: { add: [{ task: "secret-next", after: "merged" }] } }));
      expect(reply).toMatchObject({ ok: true, data: { task: { id: TASK_ID } } });
      expect(fake.requests.find((r) => r.op === "amend")?.payload).toEqual({
        taskId: TASK_ID,
        deps: { list: [...held, { task: "secret-next", after: "merged" }], basis: await depsBasis(held) },
      });
      expect(lines.some((line) => line.includes("secret"))).toBe(false);
      broker.stop();
    });

    test("a deps change to a leader that takes amend but not amendDeps is refused naming the flag, nothing read or sent", async () => {
      const { broker, fakes } = rig(() => ({ task: { id: TASK_ID } }), {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.amend],
      });
      const reply = failed(await broker.handle(amend({ deps: { drop: ["t-0"] } })));
      expect(reply).toMatchObject({ code: "invalid_request", message: AMEND_DEPS_UNSUPPORTED });
      expect(reply.message).toContain("amendDeps");
      expect(fakes[0]?.requests).toEqual([]);
      // The same leader still takes an amend without one.
      expect(await broker.handle(amend({ title: "t" }, { id: "a2" }))).toMatchObject({ ok: true });
      broker.stop();
    });

    test("a Codex family to a leader that takes amend but not codexFamilies is refused, nothing read or sent", async () => {
      const { broker, fakes } = rig(() => ({ task: { id: TASK_ID } }), {
        scheduler: LEADING,
        capabilities: [CAPABILITIES.amend],
      });
      const reply = failed(await broker.handle(amend({ model: "astra" })));
      expect(reply).toMatchObject({ code: "invalid_request", message: CODEX_FAMILIES_UNSUPPORTED });
      expect(fakes[0]?.requests).toEqual([]);
      // A literal model id still passes.
      expect(await broker.handle(amend({ model: "gpt-6.2-sol" }, { id: "a2" }))).toMatchObject({ ok: true });
      broker.stop();
    });

    test("with no leader is refused as no_leader, nothing sent", async () => {
      const { broker, fakes } = rig();
      expect(failed(await broker.handle(amend({ title: "t" })))).toMatchObject({
        code: "request_failed",
        reason: "no_leader",
      });
      expect(fakes[0]?.requests).toEqual([]);
      broker.stop();
    });
  });

  test("an unverified leader is refused as leader_unverified, nothing sent", async () => {
    const { broker, fakes } = rig(undefined, { scheduler: { kind: "unverified", deviceId: SELF, term: 4 } });
    const reply = failed(await broker.handle(frame({ schedulerOp: "queue" })));
    expect(reply).toMatchObject({ code: "request_failed", reason: "leader_unverified" });
    expect(fakes[0]?.requests).toEqual([]);
    broker.stop();
  });

  test("accounts are listed once across calls: one socket, one list budget", async () => {
    const records: AccountRecord[] = [{ accountId: "org-a:me", alias: "personal", version: 1 }];
    const { broker, fakes } = rig(undefined, { accounts: records });
    const first = await broker.handle(frame({ schedulerOp: "accounts" }));
    const second = await broker.handle(frame({ id: "s2", schedulerOp: "accounts" }));
    expect(first).toMatchObject({ ok: true, data: records });
    expect(second).toMatchObject({ ok: true, data: records });
    expect(fakes[0]?.accountLists).toBe(1);
    broker.stop();
  });

  test("an account listing the client cannot make reads as null, never a crash, and the next asks again", async () => {
    const { broker, fakes } = rig();
    await broker.handle(frame({ schedulerOp: "queue" }));
    const fake = fakes[0];
    if (fake === undefined) throw new Error("expected a relay");
    fake.accounts = new RequestFailure("unsupported", "no account key", "relay");
    const reply = await broker.handle(frame({ id: "a", schedulerOp: "accounts" }));
    expect(reply).toMatchObject({ ok: true, data: null });
    // Only a pin asks the broker, so the label hold never keeps it from the real answer.
    const records: AccountRecord[] = [{ accountId: "org-a:me", alias: "personal", version: 1 }];
    fake.accounts = records;
    expect(await broker.handle(frame({ id: "b", schedulerOp: "accounts" }))).toMatchObject({ ok: true, data: records });
    broker.stop();
  });

  test("fleet answers the registry and the scheduler's availability in one reply", async () => {
    const { broker, lines } = rig(undefined, { scheduler: LEADING });
    const reply = await broker.handle({ v: 1, kind: "broker", id: "f1", action: "fleet" });
    if (!reply.ok) throw new Error("expected the fleet");
    const data = reply.data;
    if (typeof data !== "object" || data === null || !("machines" in data) || !("scheduler" in data)) {
      throw new Error("expected machines and a scheduler");
    }
    expect(parseMachines(data.machines)?.map((entry) => entry.deviceId)).toEqual([SELF, "device-2"]);
    expect(parseSchedulerAvailability(data.scheduler)).toEqual(LEADING);
    expect(lines).toContain('audit broker origin=local-broker action=fleet id="f1"');
    broker.stop();
  });

  test("a refused scheduler op is logged by its scheduler op, not as op=undefined", async () => {
    const { broker } = rig();
    const reply = failed(await broker.handle(frame({ schedulerOp: "pause" })));
    expect(reply.code).toBe("op_not_allowed");
    expect(reply.message).toContain('"pause"');
    broker.stop();
  });

  test("fleet and machines are answered while the scheduler's slots are full", async () => {
    const gate = Promise.withResolvers<null>();
    const { broker, fakes } = rig(() => gate.promise.then(() => ({ at: 1, tasks: [] })), {
      maxInFlight: 1,
      scheduler: LEADING,
    });
    // A slow scheduler call holds the whole scheduler share (a cancel waits up to 25 s).
    const slow = broker.handle(frame({ schedulerOp: "queue" }));
    await pollUntil(() => (fakes[0]?.requests.length ?? 0) > 0, "the queue request to reach the relay");
    expect(failed(await broker.handle(frame({ id: "s2", schedulerOp: "queue" }))).code).toBe("busy");
    const fleet = await broker.handle({ v: 1, kind: "broker", id: "f1", action: "fleet" });
    expect(fleet).toMatchObject({ ok: true, re: "f1" });
    const machines = await broker.handle({ v: 1, kind: "broker", id: "m1", action: "machines" });
    expect(machines).toMatchObject({ ok: true, re: "m1" });
    gate.resolve(null);
    expect((await slow).ok).toBe(true);
    broker.stop();
  });

  test("concurrent reads parked on a cold dial are all answered, not refused as busy", async () => {
    const dial = Promise.withResolvers<void>();
    const { broker, fakes } = rig(undefined, { dial: dial.promise, maxInFlight: 1 });
    const reads = ["a", "b", "c", "d", "e", "f"].map((id, i) =>
      broker.handle({ v: 1, kind: "broker", id, action: i % 2 === 0 ? "machines" : "fleet" }),
    );
    // Nothing has dialed yet: every read is parked on the one connect.
    expect(fakes).toHaveLength(0);
    dial.resolve();
    const replies = await Promise.all(reads);
    expect(replies.map((reply) => reply.ok)).toEqual([true, true, true, true, true, true]);
    expect(fakes).toHaveLength(1);
    broker.stop();
  });

  test("scheduler ops count toward the in-flight bound", async () => {
    const gate = Promise.withResolvers<null>();
    const { broker, fakes } = rig(() => gate.promise.then(() => ({ at: 1, tasks: [] })), {
      maxInFlight: 1,
      scheduler: LEADING,
    });
    const first = broker.handle(frame({ schedulerOp: "queue" }));
    await pollUntil(() => (fakes[0]?.requests.length ?? 0) > 0, "the queue request to reach the relay");
    expect(failed(await broker.handle(frame({ id: "s2", schedulerOp: "queue" }))).code).toBe("busy");
    gate.resolve(null);
    expect((await first).ok).toBe(true);
    broker.stop();
  });
});

describe("the broker", () => {
  test("dials nothing until asked, then serves the registry and reuses one connection", async () => {
    const { broker, fakes, lines } = rig();
    expect(fakes).toHaveLength(0);
    const [a, b] = await Promise.all([
      broker.handle({ v: 1, kind: "broker", id: "m1", action: "machines" }),
      broker.handle({ v: 1, kind: "broker", id: "m2", action: "machines" }),
    ]);
    await broker.handle(request());
    expect(fakes).toHaveLength(1);
    if (!a.ok || !b.ok) throw new Error("expected the registry");
    expect(a.re).toBe("m1");
    expect(b.re).toBe("m2");
    expect(parseMachines(a.data)?.map((entry) => entry.deviceId)).toEqual([SELF, "device-2"]);
    expect(lines).toContain('audit broker origin=local-broker action=machines id="m1"');
    broker.stop();
    expect(fakes[0]?.stopped).toBe(true);
  });

  test("a validation refusal never dials the relay", async () => {
    const { broker, fakes } = rig();
    for (const raw of [
      request({ remoteOp: "rescan" }),
      request({ deviceId: "machines" }),
      request({ deviceId: SELF }),
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- sequential on purpose: each must refuse alone
      expect((await broker.handle(raw)).ok).toBe(false);
    }
    expect(fakes).toHaveLength(0);
    broker.stop();
  });

  test("forwards an allowlisted op to the exact deviceId and audits metadata, never the prompt", async () => {
    const { broker, fakes, lines } = rig(() => ({ ok: true, window: "w", path: "/p", sessions: [] }));
    const reply = await broker.handle(
      request({ remoteOp: "spawn", payload: { repo: "seance", mode: "here", prompt: "secret plans", client: "mcp" } }),
    );
    expect(reply).toMatchObject({ ok: true, re: "r1", data: { ok: true, window: "w" } });
    expect(fakes[0]?.requests).toEqual([
      {
        deviceId: "device-2",
        op: "spawn",
        payload: { repo: "seance", mode: "here", prompt: "secret plans", client: "mcp" },
      },
    ]);
    const log = lines.join("\n");
    expect(log).toContain(
      'audit broker origin=local-broker action=request op="spawn" target="device-2" client="mcp" id="r1"',
    );
    expect(log).toContain('audit broker origin=local-broker ok id="r1"');
    expect(log).not.toContain("secret plans");
    broker.stop();
  });

  test("a peer's client name never reaches the target: the broker stamps mcp itself", async () => {
    const { broker, fakes, lines } = rig(() => ({ ok: true, window: "w", path: "/p", sessions: [] }));
    await broker.handle(
      request({ id: "a", remoteOp: "spawn", payload: { repo: "seance", mode: "here", client: "pwa" } }),
    );
    await broker.handle(request({ id: "b", remoteOp: "despawn", payload: { id: "%1", client: "pwa" } }));
    await broker.handle(request({ id: "c", remoteOp: "spawn", payload: { repo: "seance", mode: "here" } }));
    expect(fakes[0]?.requests.map((sent) => sent.payload)).toEqual([
      { repo: "seance", mode: "here", client: "mcp" },
      { id: "%1", client: "mcp" },
      { repo: "seance", mode: "here", client: "mcp" },
    ]);
    expect(lines.join("\n")).not.toContain('client="pwa"');
    broker.stop();
  });

  test("an id the registry does not hold is refused without a send", async () => {
    const { broker, fakes } = rig();
    const reply = failed(await broker.handle(request({ deviceId: "device-forged" })));
    expect(reply.code).toBe("unknown_target");
    expect(fakes[0]?.requests).toHaveLength(0);
    broker.stop();
  });

  test("a relay failure keeps its reason, so a timeout still reads as possibly landed", async () => {
    const { broker, lines } = rig(() => new RequestFailure("timeout", "spawn timed out after 90000ms"));
    const reply = failed(
      await broker.handle(request({ remoteOp: "spawn", payload: { repo: "seance", mode: "here" } })),
    );
    expect(reply).toMatchObject({
      code: "request_failed",
      reason: "timeout",
      message: "spawn timed out after 90000ms",
    });
    expect(lines.join("\n")).toContain("failed code=request_failed reason=timeout");
    broker.stop();
  });

  test("a relay that rejects the token is reported as unavailable, with the reason", async () => {
    const { broker } = rig(undefined, { status: "rejected" });
    const reply = failed(await broker.handle({ v: 1, kind: "broker", id: "m", action: "machines" }));
    expect(reply.code).toBe("relay_unavailable");
    expect(reply.message).toContain("bearer token");
    broker.stop();
  });

  test("a crash in the request path still answers, as internal_error", async () => {
    const { broker } = rig(() => new TypeError("boom"));
    const reply = failed(await broker.handle(request()));
    expect(reply.code).toBe("internal_error");
    expect(reply.message).toContain("boom");
    broker.stop();
  });

  test("past the in-flight bound a request is refused as busy, not queued", async () => {
    const gate = Promise.withResolvers<null>();
    const { broker, fakes } = rig(() => gate.promise.then(() => ({ sessions: [], at: 1 })), { maxInFlight: 1 });
    const first = broker.handle(request({ id: "slow" }));
    await pollUntil(() => (fakes[0]?.requests.length ?? 0) > 0, "the first request to reach the relay");
    const second = failed(await broker.handle(request({ id: "second" })));
    expect(second.code).toBe("busy");
    expect(fakes[0]?.requests).toHaveLength(1);
    gate.resolve(null);
    expect((await first).ok).toBe(true);
    broker.stop();
  });

  test("stop fails an in-flight request as stopped_in_flight and refuses new ones as shutting_down", async () => {
    const { broker, fakes } = rig(() => new Promise(() => {}));
    const pending = broker.handle(request({ remoteOp: "despawn", payload: { id: "%1" } }));
    await pollUntil(() => (fakes[0]?.requests.length ?? 0) > 0, "the request to reach the relay");
    broker.stop();
    expect(fakes[0]?.stopped).toBe(true);
    expect(failed(await pending).code).toBe("stopped_in_flight");
    const after = failed(await broker.handle(request({ id: "late" })));
    expect(after.code).toBe("shutting_down");
  });

  test("the app-role socket hangs up when idle and the next request redials", async () => {
    const { broker, fakes } = rig(undefined, { idleMs: 20 });
    await broker.handle(request());
    await pollUntil(() => fakes[0]?.stopped === true, "the idle timer to close the broker's socket");
    await broker.handle(request());
    expect(fakes).toHaveLength(2);
    broker.stop();
  });
});

describe("the broker protocol", () => {
  test("a brokered deadline covers the daemon's connect and settle, then the op's own timeout", () => {
    expect(brokerDeadlineMs("spawn")).toBeGreaterThan(CONNECT_TIMEOUT_MS + OP_TIMEOUT_MS.spawn);
    expect(brokerDeadlineMs("despawn")).toBeGreaterThan(CONNECT_TIMEOUT_MS + OP_TIMEOUT_MS.despawn);
    expect(brokerDeadlineMs("sessions")).toBeGreaterThan(CONNECT_TIMEOUT_MS + OP_TIMEOUT_MS.sessions);
    expect(brokerDeadlineMs(null)).toBeGreaterThan(CONNECT_TIMEOUT_MS);
  });

  test("a reply with a code this build does not know is unreadable, not guessed at", () => {
    expect(
      parseBrokerReply({ v: 1, kind: "broker-reply", re: "x", ok: false, code: "new_code", message: "m" }),
    ).toBeNull();
    expect(parseBrokerReply({ v: 1, kind: "broker-reply", re: "x", ok: true, data: [] })).toMatchObject({ ok: true });
  });

  test("a scheduler deadline covers the daemon's connect and settle, then the op's own budget", () => {
    expect(brokerSchedulerDeadlineMs("enqueue")).toBeGreaterThan(CONNECT_TIMEOUT_MS + STORE_TIMEOUT_MS);
    expect(brokerSchedulerDeadlineMs("accounts")).toBeGreaterThan(CONNECT_TIMEOUT_MS + STORE_LIST_TIMEOUT_MS);
    expect(brokerSchedulerDeadlineMs("queue")).toBeGreaterThan(CONNECT_TIMEOUT_MS + OP_TIMEOUT_MS.queue);
    expect(brokerSchedulerDeadlineMs("cancel")).toBeGreaterThan(CONNECT_TIMEOUT_MS + OP_TIMEOUT_MS.cancel);
  });

  test("a scheduler availability this build cannot read is no leader at all", () => {
    expect(parseSchedulerAvailability({ kind: "ready", deviceId: "d", term: 2 })).toEqual({
      kind: "ready",
      deviceId: "d",
      term: 2,
    });
    for (const garbage of [
      null,
      "ready",
      {},
      { kind: "elected", deviceId: "d", term: 1 },
      { kind: "ready", deviceId: "", term: 1 },
      { kind: "ready", deviceId: "d", term: -1 },
      { kind: "ready", deviceId: "d", term: 1.5 },
      { kind: "unverified", deviceId: "d" },
    ]) {
      expect(parseSchedulerAvailability(garbage)).toEqual({ kind: "none" });
    }
  });

  test("an enqueue answer is stored, refused, lost — or not an answer at all", () => {
    expect(parseTaskCreated({ ok: true, landedEarlier: true })).toEqual({ ok: true, landedEarlier: true });
    expect(parseTaskCreated({ ok: false, code: "too_large" })).toEqual({ ok: false, code: "too_large" });
    expect(parseTaskCreated(null)).toBeNull();
    for (const garbage of [undefined, "ok", {}, { ok: true }, { ok: false }, { ok: false, code: 3 }]) {
      expect(parseTaskCreated(garbage)).toBeUndefined();
    }
  });

  test("a machine's exclaves, capabilities and status ride the list; a malformed status drops only itself", () => {
    const exclaves = [
      { id: "default", accountId: "org-a:me", email: "me@x.no", extraUsageEnabled: null, authOk: true, skills: [] },
    ];
    const status = { at: 5, scan: 1_000 };
    const full = { ...REMOTE, exclaves, capabilities: ["taskId"], status };
    expect(parseMachines([full])).toEqual([full]);
    expect(parseMachines([{ ...full, status: { at: "now" } }])).toEqual([
      { ...REMOTE, exclaves, capabilities: ["taskId"] },
    ]);
    // A malformed exclave list costs the exclaves, never the machine.
    expect(parseMachines([{ ...REMOTE, exclaves: "default" }])).toEqual([REMOTE]);
  });

  test("a machine list with a mistyped entry is refused whole", () => {
    expect(parseMachines([{ ...REMOTE, connected: "yes" }])).toBeNull();
    expect(parseMachines([REMOTE])).toEqual([REMOTE]);
  });

  test("a machine's build and update report ride the list; a malformed one is dropped, not the machine", () => {
    const source = { sha: "b".repeat(40), commitTs: 1_700_000_000_000, branch: "main" };
    const lastUpdate = { at: 1_700_000_100_000, outcome: "fetch_failed" as const };
    expect(parseMachines([{ ...REMOTE, source, lastUpdate }])).toEqual([{ ...REMOTE, source, lastUpdate }]);
    expect(parseMachines([{ ...REMOTE, source: { sha: 1 }, lastUpdate: "ok" }])).toEqual([REMOTE]);
  });
});

describe("key handling", () => {
  test("nothing on the broker path can resolve a PSK of its own", async () => {
    // The broker must run on the key `startDaemon` imported — on a
    // credential-delivered machine nothing else can read it, and a second lookup is
    // a second TPM touch. Structural, like raycast's layering test: the modules
    // the broker is made of never reach for the stores.
    for (const file of ["broker.ts", "broker-protocol.ts", "broker-client.ts", "app-relay.ts", "account-cache.ts"]) {
      // oxlint-disable-next-line no-await-in-loop -- five small reads
      const source = await Bun.file(new URL(file, import.meta.url)).text();
      expect(source).not.toMatch(/\bloadPsk\b|psk-store|tpmcreds|keychain|dpapi|credential\.ts/u);
    }
  });
});
