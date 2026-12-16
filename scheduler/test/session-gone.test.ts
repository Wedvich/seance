import { describe, expect, test } from "bun:test";
import { CAPABILITIES, continueOffer, type Task, type TaskProgress } from "@seance/shared";
import { GONE_CONTINUED, GONE_UNLISTED } from "../src/done.ts";
import { DEFAULT_CONFIG, MemoryQueueStore, Scheduler } from "../src/index.ts";
import type { TaskSessionsReply } from "../src/ports.ts";
import { enqueue, FakeFleet, machine, NOW, readerChecked, spec } from "./fixtures.ts";

/**
 * A machine that loses every session while it is away (WSL's VM restarted, 13.12; an OOM kill of a process tree
 * while it stays up, 10.12) and answers again: each task placed there ends `failed` and continuable, whatever its
 * machine's ledger could say of how it ended.
 */

const AT = { deviceId: "a", exclave: "main", clone: "app" } as const;
const CAPS = [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.continueTask, CAPABILITIES.continueSession];

function setup() {
  const clock = { now: NOW };
  const fleet = new FakeFleet([machine("a", { capabilities: CAPS })]);
  const store = new MemoryQueueStore({ now: () => clock.now });
  const checked = readerChecked(store, () => clock.now);
  const leader = (): Scheduler =>
    new Scheduler({ store: checked, fleet, config: DEFAULT_CONFIG, now: () => clock.now });
  const scheduler = leader();
  async function put(id: string, fields: Partial<Task> = {}): Promise<void> {
    const write = await store.put(id, 0, { id, spec: spec(), state: "running", createdAt: clock.now, ...fields });
    if (!write.ok) throw new Error(`put ${id}: ${write.code}`);
  }
  return { clock, fleet, store, scheduler, leader, put };
}

/** The machine lists a live pane for each task: what it answers before it loses them. */
function alive(ctx: ReturnType<typeof setup>, ...ids: string[]): void {
  ctx.fleet.running.set(
    "a",
    ids.map((taskId, n) => ({ id: `%${n + 1}`, window: `w${n + 1}`, repo: "app", path: `/wt/${taskId}`, taskId })),
  );
}

async function pass(scheduler: Scheduler): Promise<void> {
  await scheduler.tick();
  await scheduler.drain();
}

/** The machine leaves for `ms`, its leader ticking each sweep, then answers with `reply`. */
async function awayThenBack(
  ctx: ReturnType<typeof setup>,
  ms: number,
  reply: (deviceId: string) => TaskSessionsReply,
): Promise<void> {
  ctx.fleet.fleet = ctx.fleet.fleet.map((m) => ({ ...m, connected: false }));
  for (let at = 0; at < ms; at += DEFAULT_CONFIG.sweepIntervalMs) {
    ctx.clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    // oxlint-disable-next-line no-await-in-loop -- each sweep follows the last
    await pass(ctx.scheduler);
  }
  ctx.fleet.fleet = ctx.fleet.fleet.map((m) => ({ ...m, connected: true, lastSeen: ctx.clock.now }));
  ctx.fleet.sessionsReply = reply;
  ctx.clock.now += 1000;
  await pass(ctx.scheduler);
}

function offered(ctx: ReturnType<typeof setup>, id: string): ReturnType<typeof continueOffer> {
  const task = ctx.scheduler.task(id);
  if (task === undefined) throw new Error(`no task ${id}`);
  return continueOffer(task, ctx.fleet.machines(), ctx.scheduler.tasks(), {
    now: ctx.clock.now,
    leaderHandoff: false,
    leaderCodexContinue: false,
    leaderCodexCheckpoint: false,
  });
}

function entry(taskId: string, fields: Partial<TaskProgress> = {}): TaskProgress {
  return { taskId, at: NOW, ...fields };
}

const placed = (pane: string, until?: "reported"): Partial<Task> => ({
  assignment: { ...AT, pane, window: `w${pane}` },
  ...(until === undefined ? {} : { spec: spec({ until }) }),
});

describe("a machine that comes back without its sessions", () => {
  test("its tasks, lost while it was away, fail continuable when its ledger noted them vanished", async () => {
    const ctx = setup();
    await ctx.put("pen-3721", placed("%494", "reported"));
    await ctx.put("pen-3744", placed("%493"));
    alive(ctx, "pen-3721", "pen-3744");
    await ctx.scheduler.takeover();
    await awayThenBack(ctx, 30 * 60_000, () => ({
      ok: true,
      sessions: [{ id: "%0", window: "revival", repo: "seance", path: "/r" }],
      progress: [entry("pen-3721", { vanished: true }), entry("pen-3744", { vanished: true })],
    }));
    for (const id of ["pen-3721", "pen-3744"]) {
      expect(ctx.scheduler.task(id), id).toMatchObject({ state: "failed", failure: { code: "session_closed" } });
      expect(offered(ctx, id), id).toEqual({ ok: true, at: AT });
    }
  });

  test("with no entry for them, an until: reported task fails continuable and the other is done, continuable too", async () => {
    const ctx = setup();
    await ctx.put("reported", placed("%1", "reported"));
    await ctx.put("merged", placed("%2"));
    alive(ctx, "reported", "merged");
    await ctx.scheduler.takeover();
    await awayThenBack(ctx, 30 * 60_000, () => ({ ok: true, sessions: [], progress: [] }));
    expect(ctx.scheduler.task("reported")).toMatchObject({ state: "failed", failure: { code: "session_closed" } });
    expect(ctx.scheduler.task("merged")).toMatchObject({ state: "done", doneBy: "session" });
    for (const id of ["reported", "merged"]) expect(offered(ctx, id).ok, id).toBe(true);
  });

  test("a reply trimmed on every read holds them only for the grace, then fails them continuable", async () => {
    const ctx = setup();
    await ctx.put("a1", placed("%1", "reported"));
    await ctx.put("a2", placed("%2"));
    alive(ctx, "a1", "a2");
    await ctx.scheduler.takeover();
    const trimmed = (): TaskSessionsReply => ({ ok: true, sessions: [], progress: [], progressTrimmed: 40 });
    await awayThenBack(ctx, 30 * 60_000, trimmed);
    // Held at first, as before: one trimmed read must not guess how they ended.
    expect(ctx.scheduler.task("a1")?.state).toBe("lost");
    expect(offered(ctx, "a1").ok).toBe(false);
    // Still read as placed, so the offer wants a fresh read of the machine showing no session for it.
    expect(offered(ctx, "a1")).toMatchObject({ ok: false, reason: expect.stringContaining("sessions weren't read") });
    const back = ctx.clock.now;
    while (ctx.clock.now - back < DEFAULT_CONFIG.unknownEndGraceMs + DEFAULT_CONFIG.sweepIntervalMs) {
      ctx.clock.now += DEFAULT_CONFIG.sweepIntervalMs;
      // oxlint-disable-next-line no-await-in-loop -- each sweep follows the last
      await pass(ctx.scheduler);
    }
    for (const [id, lacked] of [
      ["a1", "did not report done"],
      ["a2", "reported no pull request"],
    ] as const) {
      expect(ctx.scheduler.task(id), id).toMatchObject({
        state: "failed",
        failure: { code: "session_closed", message: `${GONE_UNLISTED} and it ${lacked}` },
      });
      expect(offered(ctx, id).ok, id).toBe(true);
    }
  });

  test("the grace starts again under a new leader, and a session listed again resets it", async () => {
    const ctx = setup();
    await ctx.put("t", placed("%1"));
    const trimmed = (): TaskSessionsReply => ({ ok: true, sessions: [], progress: [], progressTrimmed: 40 });
    ctx.fleet.sessionsReply = trimmed;
    await ctx.scheduler.takeover();
    ctx.clock.now += DEFAULT_CONFIG.unknownEndGraceMs - 60_000;
    // The leader changes: the new one has seen nothing, so it holds the task a full grace from its own first read.
    const next = ctx.leader();
    await next.takeover();
    ctx.clock.now += 120_000;
    await pass(next);
    expect(next.task("t")?.state).toBe("running");
    // Listed again: the session is alive, and the clock starts over once it is unlisted again.
    ctx.fleet.sessionsReply = () => ({
      ok: true,
      sessions: [{ id: "%1", window: "w", repo: "app", path: "/wt/t", taskId: "t" }],
    });
    ctx.clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    await pass(next);
    ctx.fleet.sessionsReply = trimmed;
    const unlisted = ctx.clock.now + DEFAULT_CONFIG.sweepIntervalMs;
    while (ctx.clock.now + DEFAULT_CONFIG.sweepIntervalMs - unlisted < DEFAULT_CONFIG.unknownEndGraceMs) {
      ctx.clock.now += DEFAULT_CONFIG.sweepIntervalMs;
      // oxlint-disable-next-line no-await-in-loop -- each sweep follows the last
      await pass(next);
      expect(next.task("t")?.state).toBe("running");
    }
    ctx.clock.now += DEFAULT_CONFIG.sweepIntervalMs;
    await pass(next);
    expect(next.task("t")).toMatchObject({ state: "failed", failure: { code: "session_closed" } });
  });

  test("a continuation of a task still read as running settles it once the continuation starts there", async () => {
    const ctx = setup();
    await ctx.put("old", placed("%7"));
    ctx.fleet.sessionsReply = () => ({ ok: true, sessions: [], progress: [], progressTrimmed: 40 });
    await ctx.scheduler.takeover();
    expect(ctx.scheduler.task("old")?.state).toBe("running");
    // The offer, given a fresh read of the machine that lists no session for it.
    const task = ctx.scheduler.task("old");
    if (task === undefined) throw new Error("no task");
    const offer = continueOffer(task, ctx.fleet.machines(), ctx.scheduler.tasks(), {
      now: ctx.clock.now,
      leaderHandoff: false,
      leaderCodexContinue: false,
      leaderCodexCheckpoint: false,
      listed: { deviceId: "a", sessions: [] },
    });
    expect(offer).toEqual({ ok: true, at: AT });
    ctx.fleet.sessionsReply = null;
    const continuation = await enqueue(
      ctx.store,
      ctx.scheduler,
      spec({ mode: "continue", continues: { task: "old", at: AT } }),
    );
    await pass(ctx.scheduler);
    expect(ctx.fleet.spawns.map((s) => s.request.continues)).toEqual(["old"]);
    expect(ctx.scheduler.task(continuation.id)?.state).toBe("running");
    expect(ctx.scheduler.task("old")).toMatchObject({
      state: "failed",
      failure: { code: "session_closed", message: `${GONE_CONTINUED} and it reported no pull request` },
    });
    // The chain moved on: the offer is the continuation's now.
    expect(offered(ctx, "old")).toMatchObject({ ok: false, reason: expect.stringContaining("already underway") });
  });

  test("a continuation refused because the session still runs leaves its predecessor running", async () => {
    const ctx = setup();
    await ctx.put("old", placed("%7"));
    alive(ctx, "old");
    await ctx.scheduler.takeover();
    ctx.fleet.scripts.set("a", () => ({
      ok: false,
      code: "not_continuable",
      message: "the session is still running in w%7",
    }));
    await enqueue(ctx.store, ctx.scheduler, spec({ mode: "continue", continues: { task: "old", at: AT } }));
    await pass(ctx.scheduler);
    expect(ctx.scheduler.task("old")?.state).toBe("running");
  });
});
