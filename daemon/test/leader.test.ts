import { afterAll, beforeAll, describe, expect, jest, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  APP_ID,
  CAPABILITIES,
  ENVELOPE_MAX_CT_LENGTH,
  appRelayUrl,
  importPsk,
  isRecord,
  MAX_PAUSE_HOLDS,
  MAX_TASKS,
  ROUTING_ID_MAX_LENGTH,
  open,
  openAtRest,
  openTaskRecord,
  parsePassReply,
  parseQueueChanged,
  parseQueueReply,
  parseWatchSet,
  QUEUE_MAX_TASKS,
  QUEUE_PROMPT_PREVIEW,
  QUOTA_KEY,
  RelayClient,
  REPLAY_WINDOW_MS,
  PUSH_MAX_SUBSCRIPTIONS,
  RequestFailure,
  SCHEDULER_ID,
  seal,
  sealFleetQuotaRecord,
  SUCCESSOR_DEP_SENTINEL,
  taskKey,
  toBase64,
  type Candidate,
  type Decision,
  type Envelope,
  type MachineInfo,
  type ParsedWatchSet,
  type MachineStatus,
  type OpName,
  type PauseHold,
  type Plain,
  type QueueResponse,
  type IdleTaskRef,
  type UnreadableTaskRef,
  type PushSubscriptionEntry,
  type WebPushSubscription,
  type RegistryView,
  parsePushAlert,
  depsBasis,
  promptBasis,
  codexRefusalText,
  type SessionsResponse,
} from "@seance/shared";
import { IDLE_MS } from "../src/app-relay.ts";
import { createBackend } from "../src/backend-default.ts";
import type { Config } from "../src/config.ts";
import type { LocalOps } from "../src/handlers.ts";
import { boundedQueue } from "../src/leader-requests.ts";
import {
  alertToPush,
  createLeader,
  DEFAULT_CONFIG,
  MemoryQueueStore,
  sessionPassInput,
  type Leader,
  type QueueStore,
  type SchedulerConfig,
  type Task,
} from "../src/leader.ts";
import type { PrPollerOpts } from "../src/pr-status.ts";
import type { Fetch } from "../src/seams.ts";
import type { SettingsRead, SettingsStore, SettingsWrite } from "../src/settings-store.ts";
import { generateVapidKeys } from "../src/web-push.ts";
import { startDaemon } from "../src/run.ts";
import {
  captureLog,
  makeClaudeStub,
  makeGhStub,
  makeGitFixture,
  pollUntil,
  usePrivateTmux,
  type GhStub,
  type PrivateTmux,
} from "./fixtures.ts";
import { AsyncQueue, nextRequest, queuedRequests, startTestRelay, type TestRelay } from "./harness.ts";
import { startPushEndpoint } from "./push-endpoint.ts";

const PSK = toBase64(new Uint8Array(32).fill(5));
const TOKEN = "leader-bearer";
const EXITED_DESPAWN = { ok: true, window: "w9", outcome: "exited", sessions: [] };
let base: string;
let key: CryptoKey;
let privateTmux: PrivateTmux | undefined;
let ghStub: GhStub;

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "seance-leader-"));
  process.env["SEANCE_STATE_DIR"] = join(base, "state");
  privateTmux = usePrivateTmux(base, "leader");
  process.env["CLAUDE_CONFIG_DIR"] = join(base, "claude-config");
  process.env["SEANCE_CLAUDE_BIN"] = (await makeClaudeStub(base)).ok;
  ghStub = await makeGhStub(base);
  key = await importPsk(PSK);
});

afterAll(async () => {
  await privateTmux?.dispose();
  delete process.env["SEANCE_STATE_DIR"];
  delete process.env["SEANCE_CLAUDE_BIN"];
  delete process.env["CLAUDE_CONFIG_DIR"];
  await rm(base, { recursive: true, force: true });
});

function task(id: string, fields: Partial<Task>): Task {
  return {
    id,
    spec: { repo: "github.com/acme/app", mode: "worktree" },
    state: "ready",
    createdAt: Date.now(),
    ...fields,
  };
}

const target = { exclave: "default", clone: "app" } as const;

/** The leader-level tests make no call on this machine; one that did would be a routing bug. */
const noLocalOps: LocalOps = {
  sessions: () => Promise.reject(new Error("unexpected local sessions")),
  spawn: () => Promise.reject(new Error("unexpected local spawn")),
  despawn: () => Promise.reject(new Error("unexpected local despawn")),
  pushBranch: () => Promise.reject(new Error("unexpected local push-branch")),
  passClose: () => Promise.reject(new Error("unexpected local pass-close")),
  deliverMessage: () => Promise.reject(new Error("unexpected local deliver-message")),
  messageReceipt: () => Promise.reject(new Error("unexpected local message-receipt")),
  watchEvent: () => Promise.reject(new Error("unexpected local watch-event")),
};

/**
 * A leader over the real shared client and the harness, holding each term's
 * leg so a test can ask it directly. Its heartbeat is pushed past the window
 * the fake clock runs through: a ping whose pong cannot arrive inside one
 * synchronous advance would redial for a reason that is not the subject here.
 */
function leaderOver(
  relay: TestRelay,
  store: QueueStore = new MemoryQueueStore(),
  tickIntervalMs?: number,
  prStatus?: PrPollerOpts,
  settings?: SettingsStore,
  httpFetch?: Fetch,
  storeTimeoutMs?: number,
  config?: SchedulerConfig,
  now?: () => number,
  local: LocalOps = noLocalOps,
) {
  const legs: RelayClient[] = [];
  const replies = new AsyncQueue<{ readonly to: string; readonly response: Plain }>("replies");
  let resigned = 0;
  const leader: Leader = createLeader({
    selfDeviceId: "self",
    pushSubject: "https://relay.test",
    local,
    store,
    reply: (to, response) => {
      replies.push({ to, response });
      return Promise.resolve(true);
    },
    resign: () => {
      resigned += 1;
    },
    ...(tickIntervalMs === undefined ? {} : { tickIntervalMs }),
    ...(prStatus === undefined ? {} : { prStatus }),
    ...(settings === undefined ? {} : { settings }),
    ...(httpFetch === undefined ? {} : { httpFetch }),
    ...(config === undefined ? {} : { config }),
    ...(now === undefined ? {} : { now }),
    createRelay: (term, onEvent) => {
      const leg = new RelayClient({
        url: appRelayUrl(relay.url),
        token: TOKEN,
        key,
        scheduler: { term, onEvent },
        pingIntervalMs: 4 * IDLE_MS,
        ...(storeTimeoutMs === undefined ? {} : { storeTimeoutMs }),
        log: () => {},
        createSocket: (url) => new WebSocket(url, { perMessageDeflate: false }),
      });
      legs.push(leg);
      return leg;
    },
  });
  return { leader, legs, replies, resigned: () => resigned };
}

/** Read as the app reads one, so a reply only the leader's own types accept fails here. */
function queueReply(payload: unknown): QueueResponse {
  const reply = parseQueueReply(payload);
  if (reply === null || "ok" in reply) throw new Error(`not a queue reply: ${JSON.stringify(payload)}`);
  return reply;
}

/** An app's create plus the relay's `store-changed`: the record lands at version 0, then the leader is told. */
async function enqueueQueued(store: QueueStore, leader: Leader, id: string, fields: Partial<Task> = {}): Promise<void> {
  await store.put(id, 0, task(id, { state: "queued", ...fields }));
  leader.onStoreChanged(taskKey(id), 1);
}

/**
 * A registry entry the scheduler can route to: connected, signed in, a clone of
 * `github.com/acme/app`, a fresh status with headroom — each blob sealed by
 * the machine it describes, as the leg's client requires.
 */
async function routableEntry(
  deviceId: string,
  observed = true,
  reading: Partial<MachineStatus> = {},
  capabilities: readonly string[] = [],
): Promise<RegistryView> {
  const info: MachineInfo = {
    name: deviceId,
    platform: "linux",
    repos: [
      {
        name: "app",
        path: `/r/${deviceId}/app`,
        defaultBranch: "main",
        exclave: "default",
        origin: "github.com/acme/app",
      },
    ],
    scannedAt: 1,
    exclaves: [{ id: "default", accountId: `org:${deviceId}`, extraUsageEnabled: false, authOk: true, skills: [] }],
    capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId, ...capabilities],
  };
  const nowS = Math.floor(Date.now() / 1000);
  const status: MachineStatus = {
    at: nowS,
    scan: 1,
    cpu: 10,
    mem: 10,
    free: 50_000,
    ...(observed ? { quota: [{ x: 0, h: 10, d: 10, s: "session", at: nowS - 60 }] } : {}),
    ...reading,
  };
  const sealed = (op: OpName, payload: unknown): Promise<Envelope> =>
    seal(key, { to: APP_ID, from: deviceId }, { id: crypto.randomUUID(), ts: Date.now(), op, payload });
  return {
    deviceId,
    info: await sealed("machine-info", info),
    lastSeen: Date.now(),
    connected: true,
    status: await sealed("status", status),
  };
}

/** An app's request to the scheduler, sealed as the PWA's client seals one. */
function appRequest(op: OpName, payload: unknown = {}, from = APP_ID): Promise<Envelope> {
  return seal(key, { to: SCHEDULER_ID, from }, { id: crypto.randomUUID(), ts: Date.now(), op, payload });
}

/**
 * A routing record over `machines` × `exclaves`, shaped as the router writes one:
 * a 43-character deviceId per machine, raw score components at full float
 * precision, a quota basis on every candidate, and every third one rejected.
 */
function fleetDecision(machines: number, exclaves: number, seed: number): Decision {
  const candidates: Candidate[] = [];
  for (let m = 0; m < machines; m += 1) {
    const deviceId = `${"d".repeat(40)}-${m}${seed % 10}`;
    for (let x = 0; x < exclaves; x += 1) {
      const quota = { observedAt: 1_760_000_000 + seed, observer: deviceId, source: "session" } as const;
      const common = { deviceId, machine: `machine-${m}`, exclave: `exclave-${x}`, clone: "app", quota };
      const f = (k: number): number => (seed + m * 7 + x * 13 + k) / 97;
      candidates.push(
        (m + x) % 3 === 2
          ? { ...common, rejected: [{ code: "quota_over_line", window: "five_hour", projectedPct: f(1) * 100 }] }
          : {
              ...common,
              rejected: [],
              score: {
                components: {
                  accountPressure: f(1),
                  machinePressure: f(2),
                  dependencyDistance: 0,
                  queuePressure: f(3),
                  keepFree: 1,
                },
                sticky: 0,
                total: f(4),
              },
            },
      );
    }
  }
  const [first] = candidates;
  return {
    at: 1_760_000_000_000 + seed,
    chosen: first === undefined ? null : { deviceId: first.deviceId, exclave: "exclave-0", clone: "app" },
    candidates,
  };
}

/** Sealed as the daemon's transport seals an answer, whose bound is on `ct`. */
async function sealedLength(response: Plain): Promise<number> {
  return (await seal(key, { to: APP_ID, from: "self" }, response)).ct.length;
}

/** The next `queue-changed` the leader sent apps, opened as an app opens one; requests to machines are skipped. */
async function nextNudge(relay: TestRelay, timeoutMs = 3_000): Promise<{ change: unknown; term: number | undefined }> {
  for (;;) {
    // oxlint-disable-next-line no-await-in-loop -- frames arrive one at a time
    const frame = await relay.appFrames.next(timeoutMs);
    if (frame.env.to !== APP_ID) continue;
    // oxlint-disable-next-line no-await-in-loop -- as above
    const plain = await open(key, frame.env);
    expect(frame.env.from).toBe(SCHEDULER_ID);
    expect(plain.op).toBe("queue-changed");
    return { change: plain.payload, term: frame.term };
  }
}

describe("queue-changed", () => {
  test("takeover ends with one whole-queue nudge on the term's leg; a created task is then named, writes within a window coalesce, a pause is whole again", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const { leader, replies } = leaderOver(relay, store);
    try {
      leader.lead(1);
      await leader.settled();
      const takeover = await nextNudge(relay);
      expect(takeover.term).toBe(1);
      expect(takeover.change).toEqual({ at: expect.any(Number) });

      // An app's create: no leader write covers it, so the `store-changed` refresh names it. The admission
      // writes that follow land inside the same 500ms window, so they add no second nudge.
      await enqueueQueued(store, leader, "n1");
      await enqueueQueued(store, leader, "n2");
      const named = await nextNudge(relay);
      expect(parseQueueChanged(named.change)?.tasks?.toSorted()).toEqual(["n1", "n2"]);

      const pause = await appRequest("pause", { until: "resume" });
      leader.deliver(pause);
      await replies.next();
      const held = await nextNudge(relay);
      // The hold changes what every task shows: no ids, so apps re-fetch the whole queue.
      expect(held.change).toEqual({ at: expect.any(Number) });

      // Nothing else was sent: one nudge per window, however many writes.
      await Bun.sleep(700);
      expect(relay.appFrames.size).toBe(0);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("an idle release is stamped on the record, named in a nudge and listed by queue; busy ends it the same way", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const assignment = { deviceId: "b", ...target, pane: "%3" };
    // No grace: the release is the event's own, so the test waits on no clock.
    const { leader, replies } = leaderOver(relay, store, undefined, undefined, undefined, undefined, undefined, {
      ...DEFAULT_CONFIG,
      idleReleaseAfterMs: 0,
    });
    const event = async (state: string): Promise<void> => {
      const payload = { session: "%3", taskId: "t-b", exclave: "default", state, at: Date.now() };
      leader.deliver(
        await seal(
          key,
          { to: SCHEDULER_ID, from: "b" },
          { id: crypto.randomUUID(), ts: Date.now(), op: "session-event", payload },
        ),
      );
    };
    const listed = async (): Promise<QueueResponse["idle"]> => {
      leader.deliver(await appRequest("queue"));
      return queueReply((await replies.next()).response.payload).idle;
    };
    try {
      leader.lead(1);
      await leader.settled();
      await nextNudge(relay);
      // Held after takeover, so takeover does not wait out `b`'s sessions check.
      await enqueueQueued(store, leader, "t-b", { state: "running", assignment });
      expect(parseQueueChanged((await nextNudge(relay)).change)?.tasks).toEqual(["t-b"]);

      const before = (await store.get("t-b"))?.version;
      await event("idle");
      expect(parseQueueChanged((await nextNudge(relay)).change)?.tasks).toEqual(["t-b"]);
      const listing = await listed();
      expect(listing).toEqual([{ taskId: "t-b", since: expect.any(Number) }]);
      // One write as the release begins, so a new leader holds it released too.
      const stamped = await store.get("t-b");
      expect(stamped?.version).toBe((before ?? 0) + 1);
      expect(stamped?.body?.idleRelease).toEqual({ since: expect.any(Number), deviceId: "b" });
      expect(stamped?.body?.idleRelease?.since).toBe(listing?.[0]?.since);

      await event("busy");
      expect(parseQueueChanged((await nextNudge(relay)).change)?.tasks).toEqual(["t-b"]);
      expect(await listed()).toBeUndefined();
      const cleared = await store.get("t-b");
      expect(cleared?.version).toBe((before ?? 0) + 2);
      expect(cleared?.body?.idleRelease).toBeUndefined();
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a session's pass refused for a task its merge settled is listed by queue with the daemon's stamp, so the session can learn of it", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    // Settled by its merge while the session kept working: finished, so takeover asks `b` about no session.
    await store.put(
      "t-m",
      0,
      task("t-m", {
        state: "done",
        doneBy: "merged",
        leftRunning: true,
        assignment: { deviceId: "b", ...target, pane: "%3" },
      }),
    );
    const { leader, replies } = leaderOver(relay, store);
    const listed = async (): Promise<QueueResponse["passRefused"]> => {
      leader.deliver(await appRequest("queue"));
      return queueReply((await replies.next()).response.payload).passRefused;
    };
    try {
      leader.lead(1);
      await leader.settled();
      expect(await listed()).toBeUndefined();
      const at = Date.now();
      const payload = {
        session: "%3",
        taskId: "t-m",
        exclave: "default",
        remoteBranch: "feature/x",
        tip: "a".repeat(40),
        record: "r",
        at,
      };
      leader.deliver(
        await seal(
          key,
          { to: SCHEDULER_ID, from: "b" },
          { id: crypto.randomUUID(), ts: Date.now(), op: "session-pass", payload },
        ),
      );
      let refused: QueueResponse["passRefused"];
      await pollUntil(async () => {
        refused = await listed();
        return refused !== undefined;
      }, "the refusal to be listed");
      expect(refused).toEqual([{ taskId: "t-m", code: "finished", sentAt: at }]);
      expect((await store.get("t-m"))?.body).toMatchObject({ state: "done", doneBy: "merged" });
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("an idle release whose stamp the store refuses is still named in a nudge and listed: the release is the clock's, not the write's", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const assignment = { deviceId: "b", ...target, pane: "%3" };
    const { leader, replies } = leaderOver(relay, store, undefined, undefined, undefined, undefined, undefined, {
      ...DEFAULT_CONFIG,
      idleReleaseAfterMs: 0,
    });
    try {
      leader.lead(1);
      await leader.settled();
      await nextNudge(relay);
      await enqueueQueued(store, leader, "t-b", { state: "running", assignment });
      expect(parseQueueChanged((await nextNudge(relay)).change)?.tasks).toEqual(["t-b"]);

      const before = (await store.get("t-b"))?.version;
      store.failNext({ code: "refused" });
      const payload = { session: "%3", taskId: "t-b", exclave: "default", state: "idle", at: Date.now() };
      leader.deliver(
        await seal(
          key,
          { to: SCHEDULER_ID, from: "b" },
          { id: crypto.randomUUID(), ts: Date.now(), op: "session-event", payload },
        ),
      );
      expect(parseQueueChanged((await nextNudge(relay)).change)?.tasks).toEqual(["t-b"]);
      leader.deliver(await appRequest("queue"));
      expect(queueReply((await replies.next()).response.payload).idle).toEqual([
        { taskId: "t-b", since: expect.any(Number) },
      ]);
      const unstamped = await store.get("t-b");
      expect(unstamped?.version).toBe(before);
      expect(unstamped?.body?.idleRelease).toBeUndefined();
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("nothing is sent once the term ended, even for a write still waiting in its window", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const { leader } = leaderOver(relay, store);
    try {
      leader.lead(1);
      await leader.settled();
      await nextNudge(relay);
      await enqueueQueued(store, leader, "late");
      // The refresh noted it (the window is armed) before the tick that admits it, so an admitted task proves a timer is pending.
      await pollUntil(async () => (await store.get("late"))?.body?.state !== "queued", "the refresh and tick");
      leader.follow("test");
      // Past the 500ms window the timer would have fired in.
      await Bun.sleep(700);
      expect(relay.appFrames.size).toBe(0);
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});

describe("leader requests", () => {
  test("queue and route-preview are answered to the app; a malformed preview and a daemon's request are not acted on", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const long = "p".repeat(QUEUE_PROMPT_PREVIEW + 50);
    await store.put("old", 0, task("old", { createdAt: 1, spec: { repo: "github.com/acme/app", mode: "here" } }));
    await store.put("new", 0, task("new", { createdAt: 2, spec: { repo: "x", mode: "worktree", prompt: long } }));
    const { leader, replies } = leaderOver(relay, store);
    try {
      leader.lead(1);
      await leader.settled();

      const queue = await appRequest("queue");
      expect(leader.deliver(queue)).toBe(true);
      const queued = await replies.next();
      const asked = await open(key, queue);
      expect(queued.to).toBe(APP_ID);
      expect(queued.response).toMatchObject({ op: "queue", re: asked.id });
      const { tasks } = queueReply(queued.response.payload);
      // Newest first, and the prompt cut to its preview.
      expect(tasks.map((t) => t.id)).toEqual(["new", "old"]);
      expect(tasks[0]?.spec.prompt).toBe(long.slice(0, QUEUE_PROMPT_PREVIEW));

      leader.deliver(await appRequest("route-preview", { repo: "github.com/acme/app", mode: "worktree" }));
      // The harness's registry is empty: a decision with nobody to choose, and nothing reserved.
      expect((await replies.next()).response.payload).toMatchObject({ decision: { chosen: null, candidates: [] } });

      for (const malformed of [
        { repo: "", mode: "worktree" },
        { repo: "r", mode: "worktree", model: 7 },
      ]) {
        leader.deliver(await appRequest("route-preview", malformed));
        // oxlint-disable-next-line no-await-in-loop -- each refusal answers its own request
        expect((await replies.next()).response.payload).toMatchObject({ ok: false, code: "invalid_request" });
      }

      // Sealed by a daemon rather than an app: an event, never a request, so nothing answers it.
      leader.deliver(await appRequest("queue", {}, "remote"));
      await Bun.sleep(100);
      expect(replies.size).toBe(0);
      expect((await store.list()).map((t) => t.body?.state)).toEqual(["ready", "ready"]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("queue answers only the tasks a remote session id names, finished ones included", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const remote = "session_01Abc";
    const seeded: readonly [string, Partial<Task>][] = [
      ["a", { createdAt: 1, state: "failed", remoteSession: remote }],
      ["b", { createdAt: 2, remoteSession: "session_01Other" }],
      ["c", { createdAt: 3 }],
    ];
    for (const [id, fields] of seeded) {
      // oxlint-disable-next-line no-await-in-loop -- seeded before the term, in order
      await store.put(id, 0, task(id, fields));
    }
    const { leader, replies } = leaderOver(relay, store);
    try {
      leader.lead(1);
      await leader.settled();
      leader.deliver(await appRequest("queue", { remote }));
      expect(queueReply((await replies.next()).response.payload).tasks.map((t) => t.id)).toEqual(["a"]);
      leader.deliver(await appRequest("queue", { tasks: ["b", "c"], remote }));
      expect(queueReply((await replies.next()).response.payload).tasks).toEqual([]);
      leader.deliver(await appRequest("queue", { remote: "session_../x" }));
      expect((await replies.next()).response.payload).toMatchObject({ ok: false, code: "invalid_request" });
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("queue answers only the tasks named, and a malformed filter is invalid_request, never the whole queue", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    for (const [i, id] of ["a", "b", "c"].entries()) {
      // oxlint-disable-next-line no-await-in-loop -- seeded before the term, in order
      await store.put(id, 0, task(id, { createdAt: i + 1 }));
    }
    const { leader, replies } = leaderOver(relay, store);
    try {
      leader.lead(1);
      await leader.settled();
      leader.deliver(await appRequest("queue", { tasks: ["b", "nobody"] }));
      expect(queueReply((await replies.next()).response.payload).tasks.map((t) => t.id)).toEqual(["b"]);
      leader.deliver(await appRequest("queue", { tasks: [] }));
      expect(queueReply((await replies.next()).response.payload).tasks).toEqual([]);
      leader.deliver(await appRequest("queue", {}));
      expect(queueReply((await replies.next()).response.payload).tasks.map((t) => t.id)).toEqual(["c", "b", "a"]);
      for (const malformed of [{ tasks: "b" }, { tasks: [1] }, { tasks: ["has:colon"] }, "b"]) {
        leader.deliver(await appRequest("queue", malformed));
        // oxlint-disable-next-line no-await-in-loop -- each refusal answers its own request
        expect((await replies.next()).response.payload).toMatchObject({ ok: false, code: "invalid_request" });
      }
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("the whole queue keeps what still needs someone: an escalated and an awaiting-merge task outlast newer finished ones", () => {
    const tasks = [
      task("merge", { state: "awaiting-merge", createdAt: 1 }),
      task("stuck", { state: "needs-input", createdAt: 2, escalated: true, needsInputSince: 2 }),
      ...Array.from({ length: QUEUE_MAX_TASKS + 5 }, (_, i) => task(`f${i}`, { state: "done", createdAt: 100 + i })),
    ];
    const view = boundedQueue(tasks, () => undefined, 0);
    expect(view.tasks).toHaveLength(QUEUE_MAX_TASKS);
    expect(view.tasks.slice(0, 2).map((t) => t.id)).toEqual(["stuck", "merge"]);
    // Finished ones fill the rest, newest first.
    expect(view.tasks[2]?.id).toBe(`f${QUEUE_MAX_TASKS + 4}`);
    expect(view.tasks.slice(2).every((t) => t.state === "done")).toBe(true);
    // A filtered ask is exactly the named ids that exist, whatever their rank.
    const named = tasks.filter((t) => t.id === "f0" || t.id === "merge");
    expect(boundedQueue(named, () => undefined, 0).tasks.map((t) => t.id)).toEqual(["merge", "f0"]);
  });

  test("cancel, mark-done and run-now audit the request id with the task id, so an app's request joins the task's record", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    await store.put(
      "c1",
      0,
      task("c1", { state: "queued", spec: { repo: "github.com/acme/app", mode: "worktree", prompt: "secret" } }),
    );
    await store.put("m1", 0, task("m1", { state: "queued" }));
    await store.put("r1", 0, task("r1", { state: "queued" }));
    const { leader, replies } = leaderOver(relay, store);
    const ids: Record<string, string> = {};
    const ask = async (name: string, op: OpName, payload: unknown): Promise<unknown> => {
      const request = await appRequest(op, payload);
      ids[name] = (await open(key, request)).id;
      leader.deliver(request);
      return (await replies.next()).response.payload;
    };
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        expect(await ask("cancel", "cancel", { taskId: "c1" })).toMatchObject({
          task: { id: "c1", state: "cancelled" },
        });
        expect(await ask("cancel2", "cancel", { taskId: "c1" })).toMatchObject({ ok: false, code: "finished" });
        expect(await ask("done", "mark-done", { taskId: "m1" })).toMatchObject({
          task: { id: "m1", state: "done", doneBy: "manual" },
        });
        expect(await ask("done2", "mark-done", { taskId: "m1" })).toMatchObject({ ok: false, code: "finished" });
        expect(await ask("nobody", "mark-done", { taskId: "nobody" })).toMatchObject({
          ok: false,
          code: "task_not_found",
        });
        expect(await ask("malformed", "mark-done", { id: "m1" })).toMatchObject({ ok: false, code: "invalid_request" });
        // Ready, but with no machine nothing places it, caps or not.
        expect(await ask("run", "run-now", { taskId: "r1" })).toMatchObject({ ok: false, code: "unplaceable" });
        expect(await ask("ranDone", "run-now", { taskId: "m1" })).toMatchObject({ ok: false, code: "finished" });
        expect(await ask("runBad", "run-now", { taskId: 1 })).toMatchObject({ ok: false, code: "invalid_request" });
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audits = lines.filter((line) => line.includes("audit queue"));
    expect(audits).toContainEqual(expect.stringContaining(`op=cancel id="${ids["cancel"]}" task="c1" ok`));
    expect(audits).toContainEqual(expect.stringContaining(`task="c1" refused code=finished`));
    expect(audits).toContainEqual(expect.stringContaining(`op=mark-done id="${ids["done"]}" task="m1" ok`));
    expect(audits).toContainEqual(
      expect.stringContaining(`op=mark-done id="${ids["done2"]}" task="m1" refused code=finished`),
    );
    expect(audits).toContainEqual(
      expect.stringContaining(`op=mark-done id="${ids["nobody"]}" task="nobody" refused code=not_found`),
    );
    expect(audits).toContainEqual(
      expect.stringContaining(`op=run-now id="${ids["run"]}" task="r1" refused code=unplaceable`),
    );
    // The prompt is the spawn line's to fingerprint, never this one's to carry.
    expect(lines.some((line) => line.includes("secret"))).toBe(false);
  });

  test("an op this leader does not know, from an app, is refused invalid_request instead of left to time out", async () => {
    const relay = startTestRelay(TOKEN);
    const { leader, replies } = leaderOver(relay);
    try {
      leader.lead(1);
      await leader.settled();
      // An op no leader handles; an older PWA's `submit` reads the same way.
      const old = await appRequest("metrics", {});
      leader.deliver(old);
      const answer = await replies.next();
      expect(answer.to).toBe(APP_ID);
      expect(answer.response).toMatchObject({ re: (await open(key, old)).id, op: "metrics" });
      expect(answer.response.payload).toMatchObject({
        ok: false,
        code: "invalid_request",
        message: expect.stringContaining("does not handle"),
      });
      // Acted on nothing: no task exists.
      leader.deliver(await appRequest("queue"));
      expect(queueReply((await replies.next()).response.payload).tasks).toEqual([]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("an app cancels a running task on another machine: despawned there as the scheduler, then cancelled in the queue", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const assignment = { deviceId: "b", ...target, window: "w9", pane: "%9" };
    await store.put("run-b", 0, task("run-b", { state: "running", assignment }));
    const { leader, replies } = leaderOver(relay, store);
    /** Answers the leg's next request as `b` would, after checking what it asked. */
    const answerAsB = async (op: OpName, payload: unknown): Promise<Plain> => {
      const asked = await nextRequest(relay, 5_000);
      expect(asked.env).toMatchObject({ to: "b", from: SCHEDULER_ID });
      const request = await open(key, asked.env);
      expect(request.op).toBe(op);
      const env = await seal(
        key,
        { to: SCHEDULER_ID, from: "b" },
        { id: crypto.randomUUID(), ts: Date.now(), op, re: request.id, payload },
      );
      relay.sendToApps({ t: "msg", env });
      return request;
    };
    try {
      leader.lead(1);
      const session = { id: "%9", window: "w9", repo: "app", path: "/wt/run-b", taskId: "run-b" };
      await answerAsB("sessions", { sessions: [session], at: Date.now() } satisfies SessionsResponse);
      await leader.settled();
      expect((await store.get("run-b"))?.body?.state).toBe("running");

      leader.deliver(await appRequest("cancel", { taskId: "run-b" }));
      // `client: scheduler` from `SCHEDULER_ID` is what `b` audits as `origin=relay client=scheduler`.
      const despawn = await answerAsB("despawn", { ok: true, window: "w9", outcome: "exited", sessions: [] });
      expect(despawn.payload).toEqual({ id: "%9", client: "scheduler" });
      expect((await replies.next()).response.payload).toMatchObject({ task: { id: "run-b", state: "cancelled" } });

      leader.deliver(await appRequest("queue"));
      expect(queueReply((await replies.next()).response.payload).tasks).toMatchObject([
        { id: "run-b", state: "cancelled" },
      ]);

      for (const [payload, code] of [
        [{ taskId: "nobody" }, "task_not_found"],
        [{ id: "run-b" }, "invalid_request"],
      ] as const) {
        leader.deliver(await appRequest("cancel", payload));
        // oxlint-disable-next-line no-await-in-loop -- each refusal answers its own request
        expect((await replies.next()).response.payload).toMatchObject({ ok: false, code });
      }
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a spawn the relay could not deliver is routed afresh at once, never held as lost", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const { leader } = leaderOver(relay, store, 50);
    try {
      leader.lead(1);
      await leader.settled();
      relay.setRegistry([await routableEntry("b"), await routableEntry("c")]);
      await enqueueQueued(store, leader, "sub", { spec: { repo: "github.com/acme/app", mode: "worktree" } });

      const first = await nextRequest(relay, 5_000);
      expect((await open(key, first.env)).op).toBe("spawn");
      // The machine's socket went away before the spawn reached it.
      relay.sendToApps({ t: "undeliverable", to: first.env.to, iv: first.env.iv, code: "offline" });
      const second = await nextRequest(relay, 5_000);
      const request = await open(key, second.env);
      expect(request.op).toBe("spawn");
      expect(request.payload).toMatchObject({ taskId: "sub" });
      expect(second.env.to).not.toBe(first.env.to);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  // S5 of the M3 review: an enqueue is a store write the relay answers, so admission is the leader's only line of it.
  test("admitting an app's create is audited once, with its client and createdAt, never its prompt", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const { leader, replies } = leaderOver(relay, store, 50);
    const createdAt = Date.now();
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await enqueueQueued(store, leader, "from-phone", {
          createdAt,
          spec: { repo: "github.com/acme/app", mode: "worktree", prompt: "the secret plan", client: "pwa" },
        });
        await pollUntil(async () => (await store.get("from-phone"))?.body?.state === "ready", "the create's admission");
        // Later writes to it are no admission: cancelled here, it was written a second time.
        leader.deliver(await appRequest("cancel", { taskId: "from-phone" }));
        expect((await replies.next()).response.payload).toMatchObject({ task: { state: "cancelled" } });
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const admits = lines.filter((line) => line.includes("op=admit"));
    expect(admits).toEqual([
      expect.stringContaining(
        `audit queue origin=leader op=admit task="from-phone" client="pwa" createdAt=${createdAt} state=ready avoid=0 requires=0 pin=0`,
      ),
    ]);
    expect(lines.join("\n")).not.toContain("the secret plan");
  });

  test("a required trait that holds a task is logged once, and the admit line counts its restrictions without naming them", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    relay.setRegistry([await routableEntry("b")]);
    const store = new MemoryQueueStore();
    const { leader, replies } = leaderOver(relay, store, 30);
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await enqueueQueued(store, leader, "needy", {
          spec: {
            repo: "github.com/acme/app",
            mode: "worktree",
            requires: ["atlas", "gpu"],
            avoid: ["x", "y"],
            pin: { account: "org:secret-account" },
          },
        });
        // The decision is set in the same turn that logs the held traits, so a queue reply showing it
        // comes after the lines; further passes then say nothing new.
        for (let pass = 0; pass < 3; pass += 1) {
          // oxlint-disable-next-line no-await-in-loop -- each reply follows the pass before it
          await pollUntil(async () => {
            leader.deliver(await appRequest("queue", {}));
            return queueReply((await replies.next()).response.payload).tasks[0]?.decision !== undefined;
          }, "the task's decision");
          // oxlint-disable-next-line no-await-in-loop -- a pass interval apart
          await Bun.sleep(60);
        }
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    expect(lines.filter((line) => line.includes("scheduler: task held by trait:"))).toEqual([
      expect.stringContaining("scheduler: task held by trait: task=needy trait=atlas why=absent"),
      expect.stringContaining("scheduler: task held by trait: task=needy trait=gpu why=absent"),
    ]);
    const admit = lines.find((line) => line.includes("op=admit"));
    expect(admit).toContain("avoid=2 requires=2 pin=1");
    expect(admit).not.toContain("atlas");
    expect(admit).not.toContain("secret-account");
  });

  test("pause holds dispatch and queue shows the hold; resume places the task; each is audited, refusals too", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const { leader, replies } = leaderOver(relay, store, 50);
    const ids: Record<string, string> = {};
    /** Delivers an app request and answers with its payload, keeping its id for the audit lines. */
    const ask = async (name: string, op: OpName, payload: unknown): Promise<unknown> => {
      const request = await appRequest(op, payload);
      ids[name] = (await open(key, request)).id;
      leader.deliver(request);
      return (await replies.next()).response.payload;
    };
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        relay.setRegistry([await routableEntry("b")]);

        expect(await ask("pause", "pause", { until: "resume" })).toEqual({
          holds: [{ until: "resume", at: expect.any(Number) }],
        });
        expect(await ask("unknown", "pause", { until: "reset", account: "org:nobody" })).toMatchObject({
          ok: false,
          code: "reset_unknown",
        });
        // A reset with no account is no account's reset: malformed.
        expect(await ask("malformed", "pause", { until: "reset" })).toMatchObject({
          ok: false,
          code: "invalid_request",
        });
        expect(await ask("mark", "mark-done", { taskId: "x" })).toMatchObject({ ok: false, code: "task_not_found" });

        await enqueueQueued(store, leader, "held", { spec: { repo: "github.com/acme/app", mode: "worktree" } });
        const queued = { id: "held" };
        // Ticks every 50ms: a hold that leaked would have dispatched by now.
        await Bun.sleep(300);
        expect(await queuedRequests(relay)).toEqual([]);
        const shown = queueReply(await ask("queue", "queue", {}));
        expect(shown.holds).toEqual([{ until: "resume", at: expect.any(Number) }]);
        expect(shown.tasks).toMatchObject([{ id: queued.id, state: "ready" }]);
        expect(shown.tasks[0]?.decision?.candidates[0]?.rejected).toContainEqual({
          code: "paused",
          until: "resume",
          scope: "queue",
        });
        expect((await store.getPause())?.holds).toHaveLength(1);

        expect(await ask("resume", "resume", {})).toEqual({ holds: [] });
        const spawn = await nextRequest(relay, 5_000);
        expect(spawn.env.to).toBe("b");
        expect((await open(key, spawn.env)).op).toBe("spawn");
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audits = lines.filter((line) => line.includes("audit queue"));
    expect(audits).toContainEqual(expect.stringContaining(`op=pause id="${ids["pause"]}" ok`));
    expect(audits).toContainEqual(
      expect.stringContaining(`op=pause id="${ids["unknown"]}" account="org:nobody" refused code=reset_unknown`),
    );
    expect(audits).toContainEqual(expect.stringContaining(`op=resume id="${ids["resume"]}" ok`));
  });

  test("set-limits holds dispatch at the session limit and queue shows it; lifting it places the rest; each is audited", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const { leader, replies } = leaderOver(relay, store, 50);
    const ids: Record<string, string> = {};
    const ask = async (name: string, op: OpName, payload: unknown): Promise<unknown> => {
      const request = await appRequest(op, payload);
      ids[name] = (await open(key, request)).id;
      leader.deliver(request);
      return (await replies.next()).response.payload;
    };
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        relay.setRegistry([await routableEntry("b")]);
        // No record: no limit, and the queue reply names none.
        expect(queueReply(await ask("free", "queue", {}))).not.toHaveProperty("globalMax");

        expect(await ask("set", "set-limits", { fleet: 1 })).toEqual({ limits: { fleet: 1 } });
        expect(await ask("zero", "set-limits", { fleet: 0 })).toMatchObject({ ok: false, code: "invalid_request" });
        expect(await store.getLimits()).toEqual({ version: 1, limits: { fleet: 1 } });

        const spec = { repo: "github.com/acme/app", mode: "worktree" } as const;
        await enqueueQueued(store, leader, "first", { spec });
        const first = await nextRequest(relay, 5_000);
        expect((await open(key, first.env)).payload).toMatchObject({ taskId: "first" });
        await enqueueQueued(store, leader, "second", { spec });
        // Ticks every 50ms: a limit that leaked would have dispatched by now.
        await Bun.sleep(300);
        expect(await queuedRequests(relay)).toEqual([]);
        const shown = queueReply(await ask("queue", "queue", {}));
        expect(shown.globalMax).toBe(1);
        expect(shown.tasks.find((t) => t.id === "second")?.decision?.candidates[0]?.rejected).toContainEqual({
          code: "cap_reached",
          inFlight: 1,
          max: 1,
        });

        expect(await ask("lift", "set-limits", { fleet: null })).toEqual({ limits: {} });
        const second = await nextRequest(relay, 5_000);
        expect((await open(key, second.env)).payload).toMatchObject({ taskId: "second" });
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audits = lines.filter((line) => line.includes("audit queue"));
    expect(audits).toContainEqual(expect.stringContaining(`op=set-limits id="${ids["set"]}" fleet=1 ok`));
    expect(audits).toContainEqual(expect.stringContaining(`op=set-limits id="${ids["lift"]}" fleet=none ok`));
  });

  test("a pause past the hold limit is invalid_request, and a revoked store is not_leader and ends the term", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    const accounts = Array.from({ length: MAX_PAUSE_HOLDS - 1 }, (_, i) => ({
      account: `org:${i}`,
      until: "resume" as const,
      at: 1,
    }));
    await store.putPause(0, accounts);
    const { leader, replies } = leaderOver(relay, store, 50);
    const ids: Record<string, string> = {};
    const ask = async (name: string, op: OpName, payload: unknown): Promise<unknown> => {
      const request = await appRequest(op, payload);
      ids[name] = (await open(key, request)).id;
      leader.deliver(request);
      return (await replies.next()).response.payload;
    };
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        expect(await ask("full", "pause", { until: "resume", account: "org:extra" })).toMatchObject({
          ok: false,
          code: "invalid_request",
        });
        store.failNext({ code: "revoked" });
        expect(await ask("revoked", "pause", { until: "resume" })).toMatchObject({
          ok: false,
          code: "not_leader",
        });
        expect(leader.term()).toBeNull();
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audits = lines.filter((line) => line.includes("audit queue"));
    expect(audits).toContainEqual(
      expect.stringContaining(`op=pause id="${ids["full"]}" account="org:extra" refused code=full`),
    );
  });

  test("a request during takeover is answered not_ready, and none at all while following", async () => {
    const relay = startTestRelay(TOKEN);
    const inner = new MemoryQueueStore();
    const gate = Promise.withResolvers<void>();
    // The store is the external boundary here (M3's is the relay's); a slow read holds takeover open.
    const slow: QueueStore = {
      list: async () => {
        await gate.promise;
        return inner.list();
      },
      get: (id) => inner.get(id),
      put: (id, version, body) => inner.put(id, version, body),
      delete: (id, version) => inner.delete(id, version),
      getPause: () => inner.getPause(),
      putPause: (version, holds) => inner.putPause(version, holds),
      getLimits: () => inner.getLimits(),
      putLimits: (version, limits) => inner.putLimits(version, limits),
    };
    const { leader, replies } = leaderOver(relay, slow);
    try {
      expect(leader.deliver(await appRequest("queue"))).toBe(false);
      leader.lead(1);
      expect(await relay.appEvents.next()).toBe("open");
      leader.deliver(await appRequest("queue"));
      expect((await replies.next()).response.payload).toMatchObject({ ok: false, code: "not_ready" });
      gate.resolve();
      await leader.settled();
      leader.deliver(await appRequest("queue"));
      expect((await replies.next()).response.payload).toMatchObject({ tasks: [] });
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a session's pass handed to a leader with no running term is logged and answered false, not taken", async () => {
    const relay = startTestRelay(TOKEN);
    const inner = new MemoryQueueStore();
    const gate = Promise.withResolvers<void>();
    const slow: QueueStore = {
      list: async () => {
        await gate.promise;
        return inner.list();
      },
      get: (id) => inner.get(id),
      put: (id, version, body) => inner.put(id, version, body),
      delete: (id, version) => inner.delete(id, version),
      getPause: () => inner.getPause(),
      putPause: (version, holds) => inner.putPause(version, holds),
      getLimits: () => inner.getLimits(),
      putLimits: (version, limits) => inner.putLimits(version, limits),
    };
    const pass = {
      session: "%3",
      taskId: "t-1",
      exclave: "default",
      remoteBranch: "feature/x",
      tip: "a".repeat(40),
      record: "SECRET-RECORD",
      at: Date.now(),
    };
    const { leader } = leaderOver(relay, slow);
    const lines = await captureLog(async () => {
      try {
        // Following: no term at all.
        expect(leader.onSessionPass(pass, "a")).toBe(false);
        leader.lead(1);
        expect(await relay.appEvents.next()).toBe("open");
        // Taking over: a term exists but is not running, and nothing recovers a pass dropped now.
        expect(leader.term()).toBe(1);
        expect(leader.onSessionPass(pass, "a")).toBe(false);
        gate.resolve();
        await leader.settled();
        expect(leader.onSessionPass(pass, "a")).toBe(true);
      } finally {
        gate.resolve();
        leader.stop();
        relay.stop();
      }
    });
    expect(lines.filter((l) => l.includes('session-pass task="t-1" from="a" dropped'))).toHaveLength(1);
    for (const line of lines) expect(line).not.toContain("SECRET-RECORD");
  });

  test("on a 3×3 fleet, twenty finished tasks still seal under the envelope bound, the oldest cut to their winner", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const finished = ["done", "failed", "cancelled"] as const;
    const stored: Task[] = [];
    for (let i = 0; i < QUEUE_MAX_TASKS; i += 1) {
      const decision = fleetDecision(3, 3, i);
      const state = finished[i % finished.length] ?? "done";
      stored.push(task(`t${i}`, { createdAt: i + 1, state, decision }));
      // oxlint-disable-next-line no-await-in-loop -- the store is filled before the term starts
      await store.put(`t${i}`, 0, stored[i] ?? task(`t${i}`, {}));
    }
    const { leader, replies } = leaderOver(relay, store);
    try {
      // Every record whole, as the leader used to answer: what this test exists to keep out.
      const whole: Plain = {
        id: crypto.randomUUID(),
        ts: 0,
        op: "queue",
        re: crypto.randomUUID(),
        payload: { tasks: stored, at: 0 },
      };
      expect(await sealedLength(whole)).toBeGreaterThan(ENVELOPE_MAX_CT_LENGTH);

      leader.lead(1);
      await leader.settled();
      leader.deliver(await appRequest("queue"));
      const { response } = await replies.next();
      expect(await sealedLength(response)).toBeLessThanOrEqual(ENVELOPE_MAX_CT_LENGTH);
      const { tasks } = queueReply(response.payload);
      expect(tasks).toHaveLength(QUEUE_MAX_TASKS);
      const sizes = tasks.map((t) => t.decision?.candidates.length);
      // Newest first: whole records while the budget lasts, then the winner alone — never the other way round.
      expect(sizes[0]).toBe(9);
      expect(sizes.at(-1)).toBe(1);
      // A cut record says so, and by how much; a whole one carries no count.
      expect(tasks.map((t) => t.decision?.trimmed ?? 0)).toEqual(sizes.map((n = 0) => 9 - n));
      expect(sizes).toEqual(sizes.toSorted((a = 0, b = 0) => b - a));
      for (const t of tasks) expect(t.decision?.chosen).toEqual(stored.find((s) => s.id === t.id)?.decision?.chosen);
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});

/** `boundedQueue` over the decisions the tasks carry, as the transport would send it. */
function boundedReply(
  tasks: readonly Task[],
  holds: readonly PauseHold[] = [],
  unreadable: readonly UnreadableTaskRef[] = [],
  idle: readonly IdleTaskRef[] = [],
): Plain {
  const payload = boundedQueue(tasks, (id) => tasks.find((t) => t.id === id)?.decision, 0, holds, unreadable, idle);
  return { id: crypto.randomUUID(), ts: 0, op: "queue", re: crypto.randomUUID(), payload };
}

describe("boundedQueue", () => {
  test("a ready or reserved task keeps its whole record ahead of newer finished ones; nothing invents a decision", async () => {
    const unplaced = { ...fleetDecision(3, 3, 1), chosen: null };
    const tasks = [
      task("waiting", { createdAt: 1, decision: unplaced }),
      task("going", { createdAt: 2, state: "reserved", decision: fleetDecision(3, 3, 2) }),
      task("bare", { createdAt: 3, state: "done" }),
      ...Array.from({ length: QUEUE_MAX_TASKS - 3 }, (_, i) =>
        task(`done${i}`, { createdAt: 10 + i, state: "done", decision: fleetDecision(3, 3, 10 + i) }),
      ),
    ];
    const answered = boundedReply(tasks);
    expect(await sealedLength(answered)).toBeLessThanOrEqual(ENVELOPE_MAX_CT_LENGTH);
    const byId = new Map(queueReply(answered.payload).tasks.map((t) => [t.id, t]));
    expect(byId.get("waiting")?.decision).toEqual(unplaced);
    expect(byId.get("going")?.decision).not.toHaveProperty("trimmed");
    expect(byId.get("going")?.decision?.candidates).toHaveLength(9);
    expect(byId.get("bare")).not.toHaveProperty("decision");
    expect(byId.get("done0")?.decision).toMatchObject({ candidates: [expect.anything()], trimmed: 8 });
  });

  test("past the budget even a live record is cut, and one with no winner keeps its verdict with no candidates", async () => {
    const tasks = Array.from({ length: QUEUE_MAX_TASKS }, (_, i) =>
      task(`r${i}`, {
        createdAt: i,
        // Odd ones as the scheduler stores a record it had to cut already.
        decision: { ...fleetDecision(10, 5, i), ...(i % 2 === 0 ? { chosen: null } : { trimmed: 3 }) },
      }),
    );
    const answered = boundedReply(tasks);
    expect(await sealedLength(answered)).toBeLessThanOrEqual(ENVELOPE_MAX_CT_LENGTH);
    const { tasks: queued } = queueReply(answered.payload);
    expect(queued.find((t) => t.id === "r0")?.decision).toMatchObject({ chosen: null, candidates: [], trimmed: 50 });
    // The leader's own cut adds to the count, never replaces it.
    expect(queued.find((t) => t.id === "r1")?.decision).toMatchObject({ candidates: [expect.anything()], trimmed: 52 });
    // Newest first, so the newest live record is the one kept whole.
    expect(queued[0]?.decision?.candidates).toHaveLength(50);
  });

  test("tasks whose every field is near its cap still fit: the oldest finished ones are left out, never a live one", async () => {
    const capped = { deviceId: "d".repeat(43), exclave: "e".repeat(64), clone: "c".repeat(512) };
    const full = (i: number, state: Task["state"]): Task =>
      task(`f${i}`, {
        createdAt: i,
        state,
        // Four UTF-8 bytes per two UTF-16 units: the preview cut counts units, the budget bytes.
        spec: { repo: "r".repeat(512), mode: "worktree", title: "t".repeat(200), prompt: "😀".repeat(200) },
        assignment: { ...capped, window: "w".repeat(256) },
        failure: { code: "launch_error", message: "m".repeat(512) },
        decision: { ...fleetDecision(3, 3, i), chosen: capped },
      });
    // The two oldest are the live ones: age alone would drop them first.
    const tasks = [
      full(0, "ready"),
      full(1, "reserved"),
      ...Array.from({ length: QUEUE_MAX_TASKS - 2 }, (_, i) => full(i + 2, "failed")),
    ];
    // Every hold the record may carry, each at its bounds: the budget is what is left after them.
    const holds = Array.from({ length: MAX_PAUSE_HOLDS }, (_, i) => ({
      account: `${i}`.padStart(128, "a"),
      until: "reset" as const,
      at: Number.MAX_SAFE_INTEGER,
      resumeAt: Number.MAX_SAFE_INTEGER,
    }));
    // And every unreadable record the store can hold, each at its bounds: a person discards from this list.
    const unreadable = Array.from({ length: MAX_TASKS }, (_, i) => ({
      taskId: `${i}`.padStart(ROUTING_ID_MAX_LENGTH, "u"),
      version: Number.MAX_SAFE_INTEGER,
      reason: "version_regressed",
    }));
    // And an idle release for as many tasks as the store holds, each at its bounds.
    const idle = Array.from({ length: MAX_TASKS }, (_, i) => ({
      taskId: `${i}`.padStart(ROUTING_ID_MAX_LENGTH, "i"),
      since: Number.MAX_SAFE_INTEGER,
    }));
    const answered = boundedReply(tasks, holds, unreadable);
    expect(await sealedLength(answered)).toBeLessThanOrEqual(ENVELOPE_MAX_CT_LENGTH);
    expect(queueReply(answered.payload).holds).toHaveLength(MAX_PAUSE_HOLDS);
    expect(queueReply(answered.payload).unreadable).toEqual(unreadable);
    // A full idle list too still fits whole, at the cost of more finished tasks, never a live one.
    const crowded = boundedReply(tasks, holds, unreadable, idle);
    expect(await sealedLength(crowded)).toBeLessThanOrEqual(ENVELOPE_MAX_CT_LENGTH);
    expect(queueReply(crowded.payload).idle).toEqual(idle);
    expect(
      queueReply(crowded.payload)
        .tasks.map((t) => t.id)
        .slice(0, 2),
    ).toEqual(["f1", "f0"]);
    const ids = queueReply(answered.payload).tasks.map((t) => t.id);
    expect(ids.length).toBeLessThan(QUEUE_MAX_TASKS);
    expect(ids).toContain("f0");
    expect(ids).toContain("f1");
    // The unfinished first, then the finished newest first, the gap at their old end.
    expect(ids.slice(0, 3)).toEqual(["f1", "f0", `f${QUEUE_MAX_TASKS - 1}`]);
    expect(ids).not.toContain("f2");
  });
});

describe("leader settings", () => {
  /** A settings store in memory; `fail` reads reject before any answer. */
  const memorySettings = (fail = 0) => {
    const calls = { gets: 0, puts: [] as number[] };
    let held: SettingsRead = null;
    let failing = fail;
    const store: SettingsStore = {
      get: async () => {
        calls.gets += 1;
        if (failing > 0) {
          failing -= 1;
          throw new Error("store-get: the reply was unreadable");
        }
        return held;
      },
      put: async (at, record) => {
        calls.puts.push(at);
        held = { version: at + 1, record: { ...record, version: at + 1 } };
        return { ok: true, version: at + 1 };
      },
    };
    return { store, calls };
  };

  test("a term creates the record once it has a registry, beside takeover and not ahead of it", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = memorySettings();
    const { leader } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    try {
      leader.lead(1);
      await leader.settled();
      await pollUntil(() => settings.calls.puts.length === 1, "the settings create");
      expect(settings.calls.puts).toEqual([0]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a read that is never answered does not hold up takeover, is retried on the tick, and warns once", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = memorySettings(2);
    const { leader } = leaderOver(relay, new MemoryQueueStore(), 40, undefined, settings.store);
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        // Takeover settles while the first read has already failed.
        await leader.settled();
        await pollUntil(() => settings.calls.puts.length === 1, "the retried read to create the record", 5_000);
        expect(settings.calls.gets).toBe(3);
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    expect(lines.filter((line) => line.includes("could not load its settings"))).toHaveLength(1);
    expect(lines.some((line) => line.includes("took over"))).toBe(true);
  });

  test("a read still pending does not hold up takeover; the create follows once it is answered", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = memorySettings();
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const pending: SettingsStore = {
      get: async () => {
        await gate;
        return settings.store.get();
      },
      put: settings.store.put,
    };
    const { leader } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, pending);
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        // `settled` ends with takeover's log line, and it must resolve while the read is unanswered.
        await leader.settled();
        expect(settings.calls.puts).toEqual([]);
        release();
        await pollUntil(() => settings.calls.puts.length === 1, "the settings create after the answer", 5_000);
      } finally {
        release();
        leader.stop();
        relay.stop();
      }
    });
    expect(lines.some((line) => line.includes("took over"))).toBe(true);
    expect(settings.calls.puts).toEqual([0]);
  });

  test("a record it cannot read is never written over: one warning, no create, and the queue runs", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = memorySettings();
    const unreadable: SettingsStore = {
      get: () => Promise.resolve({ version: 3, reason: "unopenable" }),
      put: settings.store.put,
    };
    const { leader } = leaderOver(relay, new MemoryQueueStore(), 40, undefined, unreadable);
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await pollUntil(() => leader.term() === 1, "the term");
        // Several ticks pass: a retry that wrote would show.
        await Bun.sleep(200);
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    expect(settings.calls.puts).toEqual([]);
    expect(lines.filter((line) => line.includes("settings unavailable (unopenable)"))).toHaveLength(1);
  });
});

describe("leader push", () => {
  test("a question's alert pushes `question: true`; a plain wait pushes no such key", () => {
    const waiting = { kind: "needs-input", taskId: "t-1", since: 3, escalated: false, message: "m" } as const;
    expect(alertToPush({ ...waiting, question: true }, 5)).toEqual({
      v: 1,
      kind: "needs-input",
      at: 5,
      taskId: "t-1",
      since: 3,
      escalated: false,
      question: true,
    });
    expect(alertToPush(waiting, 5)).toEqual({
      v: 1,
      kind: "needs-input",
      at: 5,
      taskId: "t-1",
      since: 3,
      escalated: false,
    });
  });

  const sub = (id: string, host = "fcm.googleapis.com"): WebPushSubscription => ({
    endpoint: `https://${host}/fcm/send/${id}`,
    // RFC 8291 Appendix A's user agent: a real P-256 point, so a send can encrypt to it.
    keys: {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
  });

  /** A settings store in memory with the relay's version rule, starting from `held`. */
  const heldSettings = async (subscriptions?: readonly PushSubscriptionEntry[]) => {
    let held: SettingsRead = {
      version: 1,
      record: {
        version: 1,
        vapid: await generateVapidKeys(),
        ...(subscriptions === undefined ? {} : { subscriptions }),
      },
    };
    const puts: number[] = [];
    const store: SettingsStore = {
      get: async () => held,
      put: async (at, record) => {
        puts.push(at);
        if (held === null || held.version !== at) return { ok: false, code: "version_conflict" };
        held = { version: at + 1, record: { ...record, version: at + 1 } };
        return { ok: true, version: at + 1 };
      },
    };
    return {
      store,
      puts,
      subscriptions: () => held?.record?.subscriptions,
      diskAlerts: () => held?.record?.diskAlerts,
    };
  };

  /** Runs one request through a leading term and returns the app's answer. */
  const subscribe = async (
    leader: Leader,
    replies: AsyncQueue<{ readonly to: string; readonly response: Plain }>,
    payload: unknown,
  ): Promise<unknown> => {
    leader.deliver(await appRequest("push-subscribe", payload));
    return (await replies.next()).response.payload;
  };

  test("push-subscribe adds a subscription, answers its endpoint, and audits the request id only", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = await heldSettings();
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    const fresh = sub("one");
    const before = Date.now();
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await pollUntil(() => leader.term() === 1, "the term");
        // Settings load beside takeover: a request before it is `not_ready`, so wait for the first answer that is not.
        await pollUntil(async () => {
          const answer = await subscribe(leader, replies, { ...fresh, label: "Firefox · Linux" });
          return !(isRecord(answer) && answer["code"] === "not_ready");
        }, "the settings to load");
        expect(settings.subscriptions()).toEqual([{ ...fresh, label: "Firefox · Linux", addedAt: expect.any(Number) }]);
        const addedAt = settings.subscriptions()?.[0]?.addedAt ?? 0;
        expect(addedAt).toBeGreaterThanOrEqual(before);
        expect(addedAt).toBeLessThanOrEqual(Date.now());
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audit = lines.filter((line) => line.includes("op=push-subscribe"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatch(/audit queue origin=relay op=push-subscribe id="?[\w-]+"? ok$/u);
    expect(
      lines.some(
        (line) => line.includes("fcm.googleapis.com") || line.includes(fresh.keys.auth) || line.includes("Firefox"),
      ),
    ).toBe(false);
  });

  test("the same subscription again answers its endpoint and writes nothing; new keys for it replace the old", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = await heldSettings();
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    try {
      leader.lead(1);
      await leader.settled();
      await pollUntil(() => leader.term() === 1, "the term");
      const one = sub("one");
      await pollUntil(async () => {
        const answer = await subscribe(leader, replies, one);
        return isRecord(answer) && answer["endpoint"] === one.endpoint;
      }, "the first subscribe to land");
      const first = settings.subscriptions()?.[0]?.addedAt;
      const puts = settings.puts.length;
      expect(await subscribe(leader, replies, one)).toEqual({ endpoint: one.endpoint });
      expect(settings.puts).toHaveLength(puts);

      const rekeyed = { ...one, keys: { ...one.keys, auth: Buffer.alloc(16, 3).toString("base64url") } };
      expect(await subscribe(leader, replies, rekeyed)).toEqual({ endpoint: one.endpoint });
      expect(settings.subscriptions()).toEqual([{ ...rekeyed, addedAt: expect.any(Number) }]);
      expect(settings.subscriptions()?.[0]?.addedAt).toBe(first);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a label is stored, backfilled once onto an entry without one, and never changes the date", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = await heldSettings([sub("old")]);
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    try {
      leader.lead(1);
      await leader.settled();
      const old = sub("old");
      await pollUntil(async () => {
        const answer = await subscribe(leader, replies, { ...old, label: "Firefox · Linux" });
        return isRecord(answer) && answer["endpoint"] === old.endpoint;
      }, "the backfill to land");
      expect(settings.puts).toHaveLength(1);
      expect(settings.subscriptions()).toEqual([{ ...old, label: "Firefox · Linux" }]);
      expect(await subscribe(leader, replies, { ...old, label: "Firefox · Linux" })).toEqual({
        endpoint: old.endpoint,
      });
      expect(await subscribe(leader, replies, old)).toEqual({ endpoint: old.endpoint });
      expect(settings.puts).toHaveLength(1);
      const rekeyed = { ...old, keys: { ...old.keys, auth: Buffer.alloc(16, 3).toString("base64url") } };
      expect(await subscribe(leader, replies, { ...rekeyed, label: "Chrome · Linux" })).toEqual({
        endpoint: old.endpoint,
      });
      expect(settings.puts).toHaveLength(2);
      expect(settings.subscriptions()).toEqual([{ ...rekeyed, label: "Chrome · Linux" }]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a re-key keeps the held date, and the held label unless the request names one", async () => {
    const relay = startTestRelay(TOKEN);
    const held = { ...sub("one"), label: "Safari · iOS", addedAt: 123 };
    const settings = await heldSettings([held]);
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    try {
      leader.lead(1);
      await leader.settled();
      const keys = { ...held.keys, auth: Buffer.alloc(16, 3).toString("base64url") };
      await pollUntil(async () => {
        const answer = await subscribe(leader, replies, { endpoint: held.endpoint, keys });
        return isRecord(answer) && answer["endpoint"] === held.endpoint;
      }, "the re-key to land");
      expect(settings.subscriptions()).toEqual([{ ...held, keys }]);
      const more = { ...held.keys, auth: Buffer.alloc(16, 4).toString("base64url") };
      expect(
        await subscribe(leader, replies, { endpoint: held.endpoint, keys: more, label: "Chrome · Linux" }),
      ).toEqual({
        endpoint: held.endpoint,
      });
      expect(settings.subscriptions()).toEqual([
        { endpoint: held.endpoint, keys: more, label: "Chrome · Linux", addedAt: 123 },
      ]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("the seventeenth distinct endpoint is subscriptions_full, and one already held still answers", async () => {
    const relay = startTestRelay(TOKEN);
    const held = Array.from({ length: PUSH_MAX_SUBSCRIPTIONS }, (_, i) => sub(`held-${i}`));
    const settings = await heldSettings(held);
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    try {
      leader.lead(1);
      await leader.settled();
      await pollUntil(async () => {
        const answer = await subscribe(leader, replies, sub("extra"));
        return !(isRecord(answer) && answer["code"] === "not_ready");
      }, "the settings to load");
      expect(await subscribe(leader, replies, sub("extra"))).toMatchObject({ ok: false, code: "subscriptions_full" });
      expect(await subscribe(leader, replies, held[3])).toEqual({ endpoint: held[3]?.endpoint });
      expect(settings.puts).toEqual([]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a malformed request, a host off the allowlist and a daemon's request are not subscriptions", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = await heldSettings();
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    try {
      leader.lead(1);
      await leader.settled();
      for (const bad of [
        sub("x", "example.com"),
        { endpoint: sub("x").endpoint },
        { ...sub("x"), label: "" },
        { ...sub("x"), label: "x".repeat(65) },
        "https://fcm.googleapis.com/x",
        null,
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- each refusal answers its own request
        expect(await subscribe(leader, replies, bad)).toMatchObject({ ok: false, code: "invalid_request" });
      }
      leader.deliver(await appRequest("push-subscribe", sub("x"), "remote"));
      await Bun.sleep(100);
      expect(replies.size).toBe(0);
      expect(settings.puts).toEqual([]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a refused push-subscribe is audited under the code its reply carries", async () => {
    const lost = async (code: "version_conflict" | "store_full"): Promise<SettingsWrite> => ({ ok: false, code });
    const cases: readonly { readonly code: string; readonly wrap: (inner: SettingsStore) => SettingsStore }[] = [
      { code: "internal_error", wrap: (inner) => ({ ...inner, put: () => lost("store_full") }) },
      { code: "conflict", wrap: (inner) => ({ ...inner, put: () => lost("version_conflict") }) },
      {
        // A conflict whose re-read finds the record gone: the holder gives up on it.
        code: "settings_unavailable",
        wrap: (inner) => {
          let reads = 0;
          return {
            put: () => lost("version_conflict"),
            get: () => (reads++ === 0 ? inner.get() : Promise.resolve(null)),
          };
        },
      },
    ];
    for (const { code, wrap } of cases) {
      const relay = startTestRelay(TOKEN);
      // oxlint-disable-next-line no-await-in-loop -- one term per case
      const settings = await heldSettings();
      const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, wrap(settings.store));
      // oxlint-disable-next-line no-await-in-loop -- one term per case
      const lines = await captureLog(async () => {
        try {
          leader.lead(1);
          await leader.settled();
          await pollUntil(async () => {
            const answer = await subscribe(leader, replies, sub("x"));
            return isRecord(answer) && answer["code"] === code;
          }, `the ${code} answer`);
        } finally {
          leader.stop();
          relay.stop();
        }
      });
      const audit = lines.filter((line) => line.includes("op=push-subscribe"));
      expect(audit.length).toBeGreaterThan(0);
      for (const line of audit) expect(line).toEndWith(`refused code=${code}`);
    }
  });

  test("a term whose settings are unreadable answers settings_unavailable, and one that has not loaded answers not_ready", async () => {
    const relay = startTestRelay(TOKEN);
    const unreadable: SettingsStore = {
      get: () => Promise.resolve({ version: 3, reason: "unopenable" }),
      put: () => Promise.reject(new Error("must not write")),
    };
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, unreadable);
    try {
      leader.lead(1);
      await leader.settled();
      await pollUntil(async () => {
        const answer = await subscribe(leader, replies, sub("x"));
        return isRecord(answer) && answer["code"] === "settings_unavailable";
      }, "the term to give up on its settings");
    } finally {
      leader.stop();
      relay.stop();
    }
    const slowRelay = startTestRelay(TOKEN);
    const slow = leaderOver(
      slowRelay,
      new MemoryQueueStore(),
      undefined,
      undefined,
      // Never answers: the holder stays pending, as the term does until its first read lands.
      {
        get: () => Promise.withResolvers<SettingsRead>().promise,
        put: () => Promise.reject(new Error("must not write")),
      },
    );
    try {
      slow.leader.lead(1);
      await slow.leader.settled();
      expect(await subscribe(slow.leader, slow.replies, sub("x"))).toMatchObject({ ok: false, code: "not_ready" });
    } finally {
      slow.leader.stop();
      slowRelay.stop();
    }
  });

  const unsubscribe = async (
    leader: Leader,
    replies: AsyncQueue<{ readonly to: string; readonly response: Plain }>,
    payload: unknown,
  ): Promise<unknown> => {
    leader.deliver(await appRequest("push-unsubscribe", payload));
    return (await replies.next()).response.payload;
  };

  test("push-unsubscribe removes a held endpoint, keeps the others, and audits the request id only", async () => {
    const relay = startTestRelay(TOKEN);
    const kept = { label: "Firefox · Linux", addedAt: 5 };
    const settings = await heldSettings([sub("one"), sub("two"), { ...sub("three"), ...kept }]);
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        // Settings load beside takeover, and `not_ready` is neither applied nor audited: the first other answer is the request.
        let answer: unknown;
        await pollUntil(async () => {
          answer = await unsubscribe(leader, replies, { endpoint: sub("two").endpoint });
          return !(isRecord(answer) && answer["code"] === "not_ready");
        }, "the settings to load");
        expect(answer).toEqual({ endpoint: sub("two").endpoint });
        expect(settings.subscriptions()).toEqual([sub("one"), { ...sub("three"), ...kept }]);
        expect(settings.puts).toHaveLength(1);
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audit = lines.filter((line) => line.includes("op=push-unsubscribe"));
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatch(/audit queue origin=relay op=push-unsubscribe id="?[\w-]+"? ok$/u);
    expect(lines.some((line) => line.includes("fcm.googleapis.com") || line.includes("/fcm/send/"))).toBe(false);
  });

  test("an endpoint the record does not hold answers its endpoint and writes nothing; a malformed one is invalid_request", async () => {
    const relay = startTestRelay(TOKEN);
    const settings = await heldSettings([sub("one")]);
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, settings.store);
    try {
      leader.lead(1);
      await leader.settled();
      const gone = sub("gone").endpoint;
      await pollUntil(async () => {
        const answer = await unsubscribe(leader, replies, { endpoint: gone });
        return isRecord(answer) && answer["endpoint"] === gone;
      }, "the settings to load");
      expect(settings.puts).toEqual([]);
      for (const bad of [
        { endpoint: sub("x", "example.com").endpoint },
        { endpoint: `${sub("x").endpoint}${"e".repeat(1024)}` },
        { endpoint: 7 },
        sub("one").endpoint,
        null,
      ]) {
        // oxlint-disable-next-line no-await-in-loop -- each refusal answers its own request
        expect(await unsubscribe(leader, replies, bad)).toMatchObject({ ok: false, code: "invalid_request" });
      }
      // A daemon's request is an event, never an unsubscribe.
      leader.deliver(await appRequest("push-unsubscribe", { endpoint: sub("one").endpoint }, "remote"));
      await Bun.sleep(100);
      expect(replies.size).toBe(0);
      expect(settings.puts).toEqual([]);
      expect(settings.subscriptions()).toEqual([sub("one")]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a refused push-unsubscribe answers as push-subscribe's would, audited under its reply's code", async () => {
    const lost = async (code: "version_conflict" | "store_full"): Promise<SettingsWrite> => ({ ok: false, code });
    const cases: readonly { readonly code: string; readonly wrap: (inner: SettingsStore) => SettingsStore }[] = [
      { code: "internal_error", wrap: (inner) => ({ ...inner, put: () => lost("store_full") }) },
      { code: "conflict", wrap: (inner) => ({ ...inner, put: () => lost("version_conflict") }) },
      {
        code: "settings_unavailable",
        wrap: (inner) => {
          let reads = 0;
          return {
            put: () => lost("version_conflict"),
            get: () => (reads++ === 0 ? inner.get() : Promise.resolve(null)),
          };
        },
      },
      {
        code: "settings_unavailable",
        wrap: () => ({
          get: () => Promise.resolve({ version: 3, reason: "unopenable" }),
          put: () => Promise.reject(new Error("must not write")),
        }),
      },
    ];
    for (const { code, wrap } of cases) {
      const relay = startTestRelay(TOKEN);
      // oxlint-disable-next-line no-await-in-loop -- one term per case
      const settings = await heldSettings([sub("held")]);
      const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, wrap(settings.store));
      // oxlint-disable-next-line no-await-in-loop -- one term per case
      const lines = await captureLog(async () => {
        try {
          leader.lead(1);
          await leader.settled();
          // `not_ready` is unaudited, so the first answer past it is the one request whose line is counted below.
          let answer: unknown;
          await pollUntil(async () => {
            answer = await unsubscribe(leader, replies, { endpoint: sub("held").endpoint });
            return !(isRecord(answer) && answer["code"] === "not_ready");
          }, "the settings to load");
          expect(answer).toMatchObject({ ok: false, code });
        } finally {
          leader.stop();
          relay.stop();
        }
      });
      const audit = lines.filter((line) => line.includes("op=push-unsubscribe"));
      expect(audit).toHaveLength(1);
      expect(audit[0]).toEndWith(`refused code=${code}`);
      expect(lines.some((line) => line.includes("/fcm/send/"))).toBe(false);
    }

    const slowRelay = startTestRelay(TOKEN);
    const slow = leaderOver(slowRelay, new MemoryQueueStore(), undefined, undefined, {
      get: () => Promise.withResolvers<SettingsRead>().promise,
      put: () => Promise.reject(new Error("must not write")),
    });
    try {
      slow.leader.lead(1);
      await slow.leader.settled();
      expect(await unsubscribe(slow.leader, slow.replies, { endpoint: sub("x").endpoint })).toMatchObject({
        ok: false,
        code: "not_ready",
      });
    } finally {
      slow.leader.stop();
      slowRelay.stop();
    }
  });

  test("an alert raised while the settings are still being read is pushed once they load, not lost", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const settings = await heldSettings([sub("live")]);
    const gate = Promise.withResolvers<void>();
    const slow: SettingsStore = {
      get: async () => {
        await gate.promise;
        return settings.store.get();
      },
      put: settings.store.put,
    };
    const store = new MemoryQueueStore();
    await store.put("stuck", 0, task("stuck", { state: "needs-input", needsInputSince: 1 }));
    const { leader } = leaderOver(relay, store, 40, undefined, slow, (input, init) =>
      fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1)), init),
    );
    try {
      leader.lead(1);
      await leader.settled();
      // The alert is raised once the escalation lands; nothing can be sent yet, and nothing is.
      await pollUntil(async () => (await store.list()).some((t) => t.body?.escalated === true), "the escalation");
      expect(push.requests()).toEqual([]);
      gate.resolve();
      await push.waitForRequests(1);
    } finally {
      gate.resolve();
      leader.stop();
      relay.stop();
      await push.stop();
    }
  });

  test("a term that ends while its settings are still being read pushes nothing once they land", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const settings = await heldSettings([sub("live")]);
    const gate = Promise.withResolvers<void>();
    const slow: SettingsStore = {
      get: async () => {
        await gate.promise;
        return settings.store.get();
      },
      put: settings.store.put,
    };
    const store = new MemoryQueueStore();
    await store.put("stuck", 0, task("stuck", { state: "needs-input", needsInputSince: 1 }));
    const { leader } = leaderOver(relay, store, 40, undefined, slow, (input, init) =>
      fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1)), init),
    );
    try {
      leader.lead(1);
      await leader.settled();
      await pollUntil(async () => (await store.list()).some((t) => t.body?.escalated === true), "the escalation");
      leader.follow("the relay nominated another daemon");
      gate.resolve();
      // A non-event cannot be polled: the parked alert would have been sent as the read landed.
      await Bun.sleep(150);
      expect(push.requests()).toEqual([]);
    } finally {
      gate.resolve();
      leader.stop();
      relay.stop();
      await push.stop();
    }
  });

  test("a pr-blocked scheduler alert is pushed as ids and its reason only: no head, URL or message", () => {
    const alert = {
      kind: "pr-blocked",
      taskId: "t-1",
      reason: "checks",
      head: "0".repeat(40),
      message: 'pr blocked: task="t-1" reason=checks',
    } as const;
    const push = alertToPush(alert, 77);
    expect(push).toEqual({ v: 1, kind: "pr-blocked", at: 77, taskId: "t-1", reason: "checks" });
    expect(Object.keys(push).toSorted()).toEqual(["at", "kind", "reason", "taskId", "v"]);
    expect(parsePushAlert(JSON.parse(JSON.stringify(push)))).toEqual(push);
  });

  test("the quota-exhausted and pass-refused alerts map to payloads of ids and state, never the message or the code", () => {
    const exhausted = { kind: "quota-exhausted", taskId: "t-1", window: "5h", message: "m account=x" } as const;
    const bare = alertToPush(exhausted, 5);
    expect(bare).toEqual({ v: 1, kind: "quota-exhausted", at: 5, taskId: "t-1", window: "5h" });
    const dirty = alertToPush({ ...exhausted, reason: "dirty" }, 5);
    expect(dirty).toEqual({ v: 1, kind: "quota-exhausted", at: 5, taskId: "t-1", window: "5h", reason: "dirty" });
    const refused = alertToPush({ kind: "pass-refused", taskId: "t-1", code: "push_failed", message: "m" }, 6);
    expect(refused).toEqual({ v: 1, kind: "pass-refused", at: 6, taskId: "t-1" });
    for (const push of [bare, dirty, refused]) {
      expect(parsePushAlert(JSON.parse(JSON.stringify(push)))).toEqual(push);
    }
  });

  test("a blocked PR read by the poller is alerted once, logged by ids and reason, and pushed", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const push = startPushEndpoint();
    const settings = await heldSettings([sub("live")]);
    const store = new MemoryQueueStore();
    const url = "https://github.com/acme/app/pull/7";
    await store.put("pr1", 0, task("pr1", { state: "awaiting-merge", prUrl: url, endedAt: Date.now() }));
    const gh = await ghStub.fresh();
    // One body answers both runs: the merge read's `p0` and the blocked-state read's `b0`.
    await gh.setReply(
      JSON.stringify({
        data: {
          p0: {
            defaultBranchRef: { name: "main" },
            pullRequest: { state: "OPEN", isDraft: false, merged: false, baseRefName: "main", commits: { nodes: [] } },
          },
          b0: {
            pullRequest: {
              mergeStateStatus: "DIRTY",
              isInMergeQueue: false,
              autoMergeRequest: null,
              reviewRequests: { totalCount: 0 },
              commits: { nodes: [{ commit: { oid: "a".repeat(40), statusCheckRollup: null } }] },
            },
          },
        },
      }),
      0,
    );
    const { leader } = leaderOver(
      relay,
      store,
      undefined,
      { gh: ghStub.path, intervalMs: 50 },
      settings.store,
      (input, init) => fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1) ?? ""), init),
    );
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await push.waitForRequests(1);
        await pollUntil(async () => (await store.get("pr1"))?.body?.prAlert?.reason === "conflict", "the stamp");
        // The same reading each poll: a non-event cannot be polled for, so several intervals, and still one push.
        await Bun.sleep(300);
        expect(push.requests()).toHaveLength(1);
      } finally {
        leader.stop();
        relay.stop();
        await push.stop();
      }
    });
    expect(lines.filter((line) => line.includes("pr blocked: task="))).toHaveLength(1);
    expect(lines.join("\n")).not.toContain(url);
  });

  test("an alert is pushed to every subscription, beside its log line, and a pruned endpoint leaves the record", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const gone = startPushEndpoint();
    gone.respondWith(410);
    const live = sub("live");
    const settings = await heldSettings([sub("gone"), live]);
    // Stuck for hours under any threshold: the first pass escalates it.
    const store = new MemoryQueueStore();
    await store.put("stuck", 0, task("stuck", { state: "needs-input", needsInputSince: 1 }));
    const { leader } = leaderOver(relay, store, 40, undefined, settings.store, (input, init) => {
      const id = new URL(String(input)).pathname.split("/").at(-1) ?? "";
      return fetch((id === "gone" ? gone : push).endpoint(id), init);
    });
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await push.waitForRequests(1);
        await gone.waitForRequests(1);
        await pollUntil(() => settings.subscriptions()?.length === 1, "the 410's prune");
      } finally {
        leader.stop();
        relay.stop();
        await push.stop();
        await gone.stop();
      }
    });
    expect(settings.subscriptions()).toEqual([live]);
    expect(push.requests().map((request) => request.path)).toEqual(["/push/live"]);
    expect(lines.some((line) => line.includes("needs input: task="))).toBe(true);
    expect(lines.some((line) => line.includes("pruned a subscription host=fcm.googleapis.com status=410"))).toBe(true);
    expect(lines.some((line) => line.includes("/fcm/send/") || line.includes("vapid t="))).toBe(false);
  });

  test("a stuck flag alert maps to ids and its reason only: no note, no message", () => {
    expect(alertToPush({ kind: "flag", taskId: "t-1", reason: "stuck", message: "m NOTE-SENTINEL" }, 6)).toEqual({
      v: 1,
      kind: "flag",
      at: 6,
      taskId: "t-1",
      reason: "stuck",
    });
  });

  test("a custodian event lands from the placed machine and pushes once; failing pushes under the sealer's id; the note is never in a log line", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const settings = await heldSettings([sub("live")]);
    const store = new MemoryQueueStore();
    // Finished: a session outlives its task's `done`, and a flag is taken all the same.
    await store.put("t-1", 0, task("t-1", { state: "done", assignment: { deviceId: "a", ...target, pane: "%1" } }));
    const seat: RegistryView = {
      deviceId: "arch",
      info: await seal(
        key,
        { to: APP_ID, from: "arch" },
        {
          id: crypto.randomUUID(),
          ts: Date.now(),
          op: "machine-info",
          payload: { archivist: true, name: "archive-box", platform: "linux" },
        },
      ),
      lastSeen: Date.now(),
      connected: true,
      archivist: true,
    };
    relay.setRegistry([await routableEntry("a"), seat]);
    let clock = Date.now();
    const { leader } = leaderOver(
      relay,
      store,
      undefined,
      undefined,
      settings.store,
      (input, init) => fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1) ?? ""), init),
      undefined,
      undefined,
      () => clock,
    );
    const flag = { kind: "flag", taskId: "t-1", reason: "stuck", note: "NOTE-SENTINEL", at: 1 } as const;
    const lines = await captureLog(async () => {
      try {
        // No term yet: dropped, said so, and answered false so the sender keeps what it meant to send.
        expect(await leader.onCustodianEvent(flag, "a")).toBe(false);
        leader.lead(1);
        await leader.settled();
        // The registry reaches the term's leg after takeover; the `failing` below reads it.
        await pollUntil(
          () => leader.onCustodianEvent({ kind: "unflag", taskId: "none", at: 0 }, "a"),
          "a running term",
        );
        // Another machine's flag moves nothing.
        expect(await leader.onCustodianEvent(flag, "b")).toBe(true);
        // Taken once the write landed: the record holds it when the answer comes.
        expect(await leader.onCustodianEvent(flag, "a")).toBe(true);
        expect((await store.get("t-1"))?.body?.flag?.reason).toBe("stuck");
        await pollUntil(async () => (await store.get("t-1"))?.body?.flag?.reason === "stuck", "the flag on the record");
        await push.waitForRequests(1);
        // The same flag again, as the daemon resends it: nothing new written, nothing pushed.
        expect(await leader.onCustodianEvent(flag, "a")).toBe(true);
        await Bun.sleep(150);
        expect(push.requests()).toHaveLength(1);
        // A sealer that is no registered machine, and the archivist seat, are taken and pushed for nothing.
        expect(await leader.onCustodianEvent({ kind: "failing", at: 2 }, "stranger")).toBe(true);
        expect(await leader.onCustodianEvent({ kind: "failing", at: 2 }, "arch")).toBe(true);
        expect(await leader.onCustodianEvent({ kind: "failing", at: 2 }, "a")).toBe(true);
        await push.waitForRequests(2);
        // A second within the gap is a replay or a bug: taken, not pushed. Past it, the next run's is pushed.
        expect(await leader.onCustodianEvent({ kind: "failing", at: 3 }, "a")).toBe(true);
        await Bun.sleep(150);
        expect(push.requests()).toHaveLength(2);
        clock += 31 * 60_000;
        expect(await leader.onCustodianEvent({ kind: "failing", at: 4 }, "a")).toBe(true);
        await push.waitForRequests(3);
        expect(await leader.onCustodianEvent({ kind: "unflag", taskId: "t-1", at: 3 }, "a")).toBe(true);
        expect((await store.get("t-1"))?.body?.flag).toBeUndefined();
      } finally {
        leader.stop();
        relay.stop();
        await push.stop();
      }
    });
    expect(lines.some((line) => line.includes("custodian-event kind=flag") && line.includes("dropped"))).toBe(true);
    // One write line, one alert line, one unflag line: the resend and the other machine's flag wrote nothing.
    expect(lines.filter((line) => line.includes('reason=stuck from="a"'))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("scheduler: flag: task="))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("unflag: task="))).toHaveLength(1);
    expect(lines.some((line) => line.includes('custodian failing: device="a"'))).toBe(true);
    expect(lines.join("\n")).not.toContain("NOTE-SENTINEL");
  });

  test("a failing before the registry's first push is held for the sender and logged; with no push channel it is taken and logged as not pushed", async () => {
    const relay = startTestRelay(TOKEN);
    const { leader } = leaderOver(relay);
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await pollUntil(
          () => leader.onCustodianEvent({ kind: "unflag", taskId: "none", at: 0 }, "a"),
          "a running term",
        );
        // Nothing is known yet, which is not "not a registered machine": the sender tries again.
        expect(await leader.onCustodianEvent({ kind: "failing", at: 1 }, "a")).toBe(false);
        relay.setRegistry([await routableEntry("a")]);
        // No settings, so no push sender: nothing to hold the event for, and no stamp to suppress a later one.
        await pollUntil(async () => await leader.onCustodianEvent({ kind: "failing", at: 2 }, "a"), "the registry");
        expect(await leader.onCustodianEvent({ kind: "failing", at: 3 }, "a")).toBe(true);
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    expect(lines.some((line) => line.includes("kind=failing") && line.includes("held — no registry yet"))).toBe(true);
    expect(lines.some((line) => line.includes("kind=failing") && line.includes("not pushed"))).toBe(true);
    expect(lines.some((line) => line.includes("one was pushed within 30 minutes"))).toBe(false);
  });

  test("a flag is taken once its write resolved: a store fault answers false, and the record is as it was", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    await store.put(
      "t-1",
      0,
      task("t-1", {
        state: "done",
        assignment: { deviceId: "a", ...target, pane: "%1" },
        flag: { reason: "stuck", at: 1 },
      }),
    );
    let down = false;
    const faulty: QueueStore = {
      list: () => store.list(),
      get: (id) => store.get(id),
      put: (id, version, body) => (down ? Promise.reject(new Error("store down")) : store.put(id, version, body)),
      delete: (id, version) => store.delete(id, version),
      getPause: () => store.getPause(),
      putPause: (version, holds) => store.putPause(version, holds),
      getLimits: () => store.getLimits(),
      putLimits: (version, limits) => store.putLimits(version, limits),
    };
    const { leader } = leaderOver(relay, faulty);
    await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await pollUntil(
          () => leader.onCustodianEvent({ kind: "unflag", taskId: "none", at: 0 }, "a"),
          "a running term",
        );
        down = true;
        expect(await leader.onCustodianEvent({ kind: "unflag", taskId: "t-1", at: 2 }, "a")).toBe(false);
        expect((await store.get("t-1"))?.body?.flag?.reason).toBe("stuck");
        down = false;
        expect(await leader.onCustodianEvent({ kind: "unflag", taskId: "t-1", at: 3 }, "a")).toBe(true);
        expect((await store.get("t-1"))?.body?.flag).toBeUndefined();
      } finally {
        leader.stop();
        relay.stop();
      }
    });
  });
});

describe("leader disk alerts", () => {
  const sub: WebPushSubscription = {
    endpoint: "https://fcm.googleapis.com/fcm/send/live",
    keys: {
      p256dh: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
      auth: "BTBZMqHH6r4Tts7J_aSIgg",
    },
  };

  /** The record in memory, with the relay's version rule. */
  const heldSettings = async () => {
    let held: SettingsRead = {
      version: 1,
      record: { version: 1, vapid: await generateVapidKeys(), subscriptions: [sub] },
    };
    let gets = 0;
    const store: SettingsStore = {
      get: async () => {
        gets += 1;
        return held;
      },
      put: async (at, record) => {
        if (held === null || held.version !== at) return { ok: false, code: "version_conflict" };
        held = { version: at + 1, record: { ...record, version: at + 1 } };
        return { ok: true, version: at + 1 };
      },
    };
    return {
      store,
      gets: () => gets,
      diskAlerts: () => held?.record?.diskAlerts,
      authAlerts: () => held?.record?.authAlerts,
      archivistSilence: () => held?.record?.archivistSilence,
    };
  };

  test("a nearly full disk is pushed once and recorded; a later term repeats nothing, and recovery re-arms it", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const settings = await heldSettings();
    relay.setRegistry([await routableEntry("b", true, { disk: 95 })]);
    const { leader } = leaderOver(relay, new MemoryQueueStore(), 40, undefined, settings.store, (input, init) =>
      fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1) ?? ""), init),
    );
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await push.waitForRequests(1);
        await pollUntil(() => settings.diskAlerts()?.length === 1, "the alerted machine on the record");
        expect(settings.diskAlerts()?.map((e) => e.deviceId)).toEqual(["b"]);

        // A new term reads the record, so the same full disk is not news.
        leader.lead(2);
        await pollUntil(() => leader.term() === 2, "the second term");
        await leader.settled();
        // The term's own settings load is what its disk check follows; without it the sleep below proves nothing.
        await pollUntil(() => settings.gets() >= 2, "the second term's settings load");
        await Bun.sleep(300);
        expect(push.requests()).toHaveLength(1);

        relay.setRegistry([await routableEntry("b", true, { disk: 50 })]);
        await pollUntil(() => (settings.diskAlerts() ?? []).length === 0, "the recovery");
        relay.setRegistry([await routableEntry("b", true, { disk: 96 })]);
        await push.waitForRequests(2);
      } finally {
        leader.stop();
        relay.stop();
        await push.stop();
      }
    });
    expect(lines.filter((line) => line.includes("disk nearly full: device="))).toHaveLength(2);
  });
  test("a lapsed login is pushed once and recorded; a later term repeats nothing, and recovery logs restored", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const settings = await heldSettings();
    const entry = async (reading: Partial<MachineStatus>) =>
      routableEntry("b", true, reading, [CAPABILITIES.authHealth]);
    relay.setRegistry([await entry({ ax: [0] })]);
    const { leader } = leaderOver(relay, new MemoryQueueStore(), 40, undefined, settings.store, (input, init) =>
      fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1) ?? ""), init),
    );
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await push.waitForRequests(1);
        await pollUntil(() => settings.authAlerts()?.length === 1, "the alerted exclave on the record");
        expect(settings.authAlerts()).toMatchObject([{ deviceId: "b", exclave: "default", state: "expired" }]);

        // A new term reads the record, so the same lapse is not news.
        leader.lead(2);
        await pollUntil(() => leader.term() === 2, "the second term");
        await leader.settled();
        await pollUntil(() => settings.gets() >= 2, "the second term's settings load");
        await Bun.sleep(300);
        expect(push.requests()).toHaveLength(1);

        relay.setRegistry([await entry({})]);
        await pollUntil(() => (settings.authAlerts() ?? []).length === 0, "the recovery");
      } finally {
        leader.stop();
        relay.stop();
        await push.stop();
      }
    });
    expect(lines.filter((line) => line.includes("scheduler: login expired: device="))).toHaveLength(1);
    expect(lines.filter((line) => line.includes("scheduler: login restored: device="))).toHaveLength(1);
  });
  test("an archivist absent past 24 h is pushed once and recorded; a later term repeats nothing", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const settings = await heldSettings();
    const lastSeen = Date.now() - 25 * 60 * 60 * 1000;
    const seat: RegistryView = {
      deviceId: "arch",
      info: await seal(
        key,
        { to: APP_ID, from: "arch" },
        {
          id: crypto.randomUUID(),
          ts: Date.now(),
          op: "machine-info",
          payload: { archivist: true, name: "archive-box", platform: "linux" },
        },
      ),
      lastSeen,
      connected: false,
      archivist: true,
    };
    relay.setRegistry([await routableEntry("b"), seat]);
    const { leader } = leaderOver(relay, new MemoryQueueStore(), 40, undefined, settings.store, (input, init) =>
      fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1) ?? ""), init),
    );
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        await push.waitForRequests(1);
        await pollUntil(() => settings.archivistSilence() !== undefined, "the silence on the record");
        expect(settings.archivistSilence()).toEqual({ state: "alerted", since: lastSeen });

        leader.lead(2);
        await pollUntil(() => leader.term() === 2, "the second term");
        await leader.settled();
        await pollUntil(() => settings.gets() >= 2, "the second term's settings load");
        await Bun.sleep(300);
        expect(push.requests()).toHaveLength(1);
      } finally {
        leader.stop();
        relay.stop();
        await push.stop();
      }
    });
    expect(lines.filter((line) => line.includes("scheduler: archivist silent: since="))).toHaveLength(1);
  });

  test("a registry push that changes only the archivist re-checks the alerts, with no tick to do it", async () => {
    const relay = startTestRelay(TOKEN);
    const push = startPushEndpoint();
    const settings = await heldSettings();
    const clock = { now: Date.now() };
    const seatEntry = async (connected: boolean, lastSeen: number): Promise<RegistryView> => ({
      deviceId: "arch",
      info: await seal(
        key,
        { to: APP_ID, from: "arch" },
        {
          id: crypto.randomUUID(),
          ts: Date.now(),
          op: "machine-info",
          payload: { archivist: true, name: "archive-box", platform: "linux" },
        },
      ),
      lastSeen,
      connected,
      archivist: true,
    });
    const machine = await routableEntry("b");
    relay.setRegistry([machine, await seatEntry(true, clock.now)]);
    // A tick interval no test waits out: only a registry push can run the check.
    const { leader } = leaderOver(
      relay,
      new MemoryQueueStore(),
      600_000,
      undefined,
      settings.store,
      (input, init) => fetch(push.endpoint(new URL(String(input)).pathname.split("/").at(-1) ?? ""), init),
      undefined,
      undefined,
      () => clock.now,
    );
    try {
      leader.lead(1);
      await leader.settled();
      await pollUntil(() => settings.archivistSilence()?.state === "present", "the seat recorded present");

      clock.now += 60 * 60 * 1000;
      relay.setRegistry([machine, await seatEntry(false, clock.now)]);
      await pollUntil(() => settings.archivistSilence()?.state === "absent", "the absence from the push alone");

      clock.now += 25 * 60 * 60 * 1000;
      relay.setRegistry([machine, await seatEntry(false, clock.now - 1)]);
      await push.waitForRequests(1);
      expect(settings.archivistSilence()?.state).toBe("alerted");
    } finally {
      leader.stop();
      relay.stop();
      await push.stop();
    }
  });
});

describe("leader lifecycle", () => {
  // Fake timers from before the leader exists, so every timer it or its leg
  // arms is one the clock below can fire and `getTimerCount` can see. Waits
  // are on socket events, never `Bun.sleep`, which the fake clock never wakes.
  test("the leg outlives LazyRelay's idle window with no calls, and nothing of it survives follow", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    jest.useFakeTimers();
    const baseline = jest.getTimerCount();
    const { leader, legs } = leaderOver(relay);
    try {
      leader.lead(1);
      expect(await relay.appEvents.next()).toBe("open");
      await leader.settled();

      jest.advanceTimersByTime(IDLE_MS + 60_000);
      // Still the same socket, both ways: a request leaves under the term and its
      // refusal comes back. A leg the window had hung up would refuse to send at all.
      const leg = legs[0];
      if (leg === undefined) throw new Error("no leg was built");
      const asked = leg.request("ghost", "sessions", {});
      const sent = await nextRequest(relay);
      expect(sent.term).toBe(1);
      expect(sent.env.from).toBe(SCHEDULER_ID);
      relay.sendToApps({ t: "undeliverable", to: "ghost", iv: sent.env.iv, code: "offline" });
      const refused = await asked.catch((err: unknown) => err);
      expect(refused).toBeInstanceOf(RequestFailure);
      expect(refused).toMatchObject({ reason: "offline" });
      expect(relay.appConnectionCount()).toBe(1);
      expect(relay.openAppCount()).toBe(1);

      leader.follow("test");
      expect(await relay.appEvents.next()).toBe("close");
      expect(leader.term()).toBeNull();
      expect(jest.getTimerCount()).toBe(baseline);
    } finally {
      leader.stop();
      jest.useRealTimers();
      relay.stop();
    }
  });

  test("promote → demote → promote, and a new term over a live one, leak nothing", async () => {
    const relay = startTestRelay(TOKEN);
    jest.useFakeTimers();
    const baseline = jest.getTimerCount();
    const { leader } = leaderOver(relay);
    try {
      leader.lead(1);
      expect(await relay.appEvents.next()).toBe("open");
      await leader.settled();
      leader.follow("test");
      expect(await relay.appEvents.next()).toBe("close");
      expect(jest.getTimerCount()).toBe(baseline);

      leader.lead(2);
      expect(await relay.appEvents.next()).toBe("open");
      await leader.settled();
      leader.lead(2);
      // A repeat of the running term is no new term.
      expect(relay.appConnectionCount()).toBe(2);

      // The relay re-nominated this daemon on a new socket: the old term's leg goes, the new term's comes.
      leader.lead(3);
      const swap = [await relay.appEvents.next(), await relay.appEvents.next()];
      expect(swap.toSorted()).toEqual(["close", "open"]);
      await leader.settled();
      expect(leader.term()).toBe(3);
      expect(relay.openAppCount()).toBe(1);

      leader.stop();
      expect(await relay.appEvents.next()).toBe("close");
      expect(relay.openAppCount()).toBe(0);
      expect(relay.appConnectionCount()).toBe(3);
      expect(jest.getTimerCount()).toBe(baseline);
      // Stopped is final: a lead after it builds nothing.
      leader.lead(4);
      expect(leader.term()).toBeNull();
      expect(jest.getTimerCount()).toBe(baseline);
    } finally {
      leader.stop();
      jest.useRealTimers();
      relay.stop();
    }
  });

  test("a not_leader answer during takeover ends the term, and nothing is dispatched or written", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const now = Date.now();
    // Expired: were the term to survive, the release would write and the re-route dispatch.
    const reservation = { deviceId: "remote", ...target, expiresAt: now - 1 };
    await store.put("t1", 0, task("t1", { state: "reserved", reservation }));
    const { leader } = leaderOver(relay, store);
    try {
      // The relay moved on to term 2 while this daemon still holds term 1.
      relay.schedulerTerm = 2;
      leader.lead(1);
      const asked = await nextRequest(relay);
      expect(asked.term).toBe(1);
      await pollUntil(() => relay.openAppCount() === 0, "the term's leg closing");
      expect(leader.term()).toBeNull();
      await leader.settled();
      expect(await store.get("t1")).toMatchObject({ version: 1, body: { state: "reserved" } });
      // Nothing after the refused sessions call: the term ended before it could act on it.
      await Bun.sleep(100);
      expect(relay.appFrames.size).toBe(0);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a takeover that fails is retried, not left holding the role with nothing running", async () => {
    const relay = startTestRelay(TOKEN);
    const inner = new MemoryQueueStore();
    let lists = 0;
    // The store is the external boundary here: M3's is the relay's, and a read can fail.
    const flaky: QueueStore = {
      list: async () => {
        lists += 1;
        if (lists === 1) throw new Error("store unavailable");
        return inner.list();
      },
      get: (id) => inner.get(id),
      put: (id, version, body) => inner.put(id, version, body),
      delete: (id, version) => inner.delete(id, version),
      getPause: () => inner.getPause(),
      putPause: (version, holds) => inner.putPause(version, holds),
      getLimits: () => inner.getLimits(),
      putLimits: (version, limits) => inner.putLimits(version, limits),
    };
    const { leader } = leaderOver(relay, flaky, 50);
    try {
      leader.lead(1);
      await pollUntil(() => lists >= 2, "a second takeover attempt");
      await leader.settled();
      expect(leader.term()).toBe(1);
      expect(relay.openAppCount()).toBe(1);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a reply for no running term is not taken, and no leg is built for it", async () => {
    const relay = startTestRelay(TOKEN);
    const { leader, legs } = leaderOver(relay);
    try {
      const env = await seal(
        key,
        { to: SCHEDULER_ID, from: "remote" },
        { id: "r", ts: Date.now(), op: "sessions", payload: {} },
      );
      expect(leader.deliver(env)).toBe(false);
      expect(legs).toHaveLength(0);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a rejected leg ends the term and hands the role back; a follow, which the relay sent, does not", async () => {
    const relay = startTestRelay(TOKEN);
    const { leader, resigned } = leaderOver(relay);
    try {
      leader.lead(1);
      expect(await relay.appEvents.next()).toBe("open");
      leader.follow("test");
      expect(await relay.appEvents.next()).toBe("close");
      expect(resigned()).toBe(0);

      relay.rejectApps = true;
      leader.lead(2);
      await pollUntil(() => leader.term() === null, "the rejected term to end");
      expect(resigned()).toBe(1);
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});

describe("leader in the daemon", () => {
  async function startLeaderDaemon(relay: TestRelay, store: QueueStore, overrides: { pingIntervalMs?: number } = {}) {
    const fixture = await makeGitFixture(await mkdtemp(join(base, "fixture-")));
    const config: Config = {
      name: "LeaderBox",
      relayUrl: relay.url,
      bearerToken: TOKEN,
      psk: PSK,
      repoRoots: [fixture.root],
      tmuxSession: "main",
    };
    const daemon = await startDaemon({
      config,
      backend: createBackend(config, { home: join(base, "home"), waitMs: 700 }),
      pingIntervalMs: overrides.pingIntervalMs ?? 60_000,
      // Long enough that a loaded runner's slow pong is not a drop; the tests that want one stop ponging.
      pongTimeoutMs: 2_000,
      baseBackoffMs: 20,
      leader: { store },
    });
    const { deviceId } = await relay.registers.next();
    return { daemon, deviceId };
  }

  test("takeover reconciles against sessions — remote through the relay under the term, self locally — before follow ends it", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    let ended: { remote: unknown; self: unknown } | undefined;
    const lines = await captureLog(async () => {
      const { daemon, deviceId } = await startLeaderDaemon(relay, store);
      try {
        const assigned = { ...target, window: "w1", pane: "%9" };
        await store.put(
          "remote-task",
          0,
          task("remote-task", { state: "running", assignment: { deviceId: "b", ...assigned } }),
        );
        await store.put("self-task", 0, task("self-task", { state: "running", assignment: { deviceId, ...assigned } }));

        relay.lead(deviceId, 4);
        const asked = await nextRequest(relay, 5_000);
        expect(asked.term).toBe(4);
        expect(asked.env).toMatchObject({ to: "b", from: SCHEDULER_ID });
        const request = await open(key, asked.env);
        expect(request.op).toBe("sessions");
        // Answered as `b` would: to the scheduler address, which the relay routes to the leader's daemon socket.
        const payload: SessionsResponse = { sessions: [], at: Date.now() };
        const reply = await seal(
          key,
          { to: SCHEDULER_ID, from: "b" },
          { id: crypto.randomUUID(), ts: Date.now(), op: "sessions", re: request.id, payload },
        );
        relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: reply }));
        await daemon.leader.settled();
        ended = {
          remote: (await store.get("remote-task"))?.body?.state,
          self: (await store.get("self-task"))?.body?.state,
        };

        relay.follow(deviceId);
        await pollUntil(() => relay.openAppCount() === 0, "the leader's leg closing on follow");
        expect(daemon.leader.term()).toBeNull();
      } finally {
        await daemon.stop();
        relay.stop();
      }
    });
    // Both sessions are gone, so both tasks ended while no leader was listening.
    expect(ended).toEqual({ remote: "done", self: "done" });
    expect(lines.some((line) => line.includes('audit request origin=leader op="sessions"'))).toBe(true);
  });

  test("takeover settles a never-confirmed task on its machine's ledger — carried through the relay, and read locally", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const { daemon, deviceId } = await startLeaderDaemon(relay, store);
    try {
      const unconfirmed = (id: string, on: string, reservedAt: number): Promise<unknown> =>
        store.put(id, 0, task(id, { state: "lost", reservedAt, assignment: { deviceId: on, ...target } }));
      await unconfirmed("on-b", "b", Date.now());
      await unconfirmed("on-c", "c", Date.now());
      // Ahead of this daemon's own ledger by more than the skew: ready only if its `ledgerSince` arrives.
      await unconfirmed("on-self", deviceId, Date.now() + REPLAY_WINDOW_MS + 60_000);

      relay.lead(deviceId, 3);
      // `b` proves its ledger predates the reservation; `c` sends a stamp that is no number, which proves nothing.
      const proofs: Record<string, unknown> = { b: Date.now() - 3_600_000, c: "yesterday" };
      for (let i = 0; i < 2; i++) {
        // oxlint-disable-next-line no-await-in-loop -- one request per machine, answered as it comes
        const asked = await nextRequest(relay, 5_000);
        // oxlint-disable-next-line no-await-in-loop -- as above
        const request = await open(key, asked.env);
        const from = asked.env.to;
        const payload = { sessions: [], at: Date.now(), ledgerSince: proofs[from] };
        // oxlint-disable-next-line no-await-in-loop -- as above
        const reply = await seal(
          key,
          { to: SCHEDULER_ID, from },
          { id: crypto.randomUUID(), ts: Date.now(), op: "sessions", re: request.id, payload },
        );
        relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: reply }));
      }
      await daemon.leader.settled();
      expect((await store.get("on-b"))?.body?.state).toBe("ready");
      expect((await store.get("on-c"))?.body).toMatchObject({
        state: "failed",
        failure: { code: "dispatch_unconfirmed" },
      });
      expect((await store.get("on-self"))?.body?.state).toBe("ready");
    } finally {
      await daemon.stop();
      relay.stop();
    }
  });

  test("a session event another daemon sends the scheduler reaches the leader's state, from the machine it names", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const { daemon, deviceId } = await startLeaderDaemon(relay, store);
    try {
      // Mid-dispatch on `b`, its spawn reply lost: only the session's own event can say it ran.
      const reservation = { deviceId: "b", ...target, expiresAt: Date.now() + 60_000 };
      await store.put("t-b", 0, task("t-b", { state: "reserved", reservation }));

      relay.lead(deviceId, 2);
      const asked = await nextRequest(relay, 5_000);
      const request = await open(key, asked.env);
      const none: SessionsResponse = { sessions: [], at: Date.now() };
      const answer = await seal(
        key,
        { to: SCHEDULER_ID, from: "b" },
        { id: crypto.randomUUID(), ts: Date.now(), op: "sessions", re: request.id, payload: none },
      );
      relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: answer }));
      await daemon.leader.settled();
      expect((await store.get("t-b"))?.body?.state).toBe("reserved");

      const event = (from: string, payload: object) =>
        seal(
          key,
          { to: SCHEDULER_ID, from },
          { id: crypto.randomUUID(), ts: Date.now(), op: "session-event", payload },
        );
      const ended = { session: "%3", taskId: "t-b", exclave: "default", state: "ended", at: Date.now() };
      // From a machine the task was not placed on, and with a PR URL that is not https: neither moves it.
      for (const env of [await event("c", ended), await event("b", { ...ended, prUrl: "javascript:x" })]) {
        relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env }));
      }
      // Had either been taken, the task would already be done, and a later `busy` could not move it.
      relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: await event("b", { ...ended, state: "busy" }) }));
      await pollUntil(async () => (await store.get("t-b"))?.body?.state !== "reserved", "the busy event to land");
      expect((await store.get("t-b"))?.body).toMatchObject({
        state: "running",
        assignment: { deviceId: "b", pane: "%3" },
      });

      relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: await event("b", ended) }));
      await pollUntil(async () => (await store.get("t-b"))?.body?.state === "done", "the ended event to land");
    } finally {
      await daemon.stop();
      relay.stop();
    }
  });

  test("a valid branch-state reaches the leader quietly; a malformed one and one from an app are dropped", async () => {
    const relay = startTestRelay(TOKEN);
    // `captureLog` hands its lines back only at the end; this one is readable while the test waits on a line.
    const seen: string[] = [];
    const droppedSoFar = (): number => seen.filter((line) => line.includes('dropped op="branch-state"')).length;
    const lines = await captureLog(async () => {
      const capture = console.log;
      console.log = (...args: unknown[]): void => {
        seen.push(args.map(String).join(" "));
        capture(...args);
      };
      const { daemon, deviceId } = await startLeaderDaemon(relay, new MemoryQueueStore());
      try {
        relay.lead(deviceId, 1);
        await daemon.leader.settled();
        const send = async (from: string, payload: unknown): Promise<void> => {
          const env = await seal(
            key,
            { to: SCHEDULER_ID, from },
            { id: crypto.randomUUID(), ts: Date.now(), op: "branch-state", payload },
          );
          relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env }));
        };
        const valid = { taskId: "t-1", repo: "example.test/org/r", branch: "worktree-x", pushed: true, merged: false };
        await send("b", { ...valid, at: Date.now() });
        await send("b", { ...valid, pushed: "yes", at: Date.now() });
        await send(APP_ID, { ...valid, at: Date.now() });
        // Handled in order: once the last drop is logged, the valid one ahead of it was handled too.
        await send("b", { ...valid, pushed: "sentinel", at: Date.now() });
        await pollUntil(() => droppedSoFar() >= 3, "the malformed, app and sentinel branch-states to drop");
      } finally {
        console.log = capture;
        await daemon.stop();
        relay.stop();
      }
    });
    const dropped = lines.filter((line) => line.includes('dropped op="branch-state"'));
    expect(dropped).toHaveLength(3);
    expect(dropped.filter((line) => line.includes(`from="${APP_ID}"`))).toHaveLength(1);
    for (const line of dropped) expect(line).toContain("not a session event or branch state");
  });

  test("a session-pass's drain mark reaches the scheduler's pass input only as true; the record and branch ride as before", () => {
    const pass = {
      session: "%3",
      taskId: "t-1",
      exclave: "default",
      remoteBranch: "feature/x",
      tip: "a".repeat(40),
      at: 1,
    };
    expect(sessionPassInput(pass, "a")).toEqual({
      from: "a",
      pushed: { remoteBranch: "feature/x", tip: pass.tip },
      sentAt: 1,
    });
    expect(sessionPassInput({ ...pass, record: "r", drain: true }, "a")).toEqual({
      from: "a",
      pushed: { remoteBranch: "feature/x", tip: pass.tip },
      record: "r",
      drain: true,
      sentAt: 1,
    });
  });

  test("a session-pass reaches the leader's pass from the machine that sealed it; a malformed one and one from an app are dropped", async () => {
    const relay = startTestRelay(TOKEN);
    const seen: string[] = [];
    const count = (needle: string): number => seen.filter((line) => line.includes(needle)).length;
    const lines = await captureLog(async () => {
      const capture = console.log;
      console.log = (...args: unknown[]): void => {
        seen.push(args.map(String).join(" "));
        capture(...args);
      };
      const { daemon, deviceId } = await startLeaderDaemon(relay, new MemoryQueueStore());
      try {
        relay.lead(deviceId, 1);
        await daemon.leader.settled();
        const send = async (from: string, payload: unknown): Promise<void> => {
          const env = await seal(
            key,
            { to: SCHEDULER_ID, from },
            { id: crypto.randomUUID(), ts: Date.now(), op: "session-pass", payload },
          );
          relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env }));
        };
        const valid = {
          session: "%3",
          taskId: "t-gone",
          exclave: "default",
          remoteBranch: "feature/x",
          tip: "a".repeat(40),
          record: "SECRET-RECORD",
          at: Date.now(),
        };
        await send("b", { ...valid, tip: "not a sha" });
        await send(APP_ID, valid);
        await send("b", { ...valid, record: 7 });
        // The relay's lead nudge may land before the takeover has run, and a pass then is not acted on: ask until the leader answers.
        await pollUntil(async () => {
          await daemon.leader.settled();
          await send("b", valid);
          await Bun.sleep(20);
          // Its answer, not the "no running term" drop an early send gets, which names the same prefix.
          return count("outcome=not_found") >= 1;
        }, "the leader to handle a valid pass");
      } finally {
        console.log = capture;
        await daemon.stop();
        relay.stop();
      }
    });
    const dropped = lines.filter((line) => line.includes('dropped op="session-pass"'));
    expect(dropped).toHaveLength(3);
    expect(dropped.filter((line) => line.includes(`from="${APP_ID}"`))).toHaveLength(1);
    const handled = lines.filter((line) => line.includes("scheduler: session-pass") && line.includes("outcome="));
    // A task the queue does not hold: the leader's own pass refused it, and said who sent it.
    expect(handled.length).toBeGreaterThan(0);
    for (const line of handled) expect(line).toContain('task="t-gone" from="b" outcome=not_found');
    // The record is the successor's prompt: never in a log line, dropped or handled.
    for (const line of lines) {
      expect(line).not.toContain("SECRET-RECORD");
      expect(line).not.toContain("feature/x");
    }
  });

  test("a custodian-event lands from a daemon through the leg; a malformed one and one from an app are dropped", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    // Finished, so takeover has no session of its own to ask `b` about.
    await store.put("t-1", 0, task("t-1", { state: "done", assignment: { deviceId: "b", ...target, pane: "%1" } }));
    const lines = await captureLog(async () => {
      const { daemon, deviceId } = await startLeaderDaemon(relay, store);
      try {
        relay.lead(deviceId, 1);
        await daemon.leader.settled();
        const send = async (from: string, payload: unknown): Promise<void> => {
          const env = await seal(
            key,
            { to: SCHEDULER_ID, from },
            { id: crypto.randomUUID(), ts: Date.now(), op: "custodian-event", payload },
          );
          relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env }));
        };
        const valid = { kind: "flag", taskId: "t-1", reason: "look", note: "NOTE-SENTINEL", at: Date.now() };
        await send("b", { ...valid, reason: "nope" });
        await send(APP_ID, valid);
        // The relay's lead nudge may land before the takeover has run, and an event then is dropped: send until it lands.
        await pollUntil(async () => {
          await daemon.leader.settled();
          await send("b", valid);
          await Bun.sleep(20);
          return (await store.get("t-1"))?.body?.flag?.reason === "look";
        }, "the leader to write the flag");
      } finally {
        await daemon.stop();
        relay.stop();
      }
    });
    const droppedFromApp = lines.filter(
      (line) => line.includes('dropped op="custodian-event"') && line.includes(`from="${APP_ID}"`),
    );
    expect(droppedFromApp).toHaveLength(1);
    expect(lines.some((line) => line.includes('dropped op="custodian-event"') && line.includes('from="b"'))).toBe(true);
    expect(lines.join("\n")).not.toContain("NOTE-SENTINEL");
  });

  test("with no term running, an app's scheduler request is answered not_leader from this machine", async () => {
    const relay = startTestRelay(TOKEN);
    const { daemon, deviceId } = await startLeaderDaemon(relay, new MemoryQueueStore());
    try {
      const request = await appRequest("route-preview", { repo: "r", mode: "worktree" });
      relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: request }));
      const env = await relay.messages.next(5_000);
      expect({ to: env.to, from: env.from }).toEqual({ to: APP_ID, from: deviceId });
      const reply = await open(key, env);
      expect(reply.re).toBe((await open(key, request)).id);
      expect(reply.payload).toMatchObject({ ok: false, code: "not_leader" });

      // A daemon's event to a follower answers nothing.
      const event = await appRequest("session-event", {}, "remote");
      relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: event }));
      await Bun.sleep(100);
      expect(relay.messages.size).toBe(0);
    } finally {
      await daemon.stop();
      relay.stop();
    }
  });

  test("a term ended by a rejected leg hands the role back on the same socket, and the next dial asks for it again", async () => {
    const relay = startTestRelay(TOKEN);
    const { daemon, deviceId } = await startLeaderDaemon(relay, new MemoryQueueStore(), { pingIntervalMs: 100 });
    try {
      // Registers in arrival order, each with the connection that sent it; a startup rescan may add its own.
      let seen = 1;
      const nextRegister = async () => {
        const frame = await relay.registers.next(5_000);
        seen += 1;
        return { frame, connection: relay.registerConnections[seen - 1] };
      };
      relay.rejectApps = true;
      relay.lead(deviceId, 1);
      let resigned = await nextRegister();
      // The startup rescan's re-register can land first (it does on macOS runners):
      // sent before the resign, on the same socket, it still asks for the role.
      while (resigned.frame.roles?.length !== 0) {
        expect(resigned.frame.roles).toEqual(["scheduler"]);
        expect(resigned.connection).toBe(1);
        // oxlint-disable-next-line no-await-in-loop -- registers arrive one at a time
        resigned = await nextRegister();
      }
      expect(resigned.frame.roles).toEqual([]);
      // The same connection: the relay moves only the socket a signed register arrives on.
      expect(resigned.connection).toBe(1);
      expect(daemon.leader.term()).toBeNull();

      relay.rejectApps = false;
      relay.autoPong = false;
      await pollUntil(() => relay.connectionCount() === 2, "the daemon redialling", 10_000);
      relay.autoPong = true;
      let redialed = await nextRegister();
      while (redialed.connection === 1) {
        // A register left on the old socket after the resign (a rescan) still signs no roles.
        expect(redialed.frame.roles).toEqual([]);
        // oxlint-disable-next-line no-await-in-loop -- registers arrive one at a time
        redialed = await nextRegister();
      }
      expect(redialed.frame.roles).toEqual(["scheduler"]);
    } finally {
      await daemon.stop();
      relay.stop();
    }
  });

  // The relay picks which term an envelope reaches. A guard per term let it
  // redeliver an app's request to the next one inside the replay window, and act
  // on it once per term.
  test("one replay guard outlives terms: an app's cancel redelivered with no term, then to the next, acts once", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    await store.put("q", 0, task("q", { state: "queued" }));
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]): void => void lines.push(args.map(String).join(" "));
    const { daemon, deviceId } = await startLeaderDaemon(relay, store);
    try {
      const audited = (): number =>
        lines.filter((l) => l.includes("audit queue") && l.includes("op=cancel") && l.includes(" ok")).length;
      const leading = async (term: number | null): Promise<void> => {
        await pollUntil(() => daemon.leader.term() === term, `term ${term ?? "none"}`);
        await daemon.leader.settled();
      };
      const cancel = await appRequest("cancel", { taskId: "q" });
      const redeliver = (): void => relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: cancel }));
      const replays = (): number => lines.filter((l) => l.includes(cancel.iv) && l.includes("reason=replay")).length;

      relay.lead(deviceId, 1);
      await leading(1);
      redeliver();
      expect((await open(key, await relay.messages.next(5_000))).payload).toHaveProperty("task");
      expect(audited()).toBe(1);

      relay.follow(deviceId);
      await leading(null);
      // Not answered not_leader: the term that took it already answered.
      redeliver();
      await pollUntil(() => replays() === 1, "the follower dropping it as a replay");

      relay.lead(deviceId, 2);
      await leading(2);
      redeliver();
      await pollUntil(() => replays() === 2, "the next term dropping it as a replay");

      await Bun.sleep(100);
      expect(relay.messages.size).toBe(0);
      // One `op=cancel … ok` line in all, and no second one from the redeliveries.
      expect(audited()).toBe(1);
      expect(await store.list()).toHaveLength(1);
    } finally {
      console.log = realLog;
      await daemon.stop();
      relay.stop();
    }
  });

  // An append is not idempotent: acted on twice, its text would land twice.
  test("an app's amend redelivered is dropped as a replay by the shared guard, and the append lands once", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    await store.put(
      "amend-q",
      0,
      task("amend-q", { state: "queued", spec: { repo: "x", mode: "worktree", prompt: "base" } }),
    );
    const lines: string[] = [];
    const realLog = console.log;
    console.log = (...args: unknown[]): void => void lines.push(args.map(String).join(" "));
    const { daemon, deviceId } = await startLeaderDaemon(relay, store);
    try {
      const amend = await appRequest("amend", {
        taskId: "amend-q",
        prompt: { mode: "append", text: "more" },
        basis: await promptBasis("base"),
      });
      const redeliver = (): void => relay.sendRawToDaemon(deviceId, JSON.stringify({ t: "msg", env: amend }));
      relay.lead(deviceId, 1);
      await pollUntil(() => daemon.leader.term() === 1, "term 1");
      await daemon.leader.settled();
      redeliver();
      const asked = await open(key, amend);
      // The write's queue-changed nudge may reach the app first.
      let answer = await open(key, await relay.messages.next(5_000));
      while (answer.re !== asked.id) {
        // oxlint-disable-next-line no-await-in-loop -- one message at a time, in arrival order
        answer = await open(key, await relay.messages.next(5_000));
      }
      expect(answer.payload).toMatchObject({ task: { id: "amend-q" } });
      redeliver();
      await pollUntil(
        () => lines.some((l) => l.includes(amend.iv) && l.includes("reason=replay")),
        "the second delivery dropped as a replay",
      );
      await Bun.sleep(100);
      while (relay.messages.size > 0) {
        // oxlint-disable-next-line no-await-in-loop -- draining what is already queued
        expect((await open(key, await relay.messages.next())).re).not.toBe(asked.id);
      }
      expect((await store.get("amend-q"))?.body?.spec.prompt).toBe("base\n\nmore");
      expect(lines.filter((l) => l.includes("op=amend") && l.includes(" ok"))).toHaveLength(1);
    } finally {
      console.log = realLog;
      await daemon.stop();
      relay.stop();
    }
  });

  test("the daemon's relay socket dropping ends the term", async () => {
    const relay = startTestRelay(TOKEN);
    const { daemon, deviceId } = await startLeaderDaemon(relay, new MemoryQueueStore(), { pingIntervalMs: 100 });
    try {
      relay.lead(deviceId, 1);
      await pollUntil(() => relay.openAppCount() === 1, "the leader's leg opening");
      await daemon.leader.settled();
      // A missed pong closes the daemon's socket; the leg goes with it.
      relay.autoPong = false;
      await pollUntil(() => relay.openAppCount() === 0, "the leader's leg closing on socket loss", 10_000);
      expect(daemon.leader.term()).toBeNull();
    } finally {
      await daemon.stop();
      relay.stop();
    }
  });
});

describe("PR status", () => {
  const PR_URL = "https://github.com/acme/app/pull/7";
  const answer = (state: string): string =>
    JSON.stringify({
      data: {
        p0: {
          defaultBranchRef: { name: "main" },
          pullRequest: {
            state,
            isDraft: false,
            merged: state === "MERGED",
            baseRefName: "main",
            commits: { nodes: [] },
          },
        },
      },
    });

  test("a term reads its tasks' PRs through gh and settles a merge; follow stops the poller, a new term starts it again", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    await store.put("pr1", 0, task("pr1", { state: "awaiting-merge", prUrl: PR_URL, endedAt: Date.now() }));
    const gh = await ghStub.fresh();
    await gh.setReply(answer("OPEN"), 0);
    const { leader } = leaderOver(relay, store, undefined, { gh: ghStub.path, intervalMs: 50 });
    try {
      leader.lead(1);
      await pollUntil(async () => (await store.get("pr1"))?.body?.pr?.state === "open", "the open reading");
      expect((await store.get("pr1"))?.body?.state).toBe("awaiting-merge");

      leader.follow("test");
      // A child spawned just before the term ended is still starting: count once it has.
      const after = await gh.settledCalls();
      await Bun.sleep(300);
      expect(await gh.calls()).toBe(after);

      await gh.setReply(answer("MERGED"), 0);
      relay.schedulerTerm = 2;
      leader.lead(2);
      await pollUntil(async () => (await store.get("pr1"))?.body?.state === "done", "the merge settling it");
      expect((await store.get("pr1"))?.body).toMatchObject({ doneBy: "merged", pr: { state: "merged" } });
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a poll still out when the term ends lands nowhere", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const store = new MemoryQueueStore();
    await store.put("pr1", 0, task("pr1", { state: "awaiting-merge", prUrl: PR_URL, endedAt: Date.now() }));
    const gh = await ghStub.fresh();
    await gh.setReply(answer("OPEN"), 0);
    const { leader } = leaderOver(relay, store, undefined, { gh: ghStub.path, intervalMs: 50 });
    try {
      leader.lead(1);
      await pollUntil(async () => (await store.get("pr1"))?.body?.pr?.state === "open", "the open reading");
      const written = (await store.get("pr1"))?.version;

      // The merge is on its way, held back inside gh: end the term while it is.
      await gh.setReply(answer("MERGED"), 0, 0.5);
      await pollUntil(async () => (await gh.delayed()) > 0, "a merged answer in flight");
      leader.follow("test");
      // A non-event: the answer lands after this and must change nothing.
      await Bun.sleep(900);
      const record = await store.get("pr1");
      expect(record?.version).toBe(written);
      expect(record?.body).toMatchObject({ state: "awaiting-merge", pr: { state: "open" } });
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});

describe("fleet quota record", () => {
  /** `org:b`'s reading, seen by a machine the registry no longer lists. */
  async function plantQuota(relay: TestRelay, version: number, h: number): Promise<void> {
    const at = Math.floor(Date.now() / 1000) - 30;
    const accounts = [{ accountId: "org:b", observer: "gone", reading: { h, d: 10, s: "session", at } }] as const;
    relay.plantRecord(QUOTA_KEY, version, await sealFleetQuotaRecord(key, "gone", { version, accounts }));
  }

  test("takeover reads it first: an account only the record has seen is observed from the first pass", async () => {
    const relay = startTestRelay(TOKEN);
    relay.setRegistry([await routableEntry("b", false)]);
    await plantQuota(relay, 1, 20);
    const { leader, legs, replies } = leaderOver(relay);
    try {
      leader.lead(1);
      await leader.settled();
      expect(legs[0]?.getState().fleetQuota).toHaveLength(1);
      leader.deliver(await appRequest("route-preview", { repo: "github.com/acme/app", mode: "worktree" }));
      expect((await replies.next()).response.payload).toMatchObject({
        decision: { candidates: [{ deviceId: "b", quota: { observer: "gone" } }] },
      });

      // Another daemon's write: the relay nudges the leader, which re-reads on its leg.
      await plantQuota(relay, 2, 70);
      leader.onStoreChanged(QUOTA_KEY, 2);
      await pollUntil(() => legs[0]?.getState().fleetQuota[0]?.reading.h === 70, "the re-read record");
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("a read that gets no answer still lets takeover finish, past the store timeout", async () => {
    const relay = startTestRelay(TOKEN);
    relay.setRegistry([await routableEntry("b", false)]);
    relay.holdStoreReplies = true;
    const { leader, legs } = leaderOver(relay, new MemoryQueueStore(), undefined, undefined, undefined, undefined, 100);
    try {
      leader.lead(1);
      await leader.settled();
      expect(legs[0]?.getState().fleetQuota).toEqual([]);
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});

describe("pass", () => {
  test("is refused with a code the app can act on, audited with its request id and the task, and changes no task", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    await store.put("w1", 0, task("w1", { state: "queued" }));
    await store.put("d1", 0, task("d1", { state: "done", doneBy: "manual" }));
    const { leader, replies } = leaderOver(relay, store);
    const ids: Record<string, string> = {};
    const ask = async (name: string, payload: unknown): Promise<unknown> => {
      const request = await appRequest("pass", payload);
      ids[name] = (await open(key, request)).id;
      leader.deliver(request);
      return (await replies.next()).response.payload;
    };
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        expect(await ask("nobody", { taskId: "nobody" })).toMatchObject({ ok: false, code: "task_not_found" });
        expect(await ask("waiting", { taskId: "w1" })).toMatchObject({ ok: false, code: "not_running" });
        expect(await ask("done", { taskId: "d1" })).toMatchObject({ ok: false, code: "finished" });
        expect(await ask("malformed", { id: "w1" })).toMatchObject({ ok: false, code: "invalid_request" });
        expect(await ask("bad", { taskId: 1 })).toMatchObject({ ok: false, code: "invalid_request" });
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audits = lines.filter((line) => line.includes("audit queue"));
    expect(audits).toContainEqual(
      expect.stringContaining(`op=pass id="${ids["nobody"]}" task="nobody" refused code=not_found`),
    );
    expect(audits).toContainEqual(
      expect.stringContaining(`op=pass id="${ids["waiting"]}" task="w1" refused code=not_running`),
    );
    expect(audits).toContainEqual(
      expect.stringContaining(`op=pass id="${ids["done"]}" task="d1" refused code=finished`),
    );
    expect((await store.list()).map((entry) => entry.body?.state).toSorted()).toEqual(["done", "ready"]);
  });

  describe("of a running task on another machine", () => {
    const PR_URL = "https://github.com/acme/app/pull/7";
    const HEAD = "feature/secret-branch";
    const OLD_PROMPT = "finish the migration, SECRET-PROMPT-TEXT";
    const TIP = "a".repeat(40);

    /** Answers the leg's next request to `device` as it would, after checking what it asked. */
    async function answerAs(relay: TestRelay, device: string, op: OpName, payload: unknown): Promise<Plain> {
      const asked = await nextRequest(relay, 5_000);
      expect(asked.env).toMatchObject({ to: device, from: SCHEDULER_ID });
      const request = await open(key, asked.env);
      expect(request.op).toBe(op);
      const env = await seal(
        key,
        { to: SCHEDULER_ID, from: device },
        { id: crypto.randomUUID(), ts: Date.now(), op, re: request.id, payload },
      );
      relay.sendToApps({ t: "msg", env });
      return request;
    }

    async function passScenario(
      fields: Partial<Task>,
      despawnAnswer: unknown = EXITED_DESPAWN,
    ): Promise<{
      readonly relay: TestRelay;
      readonly store: MemoryQueueStore;
      readonly request: Plain;
      readonly push: Plain;
      readonly despawn: Plain;
      readonly response: Plain;
      readonly lines: string[];
    }> {
      const relay = startTestRelay(TOKEN);
      relay.schedulerTerm = 1;
      relay.setRegistry([await routableEntry("b", true, {}, [CAPABILITIES.successor])]);
      const store = new MemoryQueueStore();
      const assignment = { deviceId: "b", ...target, window: "w9", pane: "%9" };
      await store.put(
        "run-b",
        0,
        task("run-b", {
          state: "running",
          assignment,
          prUrl: PR_URL,
          spec: { repo: "github.com/acme/app", mode: "worktree", prompt: OLD_PROMPT },
          ...fields,
        }),
      );
      const gh = await ghStub.fresh();
      const pullRequest = { headRefName: HEAD, isCrossRepository: false, state: "OPEN", isDraft: false };
      await gh.setReply(JSON.stringify({ data: { repository: { pullRequest } } }), 0);
      const { leader, replies } = leaderOver(relay, store, undefined, { gh: ghStub.path });
      const asked = await appRequest("pass", { taskId: "run-b" });
      const result = {} as { push: Plain; despawn: Plain; response: Plain };
      const lines = await captureLog(async () => {
        try {
          leader.lead(1);
          const session = { id: "%9", window: "w9", repo: "app", path: "/wt/run-b", taskId: "run-b" };
          await answerAs(relay, "b", "sessions", { sessions: [session], at: Date.now() } satisfies SessionsResponse);
          await leader.settled();
          leader.deliver(asked);
          result.push = await answerAs(relay, "b", "push-branch", {
            ok: true,
            remoteBranch: HEAD,
            tip: TIP,
            pushed: true,
          });
          result.despawn = await answerAs(relay, "b", "despawn", despawnAnswer);
          result.response = (await replies.next()).response;
        } finally {
          leader.stop();
          relay.stop();
        }
      });
      return { relay, store, request: await open(key, asked), lines, ...result };
    }

    test("is pushed there on the PR's head, created through the leader's leg, committed, closed and settled superseded", async () => {
      const { relay, store, request, push, despawn, response, lines } = await passScenario({});
      // What the machine's daemon is asked: the id and the head the leader read, never a path.
      expect(push.payload).toEqual({ taskId: "run-b", expect: HEAD });
      expect(despawn.payload).toEqual({ id: "%9", client: "scheduler" });

      const reply = parsePassReply(response.payload);
      if (reply === null || "ok" in reply) throw new Error(`not a pass reply: ${JSON.stringify(response.payload)}`);
      expect(reply.task).toMatchObject({ id: "run-b", state: "superseded", successor: reply.successorId });
      expect(reply.successor).toMatchObject({
        id: reply.successorId,
        state: "queued",
        prUrl: PR_URL,
        spec: { client: "scheduler", succeeds: { task: "run-b", account: "org:b", trigger: "manual" } },
      });
      expect(reply.successor?.spec.prompt).toContain(`origin/${HEAD}`);
      expect(reply.successor?.spec.prompt).toContain(OLD_PROMPT);
      expect(await sealedLength(response)).toBeLessThanOrEqual(ENVELOPE_MAX_CT_LENGTH);
      expect((await store.get("run-b"))?.body).toMatchObject({ state: "superseded", successor: reply.successorId });

      // The record the leader's leg created: sealed from the app at version 1, with the gate an older leader refuses.
      const stored = relay.storeRecords().get(taskKey(reply.successorId));
      if (stored === undefined) throw new Error("the successor was never created at the relay");
      expect(stored.version).toBe(1);
      const sealed = (await openAtRest(key, stored.env, "task")).payload as { task: { spec: { deps?: unknown } } };
      expect(sealed.task.spec.deps).toEqual([SUCCESSOR_DEP_SENTINEL]);
      const read = await openTaskRecord(
        key,
        { key: taskKey(reply.successorId), version: 1, env: stored.env },
        Date.now(),
      );
      expect(read).toMatchObject({ version: 1, task: { id: reply.successorId, state: "queued" } });

      // One line for the request, one for the scheduler; neither names the branch, the PR or the prompt.
      const id = request.id;
      expect(lines).toContainEqual(
        expect.stringContaining(`op=pass id="${id}" task="run-b" successor="${reply.successorId}" trigger=manual ok`),
      );
      expect(lines).toContainEqual(
        expect.stringContaining(`audit pass task="run-b" successor="${reply.successorId}" trigger=manual`),
      );
      const text = lines.join("\n");
      for (const secret of [HEAD, "SECRET-PROMPT-TEXT"]) expect(text).not.toContain(secret);
    });

    test("a reply past the reply budget drops the successor, not the answer", async () => {
      // A close that failed leaves the old task running with its prompt and decision beside the successor's.
      const { response } = await passScenario(
        {
          decision: fleetDecision(4, 4, 1),
          spec: { repo: "github.com/acme/app", mode: "worktree", prompt: `${"€".repeat(8_000)} SECRET-PROMPT-TEXT` },
        },
        { ok: false, code: "internal_error", message: "no" },
      );
      const reply = parsePassReply(response.payload);
      if (reply === null || "ok" in reply) throw new Error(`not a pass reply: ${JSON.stringify(response.payload)}`);
      expect(reply.task).toMatchObject({ id: "run-b", state: "running", successor: reply.successorId });
      expect(reply.successor).toBeNull();
      expect(await sealedLength(response)).toBeLessThanOrEqual(ENVELOPE_MAX_CT_LENGTH);
    });
  });

  test("sealed by a daemon is an event, never a request", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    await store.put("w1", 0, task("w1", { state: "queued" }));
    const { leader, replies } = leaderOver(relay, store);
    try {
      leader.lead(1);
      await leader.settled();
      leader.deliver(await appRequest("pass", { taskId: "w1" }, "remote"));
      // A non-event cannot be polled for.
      await Bun.sleep(100);
      expect(replies.size).toBe(0);
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});

describe("amend", () => {
  const SECRET = "SECRET-PROMPT-TEXT";

  test("lands on a waiting task, audited with field names and lengths only, and the stored spec carries it", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const prompt = `first ${SECRET}`;
    await store.put(
      "q1",
      0,
      task("q1", { state: "queued", spec: { repo: "github.com/acme/app", mode: "worktree", prompt, model: "opus" } }),
    );
    const { leader, replies } = leaderOver(relay, store);
    const amended = `${prompt}\n\nmore ${SECRET}-2`;
    let id = "";
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        const request = await appRequest("amend", {
          taskId: "q1",
          prompt: { mode: "append", text: `more ${SECRET}-2` },
          basis: await promptBasis(prompt),
          title: "Retitled",
          model: null,
        });
        id = (await open(key, request)).id;
        leader.deliver(request);
        const reply = (await replies.next()).response.payload;
        expect(reply).toMatchObject({ task: { id: "q1", spec: { prompt: amended, title: "Retitled" } } });
        expect(reply).not.toHaveProperty("task.spec.model");
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const stored = (await store.get("q1"))?.body;
    expect(stored?.spec).toMatchObject({ prompt: amended, title: "Retitled" });
    expect(stored?.spec.model).toBeUndefined();
    expect(lines).toContainEqual(
      expect.stringContaining(
        `op=amend id="${id}" task="q1" fields=prompt,title,model mode=append chars=${amended.length} ok`,
      ),
    );
    expect(lines.some((line) => line.includes(SECRET))).toBe(false);
  });

  test("each refusal answers its code, is audited by task, and changes nothing", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const spec = { repo: "github.com/acme/app", mode: "worktree", prompt: SECRET } as const;
    const reservation = { deviceId: "b", ...target, expiresAt: Date.now() + 60_000 };
    await store.put("q1", 0, task("q1", { state: "queued", spec }));
    await store.put("sent", 0, task("sent", { state: "reserved", spec, reservation }));
    await store.put(
      "run",
      0,
      task("run", { state: "running", spec, assignment: { deviceId: "b", ...target, window: "w", pane: "%1" } }),
    );
    await store.put("fin", 0, task("fin", { state: "done", doneBy: "manual", spec }));
    await store.put(
      "succ",
      0,
      task("succ", {
        state: "blocked",
        // Held blocked while its predecessor still runs; one that finished any other way would fail it.
        spec: {
          ...spec,
          succeeds: { task: "run", account: "org:b", at: { deviceId: "b", ...target }, trigger: "manual" },
        },
      }),
    );
    await store.put(
      "cdx",
      0,
      task("cdx", { state: "queued", spec: { ...spec, agent: "codex", autonomy: "auto", model: "gpt-5-codex" } }),
    );
    const { leader, replies } = leaderOver(relay, store);
    const ids: Record<string, string> = {};
    const basis = await promptBasis(SECRET);
    const ask = async (name: string, payload: unknown): Promise<unknown> => {
      const request = await appRequest("amend", payload);
      ids[name] = (await open(key, request)).id;
      leader.deliver(request);
      const reply = await replies.next().catch(() => {
        throw new Error(`no answer to ${name}`);
      });
      return reply.response.payload;
    };
    const replace = { mode: "replace", text: "new" } as const;
    relay.schedulerTerm = 1;
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        // Takeover reconciles the running task against its machine's sessions before it answers anyone.
        const asked = await open(key, (await nextRequest(relay, 5_000)).env);
        expect(asked).toMatchObject({ op: "sessions" });
        const session = { id: "%1", window: "w", repo: "app", path: "/wt/run", taskId: "run" };
        const answer = await seal(
          key,
          { to: SCHEDULER_ID, from: "b" },
          {
            id: crypto.randomUUID(),
            ts: Date.now(),
            op: "sessions",
            re: asked.id,
            payload: { sessions: [session], at: Date.now() } satisfies SessionsResponse,
          },
        );
        relay.sendToApps({ t: "msg", env: answer });
        await leader.settled();
        const before = new Map((await store.list()).map((e) => [e.id, e.body?.spec]));
        expect(await ask("nobody", { taskId: "nobody", title: "t" })).toMatchObject({
          ok: false,
          code: "task_not_found",
        });
        expect(await ask("fin", { taskId: "fin", title: "t" })).toMatchObject({ ok: false, code: "finished" });
        expect(await ask("sent", { taskId: "sent", title: "t" })).toMatchObject({ ok: false, code: "dispatching" });
        expect(await ask("run", { taskId: "run", prompt: replace, basis })).toMatchObject({
          ok: false,
          code: "placed",
        });
        const stale = await promptBasis("other");
        expect(await ask("stale", { taskId: "q1", prompt: replace, basis: stale })).toMatchObject({
          ok: false,
          code: "prompt_changed",
        });
        expect(await ask("succ", { taskId: "succ", prompt: replace, basis })).toMatchObject({
          ok: false,
          code: "append_only",
        });
        // The leader's own check behind the clients': a known code, worded as a create's refusal.
        expect(await ask("codex", { taskId: "cdx", effort: "max" })).toEqual({
          ok: false,
          code: "invalid_request",
          message: codexRefusalText("effort max"),
        });
        const long = { mode: "append", text: "x".repeat(8_192) };
        expect(await ask("long", { taskId: "q1", prompt: long, basis })).toMatchObject({
          ok: false,
          code: "prompt_too_long",
        });
        for (const malformed of [
          { taskId: "q1" },
          { taskId: "q1", prompt: replace },
          { taskId: "q1", prompt: { mode: "rewrite", text: "x" }, basis },
          { taskId: "q1", prompt: { mode: "append", text: "x".repeat(8_193) }, basis },
          { taskId: 1, title: "t" },
        ]) {
          // oxlint-disable-next-line no-await-in-loop -- each refusal answers its own request
          expect(await ask("malformed", malformed)).toMatchObject({ ok: false, code: "invalid_request" });
        }
        // Every refused amend left the record as it was; a finished task's prompt is the leader's to forget meanwhile.
        for (const [taskId, was] of before) {
          // oxlint-disable-next-line no-await-in-loop -- read back in order
          const now = (await store.get(taskId))?.body?.spec;
          expect(now?.title).toBeUndefined();
          if (taskId !== "fin") expect(now).toEqual(was);
        }
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    const audits = lines.filter((line) => line.includes("audit queue"));
    for (const [name, taskId, code] of [
      ["nobody", "nobody", "not_found"],
      ["fin", "fin", "finished"],
      ["sent", "sent", "dispatching"],
      ["run", "run", "placed"],
      ["stale", "q1", "prompt_changed"],
      ["succ", "succ", "append_only"],
      ["codex", "cdx", "agent_unsupported"],
      ["long", "q1", "prompt_too_long"],
    ] as const) {
      expect(audits).toContainEqual(
        expect.stringContaining(`op=amend id="${ids[name]}" task="${taskId}" refused code=${code}`),
      );
    }
    expect(lines.some((line) => line.includes(SECRET))).toBe(false);
  });

  test("a deps amend lands in place, audited with the edge count and never an edge's id; a refusal names its code", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    const spec = { repo: "github.com/acme/app", mode: "worktree", prompt: SECRET } as const;
    await store.put("pred", 0, task("pred", { state: "queued", spec }));
    await store.put("q1", 0, task("q1", { state: "queued", spec }));
    const { leader, replies } = leaderOver(relay, store);
    const ids: string[] = [];
    const ask = async (payload: unknown): Promise<unknown> => {
      const request = await appRequest("amend", payload);
      ids.push((await open(key, request)).id);
      leader.deliver(request);
      return (await replies.next()).response.payload;
    };
    const basis = await depsBasis(undefined);
    const lines = await captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        expect(await ask({ taskId: "q1", deps: { list: [{ task: "pred", after: "merged" }], basis } })).toMatchObject({
          task: { id: "q1", spec: { deps: [{ task: "pred", after: "merged" }] } },
        });
        expect(await ask({ taskId: "pred", deps: { list: [{ task: "q1", after: "done" }], basis } })).toMatchObject({
          ok: false,
          code: "dep_cycle",
        });
      } finally {
        leader.stop();
        relay.stop();
      }
    });
    expect((await store.get("q1"))?.body?.spec.deps).toEqual([{ task: "pred", after: "merged" }]);
    expect((await store.get("pred"))?.body?.spec.deps).toBeUndefined();
    const audits = lines.filter((line) => line.includes("op=amend"));
    expect(audits).toContainEqual(expect.stringContaining(`op=amend id="${ids[0]}" task="q1" fields=deps edges=1 ok`));
    expect(audits).toContainEqual(
      expect.stringContaining(`op=amend id="${ids[1]}" task="pred" refused code=dep_cycle`),
    );
    // Each line names the amended task alone, never one it waits on.
    expect(audits.filter((line) => line.includes('task="q1"')).some((line) => line.includes("pred"))).toBe(false);
    expect(audits.filter((line) => line.includes('task="pred"')).some((line) => line.includes("q1"))).toBe(false);
    expect(lines.some((line) => line.includes(SECRET))).toBe(false);
  });

  test("sealed by a daemon is an event, never a request", async () => {
    const relay = startTestRelay(TOKEN);
    const store = new MemoryQueueStore();
    await store.put("w1", 0, task("w1", { state: "queued" }));
    const { leader, replies } = leaderOver(relay, store);
    try {
      leader.lead(1);
      await leader.settled();
      leader.deliver(await appRequest("amend", { taskId: "w1", title: "t" }, "remote"));
      // A non-event cannot be polled for.
      await Bun.sleep(100);
      expect(replies.size).toBe(0);
      expect((await store.get("w1"))?.body?.spec.title).toBeUndefined();
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});

describe("session-message ↔ the leader's admit rule", () => {
  const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";
  const TEXT = "SECRET-MESSAGE-TEXT";
  const TITLE = "SECRET-SENDER-TITLE";
  const ROUTING = [CAPABILITIES.messages, CAPABILITIES.messageRoute];

  /** Answers the leg's next request, whichever machine it is for, after checking what it asked. */
  async function answerNext(
    relay: TestRelay,
    reply: (device: string, request: Plain) => unknown,
  ): Promise<{ readonly device: string; readonly request: Plain }> {
    const asked = await nextRequest(relay, 5_000);
    const device = asked.env.to;
    expect(asked.env.from).toBe(SCHEDULER_ID);
    const request = await open(key, asked.env);
    const env = await seal(
      key,
      { to: SCHEDULER_ID, from: device },
      { id: crypto.randomUUID(), ts: Date.now(), op: request.op, re: request.id, payload: reply(device, request) },
    );
    relay.sendToApps({ t: "msg", env });
    return { device, request };
  }

  /** `s` running on `b`, `t` running on `c`, both advertising routing; the leader has taken over. */
  async function scenario(
    body: (ctx: { relay: TestRelay; send: (from: string, payload?: object) => Promise<void> }) => Promise<void>,
  ): Promise<string[]> {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    relay.setRegistry([await routableEntry("b", true, {}, ROUTING), await routableEntry("c", true, {}, ROUTING)]);
    const store = new MemoryQueueStore();
    await store.put(
      "s",
      0,
      task("s", { state: "running", assignment: { deviceId: "b", ...target, window: "ws", pane: "%1" } }),
    );
    await store.put(
      "t",
      0,
      task("t", { state: "running", assignment: { deviceId: "c", ...target, window: "wt", pane: "%2" } }),
    );
    const { leader } = leaderOver(relay, store);
    return captureLog(async () => {
      try {
        leader.lead(1);
        const sessions = (device: string): SessionsResponse => ({
          sessions: [
            device === "b"
              ? { id: "%1", window: "ws", repo: "app", path: "/wt/s", taskId: "s" }
              : { id: "%2", window: "wt", repo: "app", path: "/wt/t", taskId: "t" },
          ],
          at: Date.now(),
        });
        await answerNext(relay, (device) => sessions(device));
        await answerNext(relay, (device) => sessions(device));
        await leader.settled();
        const send = async (from: string, payload: object = {}): Promise<void> => {
          const env = await seal(
            key,
            { to: SCHEDULER_ID, from },
            {
              id: crypto.randomUUID(),
              ts: Date.now(),
              op: "session-message",
              payload: { id: ID, to: "t", kind: "note", text: TEXT, fromTask: "s", fromTitle: TITLE, ...payload },
            },
          );
          relay.sendToApps({ t: "msg", env });
        };
        await body({ relay, send });
      } finally {
        leader.stop();
        relay.stop();
      }
    });
  }

  test("a message sealed from the machine its fromTask is placed on is forwarded, then receipted to that machine; the receipt carries no text", async () => {
    const lines = await scenario(async ({ relay, send }) => {
      await send("b");
      const deliver = await answerNext(relay, () => ({ ok: true, outcome: "delivered" }));
      expect(deliver.device).toBe("c");
      expect(deliver.request.op).toBe("deliver-message");
      expect(deliver.request.payload).toMatchObject({
        taskId: "t",
        addressed: "t",
        fromTask: "s",
        fromMachine: "b",
        text: TEXT,
      });
      const receipt = await answerNext(relay, () => ({ ok: true, outcome: "delivered" }));
      expect(receipt.device).toBe("b");
      expect(receipt.request.op).toBe("message-receipt");
      expect(receipt.request.payload).toMatchObject({ to: "t", outcome: "delivered", fromTask: "s", taskId: "t" });
      expect(JSON.stringify(receipt.request.payload)).not.toContain(TEXT);
      expect(receipt.request.payload).not.toHaveProperty("text");
    });
    for (const line of lines) {
      expect(line).not.toContain(TEXT);
      expect(line).not.toContain(TITLE);
    }
  });

  test("a message naming a fromTask placed on another machine is dropped: nothing forwarded, no receipt, one line", async () => {
    let pending = -1;
    const lines = await scenario(async ({ relay, send }) => {
      await send("c");
      // A non-event cannot be polled for.
      await Bun.sleep(300);
      pending = (await queuedRequests(relay)).length;
    });
    expect(pending).toBe(0);
    expect(lines.filter((line) => line.includes('session-message task="s" from="c" dropped'))).toHaveLength(1);
    for (const line of lines) expect(line).not.toContain(TEXT);
  });

  test("a session-message sealed by an app is dropped, never forwarded", async () => {
    let pending = -1;
    const lines = await scenario(async ({ relay, send }) => {
      await send(APP_ID);
      await Bun.sleep(300);
      pending = (await queuedRequests(relay)).length;
    });
    expect(pending).toBe(0);
    expect(lines.filter((line) => line.includes('dropped op="session-message"'))).toHaveLength(1);
  });

  test("a malformed message from a daemon is dropped as one, and an unregistered sealer is dropped by the router", async () => {
    let pending = -1;
    const lines = await scenario(async ({ relay, send }) => {
      await send("b", { id: "nope" });
      await send("d", {});
      await Bun.sleep(300);
      pending = (await queuedRequests(relay)).length;
    });
    expect(pending).toBe(0);
    expect(
      lines.filter((line) => line.includes('dropped op="session-message" from="b" — not a session message')),
    ).toHaveLength(1);
    expect(
      lines.filter((line) => line.includes('session-message from="d" dropped — not a registered machine')),
    ).toHaveLength(1);
  });
});

describe("watch-set ↔ the leader", () => {
  const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";
  const BOOT = "00000000-0000-4000-8000-000000009000";
  const PR_URL = "https://github.com/acme/app/pull/7";
  const WATCHES = [CAPABILITIES.watches];

  const rawSet = (n: number): { gen: { boot: string; n: number }; watches: object[] } => ({
    gen: { boot: BOOT, n },
    watches: [{ id: ID, kind: "pr", url: PR_URL, seen: [] }],
  });
  const parsedSet = (n: number): ParsedWatchSet => {
    const parsed = parseWatchSet(rawSet(n));
    if (parsed === null) throw new Error("test set did not parse");
    return parsed;
  };

  /** The archivist seat: it holds the PSK and registers, and is no machine. */
  async function archivistSeat(): Promise<RegistryView> {
    return {
      deviceId: "arch",
      info: await seal(
        key,
        { to: APP_ID, from: "arch" },
        {
          id: crypto.randomUUID(),
          ts: Date.now(),
          op: "machine-info",
          payload: { archivist: true, name: "archive-box", platform: "linux" },
        },
      ),
      lastSeen: Date.now(),
      connected: true,
      archivist: true,
    };
  }

  /** The next `watch-event` the leader sent, answered as a daemon answers it; anything else it asked is skipped. */
  async function answerWatchEvent(relay: TestRelay): Promise<{ readonly device: string; readonly request: Plain }> {
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- frames arrive one at a time
      const asked = await nextRequest(relay, 5_000);
      // oxlint-disable-next-line no-await-in-loop -- as above
      const request = await open(key, asked.env);
      if (request.op !== "watch-event") continue;
      const env = await seal(
        key,
        { to: SCHEDULER_ID, from: asked.env.to },
        {
          id: crypto.randomUUID(),
          ts: Date.now(),
          op: request.op,
          re: request.id,
          payload: { ok: true, delivered: [] },
        },
      );
      relay.sendToApps({ t: "msg", env });
      return { device: asked.env.to, request };
    }
  }

  /** The `watch-event` requests already queued toward machines. */
  async function pendingWatchEvents(relay: TestRelay): Promise<number> {
    const opened = await Promise.all((await queuedRequests(relay)).map((frame) => open(key, frame.env)));
    return opened.filter((request) => request.op === "watch-event").length;
  }

  const sendSet = async (relay: TestRelay, from: string, payload: unknown): Promise<void> => {
    const env = await seal(
      key,
      { to: SCHEDULER_ID, from },
      { id: crypto.randomUUID(), ts: Date.now(), op: "watch-set", payload },
    );
    relay.sendToApps({ t: "msg", env });
  };

  /** A term over a registry of `a` (advertises `watches`), `b` (does not) and the archivist seat; the gh stub fails every read. */
  async function scenario(
    body: (ctx: { relay: TestRelay; leader: Leader; replies: { readonly size: number } }) => Promise<void>,
  ): Promise<string[]> {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    relay.setRegistry([await routableEntry("a", true, {}, WATCHES), await routableEntry("b"), await archivistSeat()]);
    const gh = await ghStub.fresh();
    await gh.setReply("{}", 1);
    const { leader, replies } = leaderOver(relay, new MemoryQueueStore(), undefined, {
      gh: ghStub.path,
      intervalMs: 60_000,
    });
    return captureLog(async () => {
      try {
        leader.lead(1);
        await leader.settled();
        // A sealer that is no registered machine is taken (dropped for good) only once the registry has arrived.
        await pollUntil(() => leader.onWatchSet(parsedSet(0), "probe"), "the registry");
        await body({ relay, leader, replies });
      } finally {
        leader.stop();
        relay.stop();
      }
    });
  }

  test("a set sealed from a registered machine advertising watches is answered with a watch-event carrying its generation; nothing names the PR", async () => {
    const lines = await scenario(async ({ relay, leader }) => {
      await sendSet(relay, "a", rawSet(1));
      const asked = await answerWatchEvent(relay);
      expect(asked.device).toBe("a");
      expect(asked.request.payload).toMatchObject({ set: { gen: { boot: BOOT, n: 1 }, refused: [] } });
      // An older generation is ignored unanswered, which `false` tells the sender (the registry's tests hold the rest of
      // the generation contract).
      expect(leader.onWatchSet(parsedSet(0), "a")).toBe(false);
    });
    for (const line of lines) {
      expect(line).not.toContain("acme/app/pull");
      expect(line).not.toContain(ID);
    }
  });

  test("an app's set, an unregistered sealer's, the archivist's and a malformed one are dropped: no watch-event, no reply", async () => {
    let pending = -1;
    let replied = -1;
    const lines = await scenario(async ({ relay, replies }) => {
      await sendSet(relay, APP_ID, rawSet(1));
      await sendSet(relay, "stranger", rawSet(1));
      await sendSet(relay, "arch", rawSet(1));
      await sendSet(relay, "a", { ...rawSet(1), watches: "nope" });
      // A good set behind them: its answer is the signal that the four before it were handled (in order), where a
      // non-event cannot be polled for.
      await sendSet(relay, "a", rawSet(1));
      await answerWatchEvent(relay);
      pending = await pendingWatchEvents(relay);
      replied = replies.size;
    });
    expect(pending).toBe(0);
    expect(replied).toBe(0);
    expect(
      lines.filter((line) => line.includes('watch-set from="stranger" dropped — not a registered machine')),
    ).toHaveLength(1);
    expect(
      lines.filter((line) => line.includes('watch-set from="arch" dropped — not a registered machine')),
    ).toHaveLength(1);
    expect(lines.filter((line) => line.includes('dropped op="watch-set" from="a" — not a watch set'))).toHaveLength(1);
    // An app's falls through to the final drop, which names no payload.
    expect(lines.filter((line) => line.includes(`dropped op="watch-set" from="${APP_ID}"`))).toHaveLength(1);
    for (const line of lines) expect(line).not.toContain("acme/app/pull");
  });

  test("a machine that does not advertise watches is dropped for good: never polled, never sent one", async () => {
    let pending = -1;
    const lines = await scenario(async ({ relay, leader }) => {
      expect(leader.onWatchSet(parsedSet(1), "b")).toBe(true);
      // The next set, from a machine that does advertise, is answered: it was handled after the first.
      await sendSet(relay, "a", rawSet(1));
      await answerWatchEvent(relay);
      pending = await pendingWatchEvents(relay);
    });
    expect(pending).toBe(0);
    expect(
      lines.filter((line) => line.includes('watch-set from="b" dropped — the machine does not advertise watches')),
    ).toHaveLength(1);
  });

  test("with no registry yet the set is held for the sender to resend, as with no term at all", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const gh = await ghStub.fresh();
    await gh.setReply("{}", 1);
    const { leader } = leaderOver(relay, new MemoryQueueStore(), undefined, { gh: ghStub.path, intervalMs: 60_000 });
    try {
      const lines = await captureLog(async () => {
        expect(leader.onWatchSet(parsedSet(1), "a")).toBe(false);
        leader.lead(1);
        await leader.settled();
        expect(leader.onWatchSet(parsedSet(1), "a")).toBe(false);
      });
      expect(lines.some((line) => line.includes('watch-set from="a" dropped — no running term'))).toBe(true);
      expect(lines.some((line) => line.includes('watch-set from="a" held — no registry yet'))).toBe(true);
    } finally {
      leader.stop();
      relay.stop();
    }
  });

  test("this machine's own set needs no registry entry and is answered in process through LocalOps", async () => {
    const relay = startTestRelay(TOKEN);
    relay.schedulerTerm = 1;
    const gh = await ghStub.fresh();
    await gh.setReply("{}", 1);
    const events: unknown[] = [];
    const local: LocalOps = {
      ...noLocalOps,
      watchEvent: (request) => {
        events.push(request);
        return Promise.resolve({ ok: true, delivered: [] });
      },
    };
    const { leader } = leaderOver(
      relay,
      new MemoryQueueStore(),
      undefined,
      { gh: ghStub.path, intervalMs: 60_000 },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      local,
    );
    try {
      leader.lead(1);
      await leader.settled();
      expect(leader.onWatchSet(parsedSet(1), "self")).toBe(true);
      await pollUntil(() => events.length > 0, "the in-process watch-event");
      expect(events[0]).toMatchObject({ set: { gen: { boot: BOOT, n: 1 }, refused: [] } });
    } finally {
      leader.stop();
      relay.stop();
    }
  });
});
