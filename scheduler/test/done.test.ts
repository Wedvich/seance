import { describe, expect, test } from "bun:test";
import {
  CAPABILITIES,
  PR_STATUS_REFRESH_MS,
  TASK_PRS_MAX,
  TASK_PRS_MAX_LENGTH,
  type BranchState,
  type DespawnRequest,
  type DespawnResponse,
  type PrStatus,
  type TaskProgress,
  TASK_PHASES,
  wantsPrReading,
} from "@seance/shared";
import { advance, DEFAULT_CONFIG, MemoryQueueStore, Scheduler, type Task } from "../src/index.ts";
import { branchChange, ended, GONE_UNLISTED, prBound, prChange, progressed, reportedPr } from "../src/done.ts";
import { expiry } from "../src/expiry.ts";
import { enqueue, FakeFleet, machine, NOW, readerChecked, spec } from "./fixtures.ts";

/**
 * Done detection (M3 item 4a): a session's end read against its PR, a branch's
 * merge, and what a leader reads back from `progress` after a gap.
 */

const PR = "https://github.com/acme/app/pull/7";
const FROM_A = { deviceId: "a", pane: "%1" } as const;
const ON_A = { deviceId: "a", exclave: "main", clone: "app", pane: "%1" } as const;

function setup(fleet = new FakeFleet([machine("a")]), config = DEFAULT_CONFIG) {
  const clock = { now: NOW };
  const store = new MemoryQueueStore({ now: () => clock.now });
  const scheduler = new Scheduler({
    store: readerChecked(store, () => clock.now),
    fleet,
    config,
    now: () => clock.now,
  });
  async function put(id: string, fields: Partial<Task> = {}): Promise<void> {
    const write = await store.put(id, 0, { id, spec: spec(), state: "running", createdAt: clock.now, ...fields });
    if (!write.ok) throw new Error(`put ${id}: ${write.code}`);
  }
  return { store, fleet, clock, scheduler, put };
}

async function pass(scheduler: Scheduler): Promise<void> {
  await scheduler.tick();
  await scheduler.drain();
}

function progress(taskId: string, fields: Partial<TaskProgress> = {}): TaskProgress {
  return { taskId, at: NOW, ...fields };
}

describe("a session that ends", () => {
  test("with a PR open is awaiting-merge, and frees its slot for the next task", async () => {
    const { fleet, clock, scheduler, store } = setup(new FakeFleet([machine("a")]));
    await scheduler.setLimits({ fleet: 1 });
    const first = await enqueue(store, scheduler, spec());
    const second = await enqueue(store, scheduler, spec());
    await pass(scheduler);
    expect(scheduler.lastDecision(second.id)?.candidates[0]?.rejected).toContainEqual({
      code: "cap_reached",
      inFlight: 1,
      max: 1,
    });

    await scheduler.onSession(first.id, "ended", FROM_A, PR);
    expect(scheduler.task(first.id)).toMatchObject({ state: "awaiting-merge", prUrl: PR, endedAt: clock.now });
    await pass(scheduler);
    expect(fleet.spawns.map((s) => s.request.taskId)).toEqual([first.id, second.id]);
  });

  test("with no PR is done by its session", async () => {
    const { scheduler, store } = setup();
    const task = await enqueue(store, scheduler, spec());
    await pass(scheduler);
    await scheduler.onSession(task.id, "ended", FROM_A);
    expect(scheduler.task(task.id)).toMatchObject({ state: "done", doneBy: "session" });
  });

  test("a PR reported while it runs is recorded, and the end reads it", async () => {
    const { store, scheduler } = setup();
    const task = await enqueue(store, scheduler, spec());
    await pass(scheduler);
    const before = (await store.get(task.id))?.version ?? 0;
    await scheduler.onSession(task.id, "busy", FROM_A, PR);
    await scheduler.onSession(task.id, "busy", FROM_A, PR);
    expect(scheduler.task(task.id)).toMatchObject({ state: "running", prUrl: PR });
    expect((await store.get(task.id))?.version).toBe(before + 1);
    await scheduler.onSession(task.id, "ended", FROM_A);
    expect(scheduler.task(task.id)?.state).toBe("awaiting-merge");
  });
});

describe("a session's exit status", () => {
  const reporting = (): FakeFleet =>
    new FakeFleet([
      machine("a", { capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.exitStatus] }),
    ]);

  const dying = { id: "%1", window: "w", repo: "app", path: "/wt/t", taskId: "t" } as const;

  test("from a machine that reports it, a PR-less end waits for the answer: nonzero fails the task and its dependents", async () => {
    const { fleet, scheduler, put, store } = setup(reporting());
    await put("t", { assignment: ON_A });
    await put("dep", { state: "queued", spec: spec({ deps: [{ task: "t", after: "merged" }] }) });
    await scheduler.load();
    // Asked at once; claude is still shutting down, so its session is still listed.
    fleet.sessionsReply = () => ({ ok: true, sessions: [dying] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    expect(fleet.sessionCalls).toEqual(["a"]);
    expect(scheduler.task("t")?.state).toBe("running");

    // Asked again on the next pass, sweep or not.
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [],
      ended: ["t"],
      progress: [progress("t", { exit: 137, oomKill: true })],
    });
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual(["a", "a"]);
    expect(scheduler.task("t")).toMatchObject({ state: "failed", failure: { code: "session_failed", exit: 137 } });
    // The status and the OOM verdict are stored as fields, not only inside the message, so a reader words them without parsing.
    expect((await store.get("t"))?.body?.failure).toMatchObject({ code: "session_failed", exit: 137, oomKill: true });
    expect(scheduler.task("dep")).toMatchObject({ state: "failed", failure: { code: "dependency_failed" } });
  });

  test("exit 0 is done, and a settled task is no longer asked for between sweeps", async () => {
    const { fleet, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: ["t"], progress: [progress("t", { exit: 0 })] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "session" });
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual(["a"]);
  });

  test("no status in the answer (a signal, an old tmux) is done, as before", async () => {
    const { fleet, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: ["t"] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "session" });
  });

  test("a PR or a believed merge outranks a nonzero exit", async () => {
    const { fleet, scheduler, put } = setup(reporting());
    await put("pr", { assignment: ON_A });
    await put("merged", { assignment: { ...ON_A, pane: "%2" } });
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [],
      ended: ["pr", "merged"],
      progress: [
        progress("pr", { prUrl: PR, exit: 2 }),
        progress("merged", { branch: "m", pushed: true, merged: true, exit: 137 }),
      ],
    });
    await scheduler.takeover();
    expect(scheduler.task("pr")?.state).toBe("awaiting-merge");
    expect(scheduler.task("merged")).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("an end with a PR settles on the event, whatever the machine reports", async () => {
    const { scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await scheduler.load();
    await scheduler.onSession("t", "ended", FROM_A, PR);
    expect(scheduler.task("t")?.state).toBe("awaiting-merge");
  });

  test("a claude that stays listed past the deadline settles as the event would have, and is asked no more", async () => {
    const { fleet, clock, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [dying] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    clock.now += DEFAULT_CONFIG.endingTimeoutMs - 1;
    await pass(scheduler);
    expect(scheduler.task("t")?.state).toBe("running");
    expect(fleet.sessionCalls).toEqual(["a", "a"]);

    // Past the deadline it waits for one read begun after it that still lists the session.
    clock.now += 1;
    await pass(scheduler);
    expect(scheduler.task("t")?.state).toBe("running");
    expect(fleet.sessionCalls).toEqual(["a", "a", "a"]);
    await pass(scheduler);
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "session" });
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual(["a", "a", "a"]);
  });

  test("a check still out at the deadline is waited for: its late exit fails the task and its dependents", async () => {
    class GatedFleet extends FakeFleet {
      gate: Promise<void> | null = null;
      override async sessions(deviceId: string): ReturnType<FakeFleet["sessions"]> {
        const waiting = this.gate;
        const reply = await super.sessions(deviceId);
        await waiting;
        return reply;
      }
    }
    const fleet = new GatedFleet([
      machine("a", { capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.exitStatus] }),
    ]);
    const { clock, scheduler, put } = setup(fleet);
    await put("t", { assignment: ON_A });
    await put("dep", { state: "queued", spec: spec({ deps: [{ task: "t", after: "merged" }] }) });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [dying] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();

    // The next read is begun before the deadline and answers after it, with the exit.
    let release = (): void => {};
    fleet.gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: ["t"], progress: [progress("t", { exit: 3 })] });
    clock.now += DEFAULT_CONFIG.endingTimeoutMs - 1;
    await scheduler.tick();
    clock.now += 1;
    await scheduler.tick();
    expect(scheduler.task("t")?.state).toBe("running");

    release();
    await scheduler.drain();
    expect(scheduler.task("t")).toMatchObject({ state: "failed", failure: { code: "session_failed" } });
    expect(scheduler.task("dep")).toMatchObject({ state: "failed", failure: { code: "dependency_failed" } });
  });

  test("a disconnected machine's task settles on the deadline alone", async () => {
    const { fleet, clock, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [dying] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    fleet.fleet = [{ ...fleet.fleet[0]!, connected: false }];
    clock.now += DEFAULT_CONFIG.endingTimeoutMs;
    await pass(scheduler);
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "session" });
  });

  test("a leader that took over with nothing deferred settles a task failed from the ledger's exit", async () => {
    const { fleet, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: ["t"], progress: [progress("t", { exit: 1 })] });
    await scheduler.takeover();
    expect(scheduler.task("t")).toMatchObject({ state: "failed", failure: { code: "session_failed" } });
  });

  test("a sweep settles a task failed the same way, with no event ever seen", async () => {
    const { fleet, clock, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: ["t"], progress: [progress("t", { exit: 1 })] });
    clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    await pass(scheduler);
    expect(scheduler.task("t")).toMatchObject({ state: "failed", failure: { code: "session_failed" } });
  });

  test("a sweep settles a vanished task session_closed, and a task waiting on it fails dependency_failed", async () => {
    const { fleet, clock, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await put("dep", { state: "queued", spec: spec({ deps: [{ task: "t", after: "merged" }] }) });
    await scheduler.load();
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [],
      ended: ["t"],
      progress: [progress("t", { vanished: true })],
    });
    clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    await pass(scheduler);
    expect(scheduler.task("t")).toMatchObject({ state: "failed", failure: { code: "session_closed" } });
    expect(scheduler.task("dep")).toMatchObject({ state: "failed", failure: { code: "dependency_failed" } });
  });

  test("a deferred end is dropped when the task is cancelled meanwhile: the deadline settles nothing", async () => {
    const { fleet, clock, scheduler, put } = setup(reporting());
    await put("t", { assignment: ON_A });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [dying] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    expect(await scheduler.cancel("t")).toMatchObject({ ok: true, task: { state: "cancelled" } });
    fleet.sessionCalls.length = 0;
    clock.now += DEFAULT_CONFIG.endingTimeoutMs;
    await pass(scheduler);
    expect(scheduler.task("t")?.state).toBe("cancelled");
    expect(fleet.sessionCalls).toEqual([]);
  });

  test("a machine that disconnects while its task awaits its exit settles it, never `lost`", async () => {
    const config = { ...DEFAULT_CONFIG, lostAfterMs: 1_000 };
    const { fleet, clock, scheduler, put } = setup(reporting(), config);
    await put("t", { assignment: ON_A });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [dying] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    fleet.fleet = [{ ...fleet.fleet[0]!, connected: false }];
    await pass(scheduler);
    clock.now += config.lostAfterMs;
    await pass(scheduler);
    expect(clock.now - NOW).toBeLessThan(config.endingTimeoutMs);
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "session" });
  });

  // The PR's one event never reached the leader, and the machine is gone before any `sessions` read could
  // carry it in `progress`. The daemon's `ended` carries the PR its own launch noted (`EndedTasks.notedPr`);
  // what an older daemon sent, a PR-less `ended`, is the contrast: deferred, then settled `done` by the
  // deadline or the disconnect, releasing the `after: "merged"` dependent.
  describe("a PR whose event was lost, on a machine gone before the exit could be read", () => {
    const capable = [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.exitStatus];
    // Each variant leaves the other path out of reach: the deadline passes while the machine is not yet
    // lost, and the machine is lost long before the deadline.
    const configs = {
      deadline: { ...DEFAULT_CONFIG, lostAfterMs: DEFAULT_CONFIG.endingTimeoutMs * 10 },
      disconnect: { ...DEFAULT_CONFIG, endingTimeoutMs: DEFAULT_CONFIG.lostAfterMs * 10, lostAfterMs: 1_000 },
    } as const;

    async function scenario(gone: "deadline" | "disconnect", carried: string | undefined) {
      const config = configs[gone];
      // `b` is where the dependent would go once released.
      const fleet = new FakeFleet([machine("a", { capabilities: capable }), machine("b", { capabilities: capable })]);
      const { clock, scheduler, put } = setup(fleet, config);
      await put("t", { assignment: ON_A });
      await put("dep", { state: "queued", spec: spec({ deps: [{ task: "t", after: "merged" }] }) });
      await scheduler.load();
      // Gone as the session ends: every `sessions` asked of it fails.
      fleet.fleet = [{ ...fleet.fleet[0]!, connected: false }, fleet.fleet[1]!];
      await scheduler.onSession("t", "ended", FROM_A, carried);
      await scheduler.drain();
      clock.now += gone === "deadline" ? config.endingTimeoutMs : config.lostAfterMs;
      fleet.beat(clock.now);
      await pass(scheduler);
      await pass(scheduler);
      return { fleet, scheduler };
    }

    for (const gone of ["deadline", "disconnect"] as const) {
      test(`past the ${gone}, an ended carrying the noted PR settled on the event awaiting-merge, and the dependent waits`, async () => {
        const { fleet, scheduler } = await scenario(gone, PR);
        expect(scheduler.task("t")).toMatchObject({ state: "awaiting-merge", prUrl: PR });
        expect(fleet.sessionCalls.filter((id) => id === "a")).toEqual([]);
        expect(scheduler.task("dep")?.state).toBe("blocked");
        expect(fleet.spawns).toEqual([]);
      });

      test(`past the ${gone}, a PR-less ended (an older daemon's) settles done and releases the dependent`, async () => {
        const { fleet, scheduler } = await scenario(gone, undefined);
        expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "session" });
        expect(fleet.spawns.map((s) => s.request.taskId)).toEqual(["dep"]);
      });
    }
  });

  test("an end from a machine the task is not on defers nothing: it is not asked about, nor settled", async () => {
    const fleet = new FakeFleet([
      machine("a", { capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.exitStatus] }),
      machine("b", { capabilities: [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.exitStatus] }),
    ]);
    // The first pass sweeps whatever the interval; what is checked is the asking after it.
    const { clock, scheduler, put } = setup(fleet, { ...DEFAULT_CONFIG, sweepIntervalMs: 24 * 60 * 60_000 });
    await put("t", { assignment: ON_A });
    await scheduler.load();
    await scheduler.onSession("t", "ended", { deviceId: "b", pane: "%9" });
    await scheduler.drain();
    fleet.sessionCalls.length = 0;
    clock.now += DEFAULT_CONFIG.endingTimeoutMs;
    await scheduler.tick();
    await scheduler.drain();
    expect(scheduler.task("t")?.state).toBe("running");
    expect(fleet.sessionCalls).toEqual([]);
  });

  test("an end that resolves a reservation places it on the reporting pane, and the answer settles it", async () => {
    const { fleet, scheduler, put } = setup(reporting());
    await put("t", {
      state: "reserved",
      reservation: { deviceId: "a", exclave: "main", clone: "app", expiresAt: NOW + 60_000 },
      reservedAt: NOW,
    });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [dying] });
    await scheduler.onSession("t", "ended", FROM_A);
    await scheduler.drain();
    expect(scheduler.task("t")).toMatchObject({ state: "running", assignment: { deviceId: "a", pane: "%1" } });
    fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: ["t"], progress: [progress("t", { exit: 1 })] });
    await pass(scheduler);
    expect(scheduler.task("t")?.state).toBe("failed");
  });
});

describe("branch-state", () => {
  test("only the task's own machine moves it, and a merge is believed only of a branch with work on it", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A });
    await scheduler.load();
    const state = { taskId: "t", repo: "app", branch: "fix", pushed: false, merged: true, at: NOW };

    await scheduler.onBranchState(state, "b");
    expect(scheduler.task("t")?.branch).toBeUndefined();
    // A fresh branch with no commits is an ancestor of the default branch: `merged`, and no work.
    await scheduler.onBranchState(state, "a");
    expect(scheduler.task("t")).toMatchObject({ state: "running", branch: "fix" });

    await scheduler.onBranchState({ ...state, pushed: true, merged: false }, "a");
    expect(scheduler.task("t")).toMatchObject({ state: "running", pushed: true });
    // `pushed` never goes back: the first pushed report released `after: "opened"` for good.
    await scheduler.onBranchState({ ...state, merged: false }, "a");
    expect(scheduler.task("t")?.pushed).toBe(true);

    await scheduler.onBranchState(state, "a");
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged" });
  });
});

describe("progress, read back", () => {
  test("a leader that takes over after a gap settles an ended session with an open PR as awaiting-merge, and a merged one as done", async () => {
    const { fleet, scheduler, put } = setup();
    await put("open", { assignment: ON_A });
    await put("merged", { assignment: { ...ON_A, pane: "%2" } });
    await put("waiting", { state: "awaiting-merge", assignment: { ...ON_A, pane: "%3" }, prUrl: PR });
    await put("live", { assignment: { ...ON_A, pane: "%4" } });
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [{ id: "%4", window: "w4", repo: "app", path: "/wt/live", taskId: "live" }],
      ended: ["open", "merged", "waiting"],
      progress: [
        progress("open", { prUrl: PR, branch: "open", pushed: true }),
        progress("merged", { prUrl: PR, branch: "merged", pushed: true, merged: true }),
        progress("waiting", { pushed: true, merged: true }),
        progress("live", { prUrl: PR, pushed: true }),
      ],
    });
    await scheduler.takeover();
    expect(scheduler.task("open")).toMatchObject({ state: "awaiting-merge", prUrl: PR, branch: "open", pushed: true });
    expect(scheduler.task("merged")).toMatchObject({ state: "done", doneBy: "merged" });
    expect(scheduler.task("waiting")).toMatchObject({ state: "done", doneBy: "merged" });
    // Still running, but what it reported while no leader listened is on the record.
    expect(scheduler.task("live")).toMatchObject({ state: "running", prUrl: PR, pushed: true });
  });

  test("in a trimmed reply a session-less task with no entry is unknown, and waits", async () => {
    const { fleet, scheduler, put } = setup();
    await put("t", { assignment: ON_A });
    fleet.sessionsReply = () => ({ ok: true, sessions: [], progress: [], progressTrimmed: 3 });
    await scheduler.takeover();
    expect(scheduler.task("t")?.state).toBe("running");
  });

  test("in a trimmed reply a session-less task whose record holds a PR settles by it, freeing its slot", async () => {
    const { fleet, scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    fleet.sessionsReply = () => ({ ok: true, sessions: [], progress: [], progressTrimmed: 3 });
    await scheduler.takeover();
    expect(scheduler.task("t")).toMatchObject({ state: "awaiting-merge", prUrl: PR });

    // A later untrimmed read still settles the merge the trimmed one could not show.
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [],
      progress: [progress("t", { prUrl: PR, branch: "t", pushed: true, merged: true })],
    });
    await scheduler.takeover();
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("a daemon that sends no progress settles a session-less task by the PR its record holds", async () => {
    const { fleet, scheduler, put } = setup();
    await put("withPr", { assignment: ON_A, prUrl: PR });
    await put("without", { assignment: { ...ON_A, pane: "%2" } });
    fleet.sessionsReply = () => ({ ok: true, sessions: [] });
    await scheduler.takeover();
    expect(scheduler.task("withPr")?.state).toBe("awaiting-merge");
    expect(scheduler.task("without")).toMatchObject({ state: "done", doneBy: "session" });
  });

  test("a machine back from an absence has its awaiting-merge tasks read back; a connected one is not asked each pass", async () => {
    const { fleet, scheduler, put } = setup();
    await put("t", { state: "awaiting-merge", assignment: ON_A, prUrl: PR });
    await scheduler.load();
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual([]);

    fleet.fleet = [machine("a", { connected: false })];
    await pass(scheduler);
    fleet.fleet = [machine("a")];
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [],
      progress: [progress("t", { prUrl: PR, pushed: true, merged: true })],
    });
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual(["a"]);
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged" });
  });
});

function branchState(branch: string, fields: { pushed?: boolean; merged?: boolean } = {}): BranchState {
  return { taskId: "t", repo: "app", branch, pushed: fields.pushed ?? false, merged: fields.merged ?? false, at: NOW };
}

describe("branch-state", () => {
  test("a branch switch starts unpushed: the new branch's ancestor-merge is not the old one's PR landing", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR, branch: "feat", pushed: true });
    await scheduler.load();
    await scheduler.onBranchState(branchState("scratch", { merged: true }), "a");
    const task = scheduler.task("t");
    expect(task).toMatchObject({ state: "running", branch: "scratch", prUrl: PR });
    expect(task?.pushed).toBeUndefined();

    // Merged work on the branch it switched to, once pushed there, is believed.
    await scheduler.onBranchState(branchState("scratch", { pushed: true, merged: true }), "a");
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("after a branch switch a second report on the new branch still does not settle it on the old branch's PR", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR, branch: "feat", pushed: true });
    await scheduler.load();
    await scheduler.onBranchState(branchState("scratch", { merged: true }), "a");
    await scheduler.onBranchState(branchState("scratch", { merged: true }), "a");
    expect(scheduler.task("t")).toMatchObject({ state: "running", branch: "scratch", prUrl: PR });
  });

  test("a first-ever report naming a branch counts as its current one: merged without a push does not settle, after a push it does", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await put("u", { assignment: { ...ON_A, pane: "%2" }, prUrl: PR });
    await scheduler.load();
    await scheduler.onBranchState({ ...branchState("x", { merged: true }), taskId: "t" }, "a");
    expect(scheduler.task("t")).toMatchObject({ state: "running", branch: "x" });

    await scheduler.onBranchState({ ...branchState("x", { pushed: true }), taskId: "u" }, "a");
    await scheduler.onBranchState({ ...branchState("x", { merged: true }), taskId: "u" }, "a");
    expect(scheduler.task("u")).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("pushed never reverts within one branch", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, branch: "feat" });
    await scheduler.load();
    await scheduler.onBranchState(branchState("feat", { pushed: true }), "a");
    await scheduler.onBranchState(branchState("feat"), "a");
    expect(scheduler.task("t")?.pushed).toBe(true);
  });

  test("a `here` task's branch is the checkout's: pushed and merged are ignored", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR, spec: spec({ mode: "here" }) });
    await scheduler.load();
    await scheduler.onBranchState(branchState("main", { pushed: true, merged: true }), "a");
    const task = scheduler.task("t");
    expect(task).toMatchObject({ state: "running", branch: "main" });
    expect(task?.pushed).toBeUndefined();
  });
});

describe("the sweep", () => {
  test("applies progress to a live task and reads an awaiting-merge one, so a lost merge is picked up", async () => {
    const { fleet, clock, scheduler, put } = setup();
    await put("live", { assignment: ON_A });
    await put("waiting", { state: "awaiting-merge", assignment: { ...ON_A, pane: "%2" }, prUrl: PR });
    await scheduler.load();
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [{ id: "%1", window: "w1", repo: "app", path: "/wt/live", taskId: "live" }],
      progress: [
        progress("live", { prUrl: PR, branch: "live", pushed: true }),
        progress("waiting", { pushed: true, merged: true }),
      ],
    });
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual([]);

    clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual(["a"]);
    expect(scheduler.task("live")).toMatchObject({ state: "running", prUrl: PR, branch: "live", pushed: true });
    expect(scheduler.task("waiting")).toMatchObject({ state: "done", doneBy: "merged" });
  });
});

describe("the merge clock", () => {
  test("is stamped on entering awaiting-merge only: a record an older leader left there is never given one by a later write", async () => {
    const { fleet, clock, scheduler, put } = setup();
    await put("legacy", { state: "awaiting-merge", assignment: ON_A, prUrl: PR });
    await scheduler.load();
    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [],
      progress: [progress("legacy", { prUrl: PR, branch: "fresh" })],
    });
    clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    await pass(scheduler);
    const task = scheduler.task("legacy");
    expect(task).toMatchObject({ state: "awaiting-merge", branch: "fresh" });
    expect(task?.endedAt).toBeUndefined();
  });
});

describe("the merge clock from a reservation", () => {
  test("an ended event with a PR open on a reserved task starts it", async () => {
    const { clock, scheduler, put } = setup();
    await put("r", {
      state: "reserved",
      reservation: { deviceId: "a", exclave: "main", clone: "app", expiresAt: NOW + 120_000 },
      reservedAt: NOW,
    });
    await scheduler.load();
    clock.now += 3000;
    await scheduler.onSession("r", "ended", FROM_A, PR);
    expect(scheduler.task("r")).toMatchObject({ state: "awaiting-merge", prUrl: PR, endedAt: NOW + 3000 });
  });
});

describe("a `here` task awaiting merge", () => {
  test("is left out of the sweep: no reply can change it", async () => {
    const { fleet, clock, scheduler, put } = setup();
    await put("t", { state: "awaiting-merge", assignment: ON_A, prUrl: PR, spec: spec({ mode: "here" }) });
    await scheduler.load();
    clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    await pass(scheduler);
    expect(fleet.sessionCalls).toEqual([]);
  });
});

describe("a trimmed reply", () => {
  test("leaves a reservation whose id is in `ended` unsettled, as it does a placed task", async () => {
    const { fleet, scheduler, put } = setup();
    const reservation = { deviceId: "a", exclave: "main", clone: "app", expiresAt: NOW - 1 };
    await put("t", { state: "reserved", reservation, reservedAt: NOW - 1000 });
    await scheduler.load();
    fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: ["t"], progress: [], progressTrimmed: 2 });
    await pass(scheduler);
    expect(scheduler.task("t")?.state).toBe("reserved");

    fleet.sessionsReply = () => ({
      ok: true,
      sessions: [],
      ended: ["t"],
      progress: [progress("t", { prUrl: PR })],
      progressTrimmed: 1,
    });
    await pass(scheduler);
    expect(scheduler.task("t")).toMatchObject({ state: "awaiting-merge", prUrl: PR });
  });
});

describe("markDone", () => {
  test("settles every unfinished, unreserved state as done by hand, ending the session of a running, needs-input or reachable lost one", async () => {
    const { fleet, scheduler, put } = setup();
    const states = ["queued", "blocked", "ready", "running", "needs-input", "lost", "awaiting-merge"] as const;
    for (const state of states) {
      // oxlint-disable-next-line no-await-in-loop -- one record per state
      await put(state, { state, ...(["queued", "blocked", "ready"].includes(state) ? {} : { assignment: ON_A }) });
    }
    await scheduler.load();
    for (const state of states) {
      // oxlint-disable-next-line no-await-in-loop -- each settles in turn
      const result = await scheduler.markDone(state);
      expect(result).toMatchObject({ ok: true, task: { id: state, state: "done", doneBy: "manual" } });
    }
    // A done task holds no slot, so its session must not keep running past the caps.
    expect(fleet.despawns).toEqual([
      { deviceId: "a", id: "%1" },
      { deviceId: "a", id: "%1" },
      { deviceId: "a", id: "%1" },
    ]);
  });

  test("a lost task whose machine is away is done with nothing despawned, and marked leftRunning as a cancel marks it", async () => {
    const { fleet, scheduler, put } = setup(new FakeFleet([machine("a", { connected: false })]));
    await put("away", { state: "lost", assignment: ON_A, absentSince: NOW });
    await put("ran", { state: "running", assignment: ON_A });
    await scheduler.load();
    expect(await scheduler.markDone("away")).toMatchObject({
      ok: true,
      task: { state: "done", doneBy: "manual", leftRunning: true },
    });
    expect(fleet.despawns).toEqual([]);
    // Only a lost task: one settled with its session ended is not left running.
    fleet.fleet = [machine("a")];
    const ran = await scheduler.markDone("ran");
    expect(ran.ok ? ran.task.leftRunning : "refused").toBeUndefined();
  });

  test("a session whose ended event lands during the despawn is answered as it finished, or settled by hand when it went to awaiting-merge", async () => {
    let scheduler: Scheduler | undefined;
    let pr: string | undefined;
    class EndsOnExit extends FakeFleet {
      override async despawn(deviceId: string, request: DespawnRequest): Promise<DespawnResponse> {
        const reply = await super.despawn(deviceId, request);
        await scheduler?.onSession("t", "ended", FROM_A, pr);
        return reply;
      }
    }
    const first = setup(new EndsOnExit([machine("a")]));
    scheduler = first.scheduler;
    await first.put("t", { state: "running", assignment: ON_A });
    await scheduler.load();
    expect(await scheduler.markDone("t")).toMatchObject({ ok: true, task: { state: "done" } });

    pr = PR;
    const second = setup(new EndsOnExit([machine("a")]));
    scheduler = second.scheduler;
    await second.put("t", { state: "running", assignment: ON_A });
    await scheduler.load();
    expect(await scheduler.markDone("t")).toMatchObject({ ok: true, task: { state: "done", doneBy: "manual" } });
  });

  test("a running task whose machine refuses the despawn stays running: refused, never marked done over a live session", async () => {
    class Refusing extends FakeFleet {
      override async despawn(): Promise<DespawnResponse> {
        return { ok: false, code: "internal_error", message: "refused" };
      }
    }
    const { scheduler, put } = setup(new Refusing([machine("a")]));
    await put("t", { state: "running", assignment: ON_A });
    await scheduler.load();
    expect(await scheduler.markDone("t")).toEqual({ ok: false, code: "despawn_failed" });
    expect(scheduler.task("t")?.state).toBe("running");
  });

  test("refuses a reserved task as dispatching, a finished one as finished, an unknown id as not_found", async () => {
    const { scheduler, put } = setup();
    await put("res", {
      state: "reserved",
      reservation: { deviceId: "a", exclave: "main", clone: "app", expiresAt: NOW + 60_000 },
      reservedAt: NOW,
    });
    for (const state of ["done", "failed", "cancelled"] as const) {
      // oxlint-disable-next-line no-await-in-loop -- one record per state
      await put(state, { state });
    }
    await scheduler.load();
    expect(await scheduler.markDone("res")).toEqual({ ok: false, code: "dispatching" });
    for (const state of ["done", "failed", "cancelled"]) {
      // oxlint-disable-next-line no-await-in-loop -- one answer per state
      expect(await scheduler.markDone(state)).toEqual({ ok: false, code: "finished" });
    }
    expect(await scheduler.markDone("nope")).toEqual({ ok: false, code: "not_found" });
  });

  test("conflicts that outlast the write attempts are conflict, and the task is unchanged", async () => {
    const { store, scheduler, put } = setup();
    await put("t", { state: "running", assignment: ON_A });
    await scheduler.load();
    for (let i = 0; i < 3; i += 1) store.failNext({ code: "version_conflict" });
    expect(await scheduler.markDone("t")).toEqual({ ok: false, code: "conflict" });
    expect(scheduler.task("t")?.state).toBe("running");
  });

  test("releases an after: merged dependent on the next pass, and a later ended event leaves the task done", async () => {
    const { scheduler, put } = setup();
    await put("pred", { state: "awaiting-merge", assignment: ON_A, prUrl: PR });
    await put("next", { state: "queued", spec: spec({ deps: [{ task: "pred", after: "merged" }] }) });
    await scheduler.load();
    await pass(scheduler);
    expect(scheduler.task("next")?.state).toBe("blocked");

    expect(await scheduler.markDone("pred")).toMatchObject({ ok: true });
    await pass(scheduler);
    expect(scheduler.task("next")?.state).toBe("running");

    await scheduler.onSession("pred", "ended", FROM_A);
    expect(scheduler.task("pred")).toMatchObject({ state: "done", doneBy: "manual" });
  });
});

/** `until: "reported"` (#21), on the pure functions: a merge is recorded and settles nothing; the report, or a clean PR-less exit, does. */
describe("until: reported", () => {
  const running = (until: "merged" | "reported", fields: Partial<Task> = {}): Task => ({
    id: "t",
    spec: spec({ until }),
    state: "running",
    createdAt: NOW,
    assignment: ON_A,
    ...fields,
  });
  const merged = { branch: "b", pushed: true, merged: true } as const;

  test("progressed: a believed merge is recorded, not settled; under merged it still settles", () => {
    expect(progressed(running("reported"), merged)).toMatchObject({ state: "running", merged: true });
    expect(progressed(running("merged"), merged)).toMatchObject({ state: "done", doneBy: "merged" });
    const open = running("reported", { merged: true, branch: "b", pushed: true });
    expect(progressed(open, merged)).toBe(open);
  });

  test("progressed: a merge that is not believed (never pushed) is not recorded", () => {
    const next = progressed(running("reported"), { branch: "b", merged: true });
    expect(next.state).toBe("running");
    expect(next.merged).toBeUndefined();
  });

  test("progressed: the report settles it done by reported; under merged only while it holds no PR", () => {
    expect(progressed(running("reported"), { reported: true })).toMatchObject({ state: "done", doneBy: "reported" });
    const awaiting = running("reported", { state: "awaiting-merge", prUrl: PR });
    expect(progressed(awaiting, { reported: true })).toMatchObject({ state: "done", doneBy: "reported" });
    expect(progressed(running("merged"), { reported: true })).toMatchObject({ state: "done", doneBy: "reported" });
    const withPr = running("merged", { prUrl: PR });
    expect(progressed(withPr, { reported: true })).toBe(withPr);
    // The entry's own PR counts too: it is absorbed before the report is read.
    expect(progressed(running("merged"), { reported: true, prUrl: PR })).toMatchObject({ state: "running", prUrl: PR });
    const passing = running("merged", { successor: "next" });
    expect(progressed(passing, { reported: true })).toBe(passing);
    const waiting = running("merged", { state: "awaiting-merge", prUrl: PR });
    expect(progressed(waiting, { reported: true })).toBe(waiting);
  });

  test("ended: a merge settles it done by merged under either until, one recorded while it ran included", () => {
    // No report can follow an ended session, so a merged `awaiting-merge` task would wait on nothing.
    expect(ended(running("reported", { prUrl: PR }), merged)).toMatchObject({ state: "done", doneBy: "merged" });
    expect(ended(running("merged", { prUrl: PR }), merged)).toMatchObject({ state: "done", doneBy: "merged" });
    const recorded = running("reported", { prUrl: PR, merged: true, branch: "b", pushed: true });
    expect(ended(recorded, { exit: 0 })).toMatchObject({ state: "done", doneBy: "merged" });
    expect(ended(recorded, undefined)).toMatchObject({ state: "done", doneBy: "merged" });
    // The report still comes first; an unmerged PR still waits.
    expect(ended(recorded, { reported: true })).toMatchObject({ state: "done", doneBy: "reported" });
    expect(ended(running("reported", { prUrl: PR }), { exit: 0 })?.state).toBe("awaiting-merge");
  });

  test("progressed: a merge settles an awaiting-merge reported task, whose session can no longer report", () => {
    const awaiting = running("reported", { state: "awaiting-merge", prUrl: PR });
    expect(progressed(awaiting, merged)).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("ended: the report wins, a PR-less clean exit still settles by session, a failed one still fails", () => {
    expect(ended(running("reported", { prUrl: PR }), { reported: true })).toMatchObject({
      state: "done",
      doneBy: "reported",
    });
    expect(ended(running("reported"), { exit: 0 })).toMatchObject({ state: "done", doneBy: "session" });
    expect(ended(running("reported"), { exit: 1 })).toMatchObject({
      state: "failed",
      failure: { code: "session_failed", exit: 1, message: "its session exited with status 1 and did not report done" },
    });
    expect(ended(running("merged"), { exit: 1 })).toMatchObject({
      failure: { message: "its session exited with status 1 and reported no pull request" },
    });
    // Under merged a report settles a PR-less end as under reported, a failed exit included; beside a PR it waits.
    expect(ended(running("merged"), { reported: true })).toMatchObject({ state: "done", doneBy: "reported" });
    expect(ended(running("merged"), { reported: true, exit: 1 })).toMatchObject({ state: "done", doneBy: "reported" });
    expect(ended(running("merged", { prUrl: PR }), { reported: true })?.state).toBe("awaiting-merge");
  });

  test("ended: under reported, an end with no exit known and no report fails continuable, whoever closed it", () => {
    // No entry (evicted, an older daemon), and the daemon's own close (custodian, reap, despawn) with no status.
    for (const entry of [undefined, {}, { branch: "b" }]) {
      expect(ended(running("reported"), entry)).toMatchObject({
        state: "failed",
        failure: {
          code: "session_closed",
          message: "its session ended with no exit status and it did not report done",
        },
      });
    }
    // Under merged nothing changes: a PR-less end with no exit known is done by session, as before.
    expect(ended(running("merged"), undefined)).toMatchObject({ state: "done", doneBy: "session" });
    // What landed still wins over the missing exit.
    expect(ended(running("reported", { merged: true }), undefined)).toMatchObject({ state: "done", doneBy: "merged" });
    expect(ended(running("reported", { successor: "t-next" }), undefined)?.state).toBe("superseded");
  });

  test("ended: a session the caller found gone fails continuable under either until, its cause leading the message", () => {
    for (const until of ["merged", "reported"] as const) {
      const lacked = until === "reported" ? "did not report done" : "reported no pull request";
      expect(ended(running(until), undefined, {}, GONE_UNLISTED)).toMatchObject({
        state: "failed",
        failure: { code: "session_closed", message: `${GONE_UNLISTED} and it ${lacked}` },
      });
    }
    // A known exit outranks the caller's word: the session did end, and how.
    expect(ended(running("merged"), { exit: 0 }, {}, GONE_UNLISTED)).toMatchObject({
      state: "done",
      doneBy: "session",
    });
    expect(ended(running("merged", { prUrl: PR }), undefined, {}, GONE_UNLISTED)?.state).toBe("awaiting-merge");
  });

  test("ended: the OOM verdict rides on the failure beside a SIGKILL only, a false one included", () => {
    expect(ended(running("merged"), { exit: 137, oomKill: false })?.failure).toEqual({
      code: "session_failed",
      message: "its session exited with status 137 and reported no pull request",
      exit: 137,
      oomKill: false,
    });
    expect(ended(running("merged"), { exit: 137 })?.failure).not.toHaveProperty("oomKill");
    expect(ended(running("merged"), { exit: 1, oomKill: true })?.failure).not.toHaveProperty("oomKill");
  });

  test("ended: a vanished window with no exit, PR, merge or report fails session_closed, worded by until; any of those outranks it", () => {
    expect(ended(running("merged"), { vanished: true })).toMatchObject({
      state: "failed",
      failure: {
        code: "session_closed",
        message: "its window was closed before its session ended and it reported no pull request",
      },
    });
    expect(ended(running("reported"), { vanished: true })?.failure?.message).toBe(
      "its window was closed before its session ended and it did not report done",
    );
    expect(ended(running("merged"), { vanished: true })?.failure).not.toHaveProperty("exit");
    expect(ended(running("merged"), { vanished: true, exit: 0 })).toMatchObject({ state: "done", doneBy: "session" });
    expect(ended(running("merged"), { vanished: true, exit: 3 })).toMatchObject({
      failure: { code: "session_failed" },
    });
    expect(ended(running("merged", { prUrl: PR }), { vanished: true })).toMatchObject({ state: "awaiting-merge" });
    expect(ended(running("merged", { prUrl: PR }), { vanished: true, ...merged })).toMatchObject({
      state: "done",
      doneBy: "merged",
    });
    expect(ended(running("reported"), { vanished: true, reported: true })).toMatchObject({
      state: "done",
      doneBy: "reported",
    });
  });

  test("progressed: a vanished entry on a live task changes nothing", () => {
    const live = running("merged");
    expect(progressed(live, { vanished: true })).toBe(live);
  });

  test("branchChange: a live merge is recorded on a reported task", () => {
    const state: BranchState = { taskId: "t", repo: "r", branch: "b", pushed: true, merged: true, at: NOW };
    expect(branchChange(running("reported"), state, "a")).toMatchObject({ state: "running", merged: true });
    expect(branchChange(running("merged"), state, "a")).toMatchObject({ state: "done", doneBy: "merged" });
  });
});

describe("PR status", () => {
  const READ = NOW + 1_000;
  const reading = (state: PrStatus["state"], at = READ, checks?: PrStatus["checks"]): PrStatus => ({
    state,
    ...(checks === undefined ? {} : { checks }),
    at,
  });
  const version = async (store: MemoryQueueStore, id: string): Promise<number | undefined> =>
    (await store.get(id))?.version;

  test("(1) an open reading is recorded; the same one a minute later writes nothing", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("open", READ, "pending"));
    expect(scheduler.task("t")).toMatchObject({ state: "running", pr: { state: "open", checks: "pending", at: READ } });
    const written = await version(store, "t");
    await scheduler.onPrStatus("t", PR, reading("open", READ + 60_000, "pending"));
    expect(await version(store, "t")).toBe(written);
    expect(scheduler.task("t")?.pr?.at).toBe(READ);
  });

  test("(2) the same reading PR_STATUS_REFRESH_MS later refreshes `at`", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("open"));
    const written = await version(store, "t");
    await scheduler.onPrStatus("t", PR, reading("open", READ + PR_STATUS_REFRESH_MS));
    expect(await version(store, "t")).toBe((written ?? 0) + 1);
    expect(scheduler.task("t")?.pr?.at).toBe(READ + PR_STATUS_REFRESH_MS);
  });

  test("(3) changed checks write, and a lost `checks` is dropped, not kept", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("open", READ, "pending"));
    await scheduler.onPrStatus("t", PR, reading("open", READ + 1, "failing"));
    expect(scheduler.task("t")?.pr).toEqual({ state: "open", checks: "failing", at: READ + 1 });
    await scheduler.onPrStatus("t", PR, reading("open", READ + 2));
    expect(scheduler.task("t")?.pr).toEqual({ state: "open", at: READ + 2 });
  });

  test("(4) a reading for another URL than the task's writes nothing, even a merge", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await put("bare", { assignment: { ...ON_A, pane: "%2" } });
    await scheduler.load();
    const written = await version(store, "t");
    await scheduler.onPrStatus("t", "https://github.com/acme/app/pull/8", reading("merged"));
    await scheduler.onPrStatus("bare", PR, reading("merged"));
    expect(await version(store, "t")).toBe(written);
    expect(scheduler.task("t")?.state).toBe("running");
    expect(scheduler.task("bare")).toMatchObject({ state: "running" });
    expect(scheduler.task("bare")?.pr).toBeUndefined();
  });

  test("(5) a merge settles a running, a needs-input, an awaiting-merge and a `here` task with no push; a live session is marked leftRunning", async () => {
    const { scheduler, put } = setup();
    await put("run", { assignment: ON_A, prUrl: PR });
    await put("input", { state: "needs-input", assignment: { ...ON_A, pane: "%2" }, prUrl: PR });
    await put("wait", { state: "awaiting-merge", assignment: { ...ON_A, pane: "%3" }, prUrl: PR });
    await put("here", { assignment: { ...ON_A, pane: "%4" }, prUrl: PR, spec: spec({ mode: "here" }) });
    await scheduler.load();
    for (const id of ["run", "input", "wait", "here"]) {
      await scheduler.onPrStatus(id, PR, reading("merged", READ, "passing"));
      expect(scheduler.task(id)).toMatchObject({ state: "done", doneBy: "merged", pr: { state: "merged" } });
      expect(scheduler.task(id)?.pushed).toBeUndefined();
      expect(scheduler.task(id)?.leftRunning).toBe(id === "wait" ? undefined : true);
    }
  });

  test("(6) a merge on a lost task settles it, marked leftRunning", async () => {
    const { scheduler, put } = setup();
    await put("t", { state: "lost", assignment: ON_A, prUrl: PR, absentSince: NOW });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("merged"));
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged", leftRunning: true });
  });

  test("(6b) a settle by branch state or by hand drops an open reading, read once more; a merge settle keeps its own", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await put("m", { assignment: { ...ON_A, pane: "%2" }, prUrl: PR });
    await scheduler.load();
    for (const id of ["t", "m"]) {
      await scheduler.onPrStatus(id, PR, reading("open", READ, "pending"));
    }
    await scheduler.onBranchState(
      { taskId: "t", repo: "app", branch: "fix", pushed: true, merged: false, at: NOW },
      "a",
    );
    await scheduler.onBranchState(
      { taskId: "t", repo: "app", branch: "fix", pushed: true, merged: true, at: NOW },
      "a",
    );
    await scheduler.markDone("m");
    for (const id of ["t", "m"]) {
      const task = scheduler.task(id);
      expect(task?.state).toBe("done");
      expect(task?.pr).toBeUndefined();
      expect(task === undefined ? false : wantsPrReading(task)).toBe(true);
      await scheduler.onPrStatus(id, PR, reading("merged", READ + 1, "passing"));
      const read = scheduler.task(id);
      expect(read).toMatchObject({ state: "done", pr: { state: "merged", checks: "passing", at: READ + 1 } });
      expect(read === undefined ? true : wantsPrReading(read)).toBe(false);
    }
    expect(scheduler.task("t")?.doneBy).toBe("merged");
    expect(scheduler.task("m")?.doneBy).toBe("manual");
  });

  test("(7) under until: reported a merge is recorded, settles nothing, and releases an after-merged dependent", async () => {
    const { fleet, scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR, spec: spec({ until: "reported" }) });
    await put("dep", { state: "queued", spec: spec({ deps: [{ task: "t", after: "merged" }] }) });
    await scheduler.load();
    await pass(scheduler);
    expect(fleet.spawns).toEqual([]);
    await scheduler.onPrStatus("t", PR, reading("merged"));
    expect(scheduler.task("t")).toMatchObject({ state: "running", merged: true, pr: { state: "merged" } });
    expect(scheduler.task("t")?.doneBy).toBeUndefined();
    await pass(scheduler);
    expect(fleet.spawns.map((s) => s.request.taskId)).toEqual(["dep"]);
  });

  test("(7a) under until: reported a merge settles an awaiting-merge task done, and its after-done dependent starts", async () => {
    const { fleet, scheduler, put } = setup();
    await put("t", { state: "awaiting-merge", assignment: ON_A, prUrl: PR, spec: spec({ until: "reported" }) });
    await put("dep", { state: "queued", spec: spec({ deps: [{ task: "t", after: "done" }] }) });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("merged"));
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged", pr: { state: "merged" } });
    expect(scheduler.task("t")?.leftRunning).toBeUndefined();
    await pass(scheduler);
    expect(fleet.spawns.map((s) => s.request.taskId)).toEqual(["dep"]);
  });

  test("(7a') one already stuck with its merge recorded and an unchanged merged reading is settled on the next read", async () => {
    const { scheduler, put } = setup();
    await put("t", {
      state: "awaiting-merge",
      prUrl: PR,
      merged: true,
      pr: reading("merged", NOW),
      spec: spec({ until: "reported" }),
    });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("merged", NOW));
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("(7b) a second identical merged reading a minute later on that task writes nothing", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: PR, spec: spec({ until: "reported" }) });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("merged"));
    const written = await version(store, "t");
    await scheduler.onPrStatus("t", PR, reading("merged", READ + 60_000));
    expect(await version(store, "t")).toBe(written);
  });

  test("(7c) nor does one past the refresh window: a merged chip never greys, so it needs no refresh", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: PR, spec: spec({ until: "reported" }) });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("merged"));
    const written = await version(store, "t");
    await scheduler.onPrStatus("t", PR, reading("merged", READ + 6 * 60_000));
    expect(await version(store, "t")).toBe(written);
    expect(scheduler.task("t")?.pr?.at).toBe(READ);
  });

  test("(7d) a merge into a non-default branch is recorded, settles nothing and releases no dependent", async () => {
    const { fleet, scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await put("wait", { state: "awaiting-merge", assignment: { ...ON_A, pane: "%2" }, prUrl: PR });
    await put("rep", { assignment: { ...ON_A, pane: "%3" }, prUrl: PR, spec: spec({ until: "reported" }) });
    await put("dep", { state: "queued", spec: spec({ deps: [{ task: "wait", after: "merged" }] }) });
    await scheduler.load();
    const stacked: PrStatus = { state: "merged", stacked: true, at: READ };
    for (const id of ["t", "wait", "rep"]) await scheduler.onPrStatus(id, PR, stacked);
    expect(scheduler.task("t")).toMatchObject({ state: "running", pr: stacked });
    expect(scheduler.task("wait")).toMatchObject({ state: "awaiting-merge", pr: stacked });
    expect(scheduler.task("rep")).toMatchObject({ state: "running", pr: stacked });
    expect(scheduler.task("rep")?.merged).toBeUndefined();
    await pass(scheduler);
    expect(fleet.spawns).toEqual([]);
    // The same PR read again at the default branch (retargeted, or its parent landed) settles as any merge does.
    await scheduler.onPrStatus("t", PR, reading("merged", READ + 1_000));
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged" });
    expect(scheduler.task("t")?.pr).toEqual({ state: "merged", at: READ + 1_000 });
    // An ended session parked on a stacked merge is unstuck the same way (a stack merged in cascade).
    await scheduler.onPrStatus("wait", PR, reading("merged", READ + 1_000));
    expect(scheduler.task("wait")).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("(8) closed is recorded and moves nothing", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("closed"));
    expect(scheduler.task("t")).toMatchObject({ state: "running", pr: { state: "closed" } });
  });

  test("(9) a finished task read as merged, a waiting and a reserved task are left alone", async () => {
    const { scheduler, put, store } = setup();
    await put("done", { state: "done", doneBy: "manual", prUrl: PR, pr: reading("merged", NOW) });
    await put("queued", { state: "queued", prUrl: PR });
    await put("reserved", { state: "reserved", prUrl: PR });
    await scheduler.load();
    const ids = ["done", "queued", "reserved"];
    const before = await Promise.all(ids.map((id) => version(store, id)));
    for (const id of ids) await scheduler.onPrStatus(id, PR, reading("closed"));
    expect(await Promise.all(ids.map((id) => version(store, id)))).toEqual(before);
    expect(scheduler.task("done")?.pr).toEqual(reading("merged", NOW));
  });

  test("(9b) a finished task with no reading takes one, once, and nothing else moves", async () => {
    const { fleet, scheduler, put, store } = setup();
    await put("done", { state: "done", doneBy: "manual", prUrl: PR });
    await put("failed", { state: "failed", prUrl: PR, spec: spec({ until: "reported" }) });
    await put("dep", { state: "queued", spec: spec({ deps: [{ task: "failed", after: "merged" }] }) });
    await scheduler.load();
    await scheduler.onPrStatus("done", PR, reading("merged"));
    await scheduler.onPrStatus("failed", PR, reading("merged"));
    expect(scheduler.task("done")).toMatchObject({ state: "done", doneBy: "manual", pr: { state: "merged" } });
    expect(scheduler.task("failed")).toMatchObject({ state: "failed", pr: { state: "merged" } });
    expect(scheduler.task("failed")?.merged).toBeUndefined();
    const written = await version(store, "done");
    await scheduler.onPrStatus("done", PR, reading("closed", READ + PR_STATUS_REFRESH_MS));
    expect(await version(store, "done")).toBe(written);
    await pass(scheduler);
    expect(fleet.spawns).toEqual([]);
  });

  test("(9c) a finished task holding a stale open reading takes a merged one, and nothing else moves", async () => {
    const { fleet, scheduler, put } = setup();
    await put("done", {
      state: "done",
      doneBy: "reported",
      prUrl: PR,
      pr: { ...reading("open", NOW), checks: "pending" },
    });
    await scheduler.load();
    await scheduler.onPrStatus("done", PR, reading("merged"));
    expect(scheduler.task("done")).toMatchObject({ state: "done", doneBy: "reported", pr: { state: "merged" } });
    await pass(scheduler);
    expect(fleet.spawns).toEqual([]);
  });

  test("(10) a reading whose clock is behind the stored one still settles a merge and refreshes an unchanged one", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: PR });
    await put("u", { assignment: { ...ON_A, pane: "%2" }, prUrl: PR });
    await scheduler.load();
    await scheduler.onPrStatus("t", PR, reading("open", READ + 600_000));
    await scheduler.onPrStatus("t", PR, reading("open", READ));
    expect(scheduler.task("t")?.pr?.at).toBe(READ);
    await scheduler.onPrStatus("u", PR, reading("open", READ + 600_000));
    await scheduler.onPrStatus("u", PR, reading("merged", READ));
    expect(scheduler.task("u")).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("(11) a session event that moves prUrl drops the reading", async () => {
    const { scheduler, put } = setup();
    const next = "https://github.com/acme/app/pull/9";
    await put("t", { assignment: ON_A, prUrl: PR, pr: reading("open") });
    await scheduler.load();
    await scheduler.onSession("t", "busy", FROM_A, next);
    expect(scheduler.task("t")).toMatchObject({ state: "running", prUrl: next });
    expect(scheduler.task("t")?.pr).toBeUndefined();
  });

  test("prBound keeps a reading while prUrl stays, drops it when prUrl moves", () => {
    const before: Task = { id: "t", spec: spec(), state: "running", createdAt: NOW, prUrl: PR, pr: reading("open") };
    expect(prBound(before, { ...before, branch: "b" })).toEqual({ ...before, branch: "b" });
    const moved = prBound(before, { ...before, prUrl: "https://github.com/acme/app/pull/9" });
    expect(moved.pr).toBeUndefined();
    expect(moved.prUrl).toBe("https://github.com/acme/app/pull/9");
  });
});

describe("PR status, the blocked-state fields", () => {
  const H1 = "1".repeat(40);
  const H2 = "2".repeat(40);
  const waiting = (fields: Partial<Task> = {}): Task => ({
    id: "t",
    spec: spec(),
    state: "awaiting-merge",
    createdAt: NOW,
    assignment: ON_A,
    prUrl: PR,
    ...fields,
  });
  const wide: PrStatus = {
    state: "open",
    checks: "failing",
    head: H1,
    required: "failing",
    failing: ["checks"],
    merge: "blocked",
    reviewRequested: true,
    at: NOW,
  };

  test("a reading keeps every field on an awaiting-merge task", () => {
    expect(prChange(waiting(), PR, wide)?.pr).toEqual(wide);
  });

  test("a new head alone writes, however fresh the stored reading", () => {
    const stored = waiting({ pr: wide });
    expect(prChange(stored, PR, { ...wide, at: NOW + 1_000 })).toBeNull();
    expect(prChange(stored, PR, { ...wide, head: H2, at: NOW + 1_000 })?.pr?.head).toBe(H2);
    expect(prChange(stored, PR, { ...wide, failing: ["other"], at: NOW + 1_000 })?.pr?.failing).toEqual(["other"]);
    expect(prChange(stored, PR, { ...wide, armed: true, at: NOW + 1_000 })?.pr?.armed).toBe(true);
  });

  test("a finished task keeps only what its chip shows", () => {
    const finished = waiting({ state: "failed", failure: { code: "merge_expired", message: "expired" } });
    expect(prChange(finished, PR, wide)?.pr).toEqual({ state: "open", checks: "failing", at: NOW });
  });

  test("finishing drops the alert stamp, and a move that does not finish keeps it", () => {
    const stamped = waiting({ pr: wide, prAlert: { reason: "checks", head: H1, at: NOW } });
    expect(advance(stamped, "cancelled")).not.toHaveProperty("prAlert");
    expect(advance(stamped, "done", { doneBy: "manual" })).not.toHaveProperty("prAlert");
    expect(advance(stamped, "failed", { failure: { code: "merge_expired", message: "x" } })).not.toHaveProperty(
      "prAlert",
    );
    expect(advance(waiting({ state: "running", prAlert: stamped.prAlert }), "needs-input").prAlert).toEqual(
      stamped.prAlert,
    );
  });
});

describe("a task that opened several PRs", () => {
  const READ = NOW + 1_000;
  const reading = (state: PrStatus["state"], at = READ): PrStatus => ({ state, at });
  const pull = (n: number): string => `https://github.com/acme/app/pull/${n}`;
  const version = async (store: MemoryQueueStore, id: string): Promise<number | undefined> =>
    (await store.get(id))?.version;

  test("an ended carrying the daemon's noted PR settles on the right primary: a held one moves nothing, a lost one is appended", async () => {
    const { scheduler, put } = setup();
    // Fell back to #5 after #6 closed; the daemon's ledger still holds #6, its session's newest report.
    await put("fell", {
      assignment: ON_A,
      prUrl: pull(5),
      prs: [{ url: pull(5) }, { url: pull(6), closed: true }],
    });
    // #6's own event never arrived: the leader holds #5 alone.
    await put("lost", { assignment: { ...ON_A, pane: "%2" }, prUrl: pull(5) });
    await scheduler.load();
    await scheduler.onSession("fell", "ended", FROM_A, pull(6));
    await scheduler.onSession("lost", "ended", { deviceId: "a", pane: "%2" }, pull(6));
    expect(scheduler.task("fell")).toMatchObject({
      state: "awaiting-merge",
      prUrl: pull(5),
      prs: [{ url: pull(5) }, { url: pull(6), closed: true }],
    });
    expect(scheduler.task("lost")).toMatchObject({
      state: "awaiting-merge",
      prUrl: pull(6),
      prs: [{ url: pull(5) }, { url: pull(6) }],
    });
  });

  test("folding the newer PR into the older one leaves the task on the older: re-reports don't move it back, and its merge settles", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A });
    await scheduler.load();
    await scheduler.onSession("t", "busy", FROM_A, pull(5));
    // One PR: `prUrl` says it all, so no list is written.
    expect(scheduler.task("t")?.prUrl).toBe(pull(5));
    expect(scheduler.task("t")?.prs).toBeUndefined();
    await scheduler.onSession("t", "busy", FROM_A, pull(6));
    expect(scheduler.task("t")).toMatchObject({ prUrl: pull(6), prs: [{ url: pull(5) }, { url: pull(6) }] });

    await scheduler.onPrStatus("t", pull(6), reading("closed"));
    expect(scheduler.task("t")).toMatchObject({
      state: "running",
      prUrl: pull(5),
      prs: [{ url: pull(5) }, { url: pull(6), closed: true }],
    });
    // The closed PR's reading spoke for #6 alone.
    expect(scheduler.task("t")?.pr).toBeUndefined();

    // The session's mod keeps reporting the newest PR it saw.
    const fallen = await version(store, "t");
    await scheduler.onSession("t", "busy", FROM_A, pull(6));
    await scheduler.onSession("t", "needs-input", FROM_A, pull(6));
    await scheduler.onSession("t", "busy", FROM_A, pull(5));
    expect(await version(store, "t")).toBe((fallen ?? 0) + 2);
    expect(scheduler.task("t")).toMatchObject({ state: "running", prUrl: pull(5) });
    const task = scheduler.task("t");
    if (task === undefined) throw new Error("no task");
    expect(progressed(task, { prUrl: pull(6) })).toBe(task);

    await scheduler.onPrStatus("t", pull(5), reading("merged"));
    expect(scheduler.task("t")).toMatchObject({
      state: "done",
      doneBy: "merged",
      leftRunning: true,
      prUrl: pull(5),
      pr: { state: "merged" },
    });
  });

  test("a reopen clears the flag and the newer PR is primary again; with every PR closed the newest is", async () => {
    const { scheduler, put } = setup();
    const prs = [{ url: pull(5) }, { url: pull(6), closed: true as const }];
    await put("t", { assignment: ON_A, prUrl: pull(5), prs });
    await scheduler.load();
    await scheduler.onPrStatus("t", pull(6), reading("open"));
    expect(scheduler.task("t")).toMatchObject({ prUrl: pull(6), prs: [{ url: pull(5) }, { url: pull(6) }] });
    expect(scheduler.task("t")?.prs?.[1]?.closed).toBeUndefined();

    await scheduler.onPrStatus("t", pull(6), reading("closed"));
    expect(scheduler.task("t")?.prUrl).toBe(pull(5));
    await scheduler.onPrStatus("t", pull(5), reading("closed"));
    expect(scheduler.task("t")).toMatchObject({
      state: "running",
      prUrl: pull(6),
      prs: [
        { url: pull(5), closed: true },
        { url: pull(6), closed: true },
      ],
    });
  });

  test("a reading of a PR that is not the primary writes only when its flags change: a merge flags it for good and settles nothing while the primary is open", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: pull(6), prs: [{ url: pull(5) }, { url: pull(6) }] });
    await scheduler.load();
    const written = await version(store, "t");
    await scheduler.onPrStatus("t", pull(5), reading("open"));
    await scheduler.onPrStatus("t", pull(7), reading("closed"));
    expect(await version(store, "t")).toBe(written);
    await scheduler.onPrStatus("t", pull(5), reading("merged"));
    expect(await version(store, "t")).toBe((written ?? 0) + 1);
    // Merged is for good: no later reading of it writes again.
    await scheduler.onPrStatus("t", pull(5), reading("merged", READ + PR_STATUS_REFRESH_MS));
    await scheduler.onPrStatus("t", pull(5), reading("closed"));
    expect(await version(store, "t")).toBe((written ?? 0) + 1);
    expect(scheduler.task("t")).toMatchObject({
      state: "running",
      prUrl: pull(6),
      prs: [{ url: pull(5), merged: true }, { url: pull(6) }],
    });
    expect(scheduler.task("t")?.pr).toBeUndefined();
  });

  test("the primary's own closed reading with no PR to fall back to is recorded, its flag beside it", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: pull(6), prs: [{ url: pull(5), closed: true }, { url: pull(6) }] });
    await scheduler.load();
    await scheduler.onPrStatus("t", pull(6), reading("closed"));
    expect(scheduler.task("t")).toMatchObject({
      prUrl: pull(6),
      prs: [
        { url: pull(5), closed: true },
        { url: pull(6), closed: true },
      ],
      pr: { state: "closed" },
    });
  });

  test("a lone PR read closed keeps its flag, so a second one reported later settles on its own reading without flip-flopping", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: pull(6) });
    await scheduler.load();
    await scheduler.onPrStatus("t", pull(6), reading("closed"));
    expect(scheduler.task("t")).toMatchObject({ prUrl: pull(6), prs: [{ url: pull(6), closed: true }] });
    await scheduler.onSession("t", "busy", FROM_A, pull(7));
    expect(scheduler.task("t")).toMatchObject({
      prUrl: pull(7),
      prs: [{ url: pull(6), closed: true }, { url: pull(7) }],
    });
    await scheduler.onPrStatus("t", pull(7), reading("closed"));
    expect(scheduler.task("t")).toMatchObject({ prUrl: pull(7), pr: { state: "closed" } });
    const settled = await version(store, "t");
    await scheduler.onPrStatus("t", pull(6), reading("closed"));
    expect(await version(store, "t")).toBe(settled);
  });

  test("a reopen of the only flagged PR drops its list; a reading that makes its PR primary is applied", async () => {
    const { scheduler, put } = setup();
    await put("t", { assignment: ON_A, prUrl: pull(6), prs: [{ url: pull(6), closed: true }] });
    await scheduler.load();
    await scheduler.onPrStatus("t", pull(6), reading("open"));
    expect(scheduler.task("t")?.prs).toBeUndefined();
    expect(scheduler.task("t")).toMatchObject({ prUrl: pull(6), pr: { state: "open" } });

    await put("u", { assignment: ON_A, prUrl: pull(5), prs: [{ url: pull(5) }, { url: pull(6), closed: true }] });
    await scheduler.load();
    // Reopened and merged: flagged, and the task now waits on #5, the one still open.
    await scheduler.onPrStatus("u", pull(6), reading("merged"));
    expect(scheduler.task("u")).toMatchObject({
      prUrl: pull(5),
      state: "running",
      prs: [{ url: pull(5) }, { url: pull(6), merged: true }],
    });
    await scheduler.onPrStatus("u", pull(5), reading("merged"));
    expect(scheduler.task("u")).toMatchObject({
      prUrl: pull(5),
      state: "done",
      prs: [{ url: pull(5) }, { url: pull(6), merged: true }],
      pr: { state: "merged" },
    });
  });

  test("a task with two open PRs settles on the second merge, not the first, whichever lands first", async () => {
    const { scheduler, put } = setup();
    const prs = [{ url: pull(5) }, { url: pull(6) }];
    await put("newer", { assignment: ON_A, prUrl: pull(6), prs });
    await put("older", { assignment: { ...ON_A, pane: "%2" }, prUrl: pull(6), prs });
    await put("waiting", { state: "awaiting-merge", prUrl: pull(6), prs });
    await scheduler.load();

    // The primary lands first: it is flagged, and the task moves to the one still open, its reading dropped.
    await scheduler.onPrStatus("newer", pull(6), reading("merged"));
    expect(scheduler.task("newer")).toMatchObject({
      state: "running",
      prUrl: pull(5),
      prs: [{ url: pull(5) }, { url: pull(6), merged: true }],
    });
    expect(scheduler.task("newer")?.pr).toBeUndefined();
    expect(scheduler.task("newer")?.merged).toBeUndefined();
    await scheduler.onPrStatus("newer", pull(5), reading("open"));
    expect(scheduler.task("newer")).toMatchObject({ state: "running", pr: { state: "open" } });
    await scheduler.onPrStatus("newer", pull(5), reading("merged", READ + 1));
    expect(scheduler.task("newer")).toMatchObject({
      state: "done",
      doneBy: "merged",
      leftRunning: true,
      prUrl: pull(5),
      pr: { state: "merged" },
    });

    // The older lands first: flagged, the primary stays; the primary's merge settles.
    await scheduler.onPrStatus("older", pull(5), reading("merged"));
    expect(scheduler.task("older")).toMatchObject({ state: "running", prUrl: pull(6) });
    await scheduler.onPrStatus("older", pull(6), reading("merged"));
    expect(scheduler.task("older")).toMatchObject({ state: "done", doneBy: "merged", pr: { state: "merged" } });

    await scheduler.onPrStatus("waiting", pull(6), reading("merged"));
    expect(scheduler.task("waiting")).toMatchObject({ state: "awaiting-merge", prUrl: pull(5) });
    await scheduler.onPrStatus("waiting", pull(5), reading("merged"));
    expect(scheduler.task("waiting")).toMatchObject({ state: "done", doneBy: "merged" });
    expect(scheduler.task("waiting")?.leftRunning).toBeUndefined();
  });

  test("a PR merged stacked is flagged and settles nothing itself; the merge into the default branch settles", async () => {
    const { scheduler, put } = setup();
    await put("t", { state: "awaiting-merge", prUrl: pull(6), prs: [{ url: pull(5) }, { url: pull(6) }] });
    await put("u", {
      state: "awaiting-merge",
      prUrl: pull(6),
      prs: [{ url: pull(5), closed: true }, { url: pull(6) }],
    });
    await scheduler.load();
    const stacked: PrStatus = { ...reading("merged"), stacked: true };
    await scheduler.onPrStatus("t", pull(5), stacked);
    expect(scheduler.task("t")).toMatchObject({
      state: "awaiting-merge",
      prs: [{ url: pull(5), merged: true }, { url: pull(6) }],
    });
    await scheduler.onPrStatus("t", pull(6), reading("merged"));
    expect(scheduler.task("t")).toMatchObject({ state: "done", doneBy: "merged", prUrl: pull(6) });
    // The primary itself merged stacked, nothing else open: recorded, and nothing settles until it lands.
    await scheduler.onPrStatus("u", pull(6), stacked);
    expect(scheduler.task("u")).toMatchObject({ state: "awaiting-merge", prUrl: pull(6), pr: { stacked: true } });
    await scheduler.onPrStatus("u", pull(6), reading("merged", READ + 1));
    expect(scheduler.task("u")).toMatchObject({
      state: "done",
      prs: [{ url: pull(5), closed: true }, { url: pull(6) }],
    });
  });

  test("a PR closed unmerged counts as finished once one merged; none merged settles nothing", async () => {
    const { scheduler, put } = setup();
    await put("t", { state: "awaiting-merge", prUrl: pull(6), prs: [{ url: pull(5) }, { url: pull(6) }] });
    await scheduler.load();
    await scheduler.onPrStatus("t", pull(6), reading("closed"));
    await scheduler.onPrStatus("t", pull(5), reading("closed"));
    expect(scheduler.task("t")).toMatchObject({ state: "awaiting-merge", prUrl: pull(6) });
    // One reopened and merged: nothing open is left. The settling merge is unflagged: it is the primary.
    await scheduler.onPrStatus("t", pull(5), reading("merged"));
    expect(scheduler.task("t")).toMatchObject({
      state: "done",
      doneBy: "merged",
      prUrl: pull(5),
      prs: [{ url: pull(5) }, { url: pull(6), closed: true }],
      pr: { state: "merged" },
    });
  });

  test("closing the last open PR leaves a merged one the primary, whose next reading settles the task", async () => {
    const { scheduler, put } = setup();
    await put("t", {
      state: "awaiting-merge",
      prUrl: pull(6),
      prs: [{ url: pull(5), merged: true }, { url: pull(6) }],
    });
    await scheduler.load();
    await scheduler.onPrStatus("t", pull(6), reading("closed"));
    expect(scheduler.task("t")).toMatchObject({ state: "awaiting-merge", prUrl: pull(5) });
    const moved = scheduler.task("t");
    if (moved === undefined) throw new Error("no task");
    expect(wantsPrReading(moved)).toBe(true);
    await scheduler.onPrStatus("t", pull(5), reading("merged", READ + 1));
    expect(scheduler.task("t")).toMatchObject({
      state: "done",
      doneBy: "merged",
      prUrl: pull(5),
      prs: [{ url: pull(5) }, { url: pull(6), closed: true }],
      pr: { state: "merged" },
    });
  });

  test("under until: reported only the last merge is recorded, and an ended session's task settles on it", async () => {
    const { scheduler, put } = setup();
    const reported = spec({ until: "reported" });
    const prs = [{ url: pull(5) }, { url: pull(6) }];
    await put("t", { spec: reported, assignment: ON_A, prUrl: pull(6), prs });
    await scheduler.load();
    await scheduler.onPrStatus("t", pull(6), reading("merged"));
    expect(scheduler.task("t")?.merged).toBeUndefined();
    await scheduler.onPrStatus("t", pull(5), reading("merged"));
    expect(scheduler.task("t")).toMatchObject({ state: "running", merged: true });
  });

  test("a branch's merge settles a task holding one PR not read closed, never one with two", async () => {
    const merged = { branch: "b", pushed: true, merged: true } as const;
    const base = { assignment: ON_A, branch: "b", pushed: true as const };
    const two: Task = { id: "t", spec: spec(), state: "running", createdAt: NOW, ...base, prUrl: pull(6) };
    const open = { ...two, prs: [{ url: pull(5) }, { url: pull(6) }] };
    expect(progressed(open, merged)).toMatchObject({ state: "running" });
    expect(ended(open, merged)).toMatchObject({ state: "awaiting-merge" });
    const landed = { ...two, prUrl: pull(5), prs: [{ url: pull(5) }, { url: pull(6), merged: true as const }] };
    expect(progressed(landed, merged)).toMatchObject({ state: "running" });
    const folded = { ...two, prUrl: pull(5), prs: [{ url: pull(5) }, { url: pull(6), closed: true as const }] };
    expect(progressed(folded, merged)).toMatchObject({ state: "done", doneBy: "merged" });
    expect(ended(folded, merged)).toMatchObject({ state: "done", doneBy: "merged" });
  });

  test("a reported URL too long to share a list leaves no stale list beside it, in memory or stored", async () => {
    const { scheduler, put, store } = setup();
    await put("t", { assignment: ON_A, prUrl: pull(2), prs: [{ url: pull(1) }, { url: pull(2) }] });
    await scheduler.load();
    const longer = `https://github.com/acme/${"r".repeat(TASK_PRS_MAX_LENGTH)}/pull/4`;
    await scheduler.onSession("t", "busy", FROM_A, longer);
    expect(scheduler.task("t")?.prUrl).toBe(longer);
    expect(scheduler.task("t")?.prs).toBeUndefined();
    expect(JSON.stringify(await store.get("t"))).not.toContain(pull(1));
  });

  test("a record from an older leader, prUrl alone, gains its list on the next new PR", () => {
    const task: Task = { id: "t", spec: spec(), state: "running", createdAt: NOW, prUrl: pull(5) };
    expect(reportedPr(task, pull(5))).toEqual({});
    expect(reportedPr(task, pull(6))).toEqual({ prUrl: pull(6), prs: [{ url: pull(5) }, { url: pull(6) }] });
  });

  test("the list is capped, oldest finished one dropped first, then the oldest, and the primary never", () => {
    const urls = Array.from({ length: TASK_PRS_MAX }, (_, i) => pull(i + 1));
    const full: Task = {
      id: "t",
      spec: spec(),
      state: "running",
      createdAt: NOW,
      prUrl: pull(1),
      // Every one but the oldest closed: it is the primary.
      prs: urls.map((url, i) => (i === 0 ? { url } : { url, closed: true as const })),
    };
    const next = reportedPr(full, pull(99));
    expect(next.prUrl).toBe(pull(99));
    // The oldest is still open: dropping it would let the task settle with it open.
    expect(next.prs?.map((pr) => pr.url)).toEqual([pull(1), ...urls.slice(2), pull(99)]);
    const open: Task = { ...full, prUrl: pull(TASK_PRS_MAX), prs: urls.map((url) => ({ url })) };
    expect(reportedPr(open, pull(99)).prs?.map((pr) => pr.url)).toEqual([...urls.slice(1), pull(99)]);

    // Past the length bound the oldest go until it fits; a primary longer than the bound alone leaves no list.
    const long = (n: number): string => `https://github.com/acme/${"r".repeat(TASK_PRS_MAX_LENGTH - 80)}/pull/${n}`;
    const two: Task = { ...full, prUrl: pull(2), prs: [{ url: pull(1) }, { url: pull(2) }] };
    expect(reportedPr(two, long(3))).toEqual({ prUrl: long(3), prs: [{ url: pull(2) }, { url: long(3) }] });
    const longer = `https://github.com/acme/${"r".repeat(TASK_PRS_MAX_LENGTH)}/pull/4`;
    expect(reportedPr(two, longer)).toEqual({ prUrl: longer });
  });
});

describe("a finishing transition and the task's PR reading", () => {
  const open: PrStatus = { state: "open", checks: "pending", at: NOW };
  const merged: PrStatus = { state: "merged", at: NOW };
  const base = (fields: Partial<Task> = {}): Task => ({
    id: "t",
    spec: spec({ until: "reported" }),
    state: "running",
    createdAt: NOW,
    assignment: ON_A,
    prUrl: PR,
    ...fields,
  });
  const FAR = NOW + 365 * 24 * 60 * 60_000;
  // Each path to a finished state, from a task carrying `pr`.
  const finishes: Record<string, (pr: PrStatus) => Task> = {
    cancel: (pr) => advance(base({ pr }), "cancelled"),
    "expiry to failed": (pr) => expiry(base({ pr, state: "awaiting-merge" }), FAR, DEFAULT_CONFIG) ?? base({ pr }),
    "ended, done by session": (pr) => ended(base({ pr, prUrl: undefined }), undefined),
    "ended, session_failed": (pr) => ended(base({ pr, prUrl: undefined }), { exit: 1 }),
    "report settle": (pr) => progressed(base({ pr }), { reported: true }),
  };

  for (const [name, finish] of Object.entries(finishes)) {
    test(`${name}: an open reading is dropped, a merged one kept`, () => {
      const dropped = finish(open);
      expect(TASK_PHASES[dropped.state]).toBe("finished");
      expect(dropped.pr).toBeUndefined();
      expect(wantsPrReading(dropped)).toBe(dropped.prUrl !== undefined);
      const kept = finish(merged);
      expect(TASK_PHASES[kept.state]).toBe("finished");
      expect(kept.pr).toEqual(merged);
    });
  }

  test("a transition that does not finish keeps any reading", () => {
    expect(advance(base({ pr: open }), "needs-input").pr).toEqual(open);
    expect(ended(base({ pr: open }), undefined)).toMatchObject({ state: "awaiting-merge", pr: open });
  });
});

/** A pass whose close has not landed (`Task.successor`): every settle path goes through `ended`, which keeps the work's end in the successor. */
describe("ended: a task carrying a successor", () => {
  const passed = (fields: Partial<Task> = {}): Task => ({
    id: "t",
    spec: spec(),
    state: "running",
    createdAt: NOW,
    assignment: ON_A,
    successor: "s",
    ...fields,
  });

  test("settles superseded with the successor kept, with or without a PR or a clean exit", () => {
    expect(ended(passed(), undefined)).toMatchObject({ state: "superseded", successor: "s" });
    expect(ended(passed({ prUrl: PR }), undefined)).toMatchObject({ state: "superseded", successor: "s" });
    expect(ended(passed(), { exit: 0 })).toMatchObject({ state: "superseded", successor: "s" });
  });

  test("a merged branch with work on it still settles done, and the report wins too", () => {
    const merged = { branch: "b", pushed: true, merged: true } as const;
    expect(ended(passed(), merged)).toMatchObject({ state: "done", doneBy: "merged" });
    expect(ended(passed({ spec: spec({ until: "reported" }) }), { reported: true })).toMatchObject({
      state: "done",
      doneBy: "reported",
    });
  });
});
