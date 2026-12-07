import { describe, expect, test } from "bun:test";
import { CAPABILITIES, REPEAT_LIMITS, repeatRunId, type Repeat, type TaskSpec } from "@seance/shared";
import { MemoryQueueStore, Scheduler, type RepeatEvent, type Task, type TaskCreateResult } from "../src/index.ts";
import { enqueue, FakeFleet, machine, NOW, readerChecked, spec } from "./fixtures.ts";

/**
 * Repeating tasks through the scheduler (docs/triggers.md, "What the leader does"; DESIGN.md, Scheduler, "Repeating
 * tasks"): the stamp on a run's finishing write, the mint's create and link, a takeover's resume, and how a series
 * ends (B1, B3), over `MemoryQueueStore` and the fleet double. The clock is the test's: no real-time window.
 */

const HOUR = 3_600_000;
const EXIT_STATUS = [CAPABILITIES.metrics, CAPABILITIES.taskId, CAPABILITIES.exitStatus];
// NOW is 2027-01-15T08:00Z, 09:00 in Oslo: every 5 h from then.
const EVERY_5H: Repeat = {
  start: "2027-01-15T09:00:00",
  timeZone: "Europe/Oslo",
  recurrenceRules: [{ frequency: "hourly", interval: 5 }],
};

interface Setup {
  readonly store: MemoryQueueStore;
  readonly fleet: FakeFleet;
  readonly clock: { now: number };
  readonly scheduler: Scheduler;
  readonly events: RepeatEvent[];
  readonly errors: unknown[];
  readonly creates: Task[];
  /** Another scheduler over the same store, fleet and clock: a new leader's term, once loaded. */
  another: () => Scheduler;
  create: (task: Task) => Promise<TaskCreateResult> | TaskCreateResult;
}

function setup(): Setup {
  const clock = { now: NOW };
  const store = new MemoryQueueStore({ now: () => clock.now });
  const fleet = new FakeFleet([machine("a", { capabilities: EXIT_STATUS })]);
  const events: RepeatEvent[] = [];
  const errors: unknown[] = [];
  const creates: Task[] = [];
  const checked = readerChecked(store, () => clock.now);
  const state: { create: Setup["create"] } = { create: () => ({ ok: true }) };
  const make = (): Scheduler =>
    new Scheduler({
      store: checked,
      fleet,
      now: () => clock.now,
      onError: (err) => errors.push(err),
      onRepeat: (event) => events.push(event),
      create: async (task) => {
        creates.push(task);
        const made = await state.create(task);
        if (!made.ok) return made;
        const write = await checked.put(task.id, 0, task);
        // As the real `createTask` reads a conflict on a fresh id: the same create already landed.
        return write.ok || write.code === "version_conflict" ? { ok: true } : { ok: false, code: write.code };
      },
    });
  return {
    store,
    fleet,
    clock,
    scheduler: make(),
    events,
    errors,
    creates,
    another: make,
    get create() {
      return state.create;
    },
    set create(value) {
      state.create = value;
    },
  };
}

async function pass(scheduler: Scheduler): Promise<void> {
  await scheduler.tick();
  await scheduler.drain();
}

/** The clock moved on, and every machine beat meanwhile. */
function at(s: Setup, time: number): void {
  s.clock.now = time;
  s.fleet.beat(time);
}

function held(s: Setup, id: string, scheduler = s.scheduler): Task {
  const task = scheduler.task(id);
  if (task === undefined) throw new Error(`${id} is not held`);
  return task;
}

/** A series' first run, queued and placed: running on `a`. */
async function started(s: Setup, fields: Partial<TaskSpec> = {}, id = "first"): Promise<Task> {
  await enqueue(s.store, s.scheduler, spec({ repeat: EVERY_5H, ...fields }), id, s.clock.now);
  await pass(s.scheduler);
  const task = held(s, id);
  if (task.state !== "running") throw new Error(`${id} did not start: ${task.state}`);
  return task;
}

/** The run's session ends on its own: done, as a session that exited cleanly is. */
async function finish(s: Setup, id: string): Promise<void> {
  s.fleet.end("a", id);
  await s.scheduler.onSession(id, "ended", { deviceId: "a", pane: "%1" });
  await s.scheduler.drain();
}

/** The run's session exits nonzero: failed. */
async function fail(s: Setup, id: string): Promise<void> {
  s.fleet.end("a", id);
  s.fleet.sessionsReply = () => ({ ok: true, sessions: [], ended: [id], progress: [{ taskId: id, at: NOW, exit: 1 }] });
  await s.scheduler.onSession(id, "ended", { deviceId: "a", pane: "%1" });
  await s.scheduler.drain();
  s.fleet.sessionsReply = null;
}

/** The run minted after `id`, by its link. */
function nextOf(s: Setup, id: string, scheduler = s.scheduler): Task {
  const link = held(s, id, scheduler).repeatNext?.task;
  if (link === undefined) throw new Error(`${id} links no next run`);
  return held(s, link, scheduler);
}

describe("the stamp, the mint and the link", () => {
  test("a run's finish stamps its next slot, the next pass creates that run as the series' and links it", async () => {
    const s = setup();
    await started(s);
    at(s, NOW + 10 * 60_000);
    await finish(s, "first");
    const slot = NOW + 5 * HOUR;
    await pass(s.scheduler);
    const id = repeatRunId("first", slot);
    expect(held(s, "first").repeatNext).toEqual({ slot, task: id });
    expect(held(s, id)).toMatchObject({
      state: "ready",
      spec: { prompt: "do it", repeat: EVERY_5H, series: "first", notBefore: slot, client: "scheduler" },
    });
    expect(held(s, id).spec).not.toHaveProperty("failures");
    expect(s.events).toEqual([{ op: "minted", task: id, series: "first" }]);
    // The run's prompt goes once the next run holds it.
    await pass(s.scheduler);
    expect(held(s, "first").spec).not.toHaveProperty("prompt");

    // Waiting until its slot, then placed like any task.
    expect(s.fleet.spawns.map((x) => x.request.taskId)).toEqual(["first"]);
    at(s, slot);
    await pass(s.scheduler);
    expect(held(s, id).state).toBe("running");
  });

  test("a long run skips the slots it ran through: one next run, at the first slot after its end", async () => {
    const s = setup();
    await started(s);
    at(s, NOW + 12 * HOUR);
    await finish(s, "first");
    expect(held(s, "first").repeatNext?.slot).toBe(NOW + 15 * HOUR);
  });

  test("B2: a run whose slot passed while no leader was up runs once, late; the slots it missed are not made up", async () => {
    const s = setup();
    await started(s);
    at(s, NOW + 10 * 60_000);
    await finish(s, "first");
    await pass(s.scheduler);
    const second = nextOf(s, "first");

    // No leader for 17 hours: three slots go by.
    at(s, NOW + 17 * HOUR);
    const next = s.another();
    await next.takeover();
    await pass(next);
    expect(next.task(second.id)?.state).toBe("running");
    expect(s.fleet.spawns.map((x) => x.request.taskId)).toEqual(["first", second.id]);

    at(s, NOW + 17 * HOUR + 10 * 60_000);
    s.fleet.end("a", second.id);
    await next.onSession(second.id, "ended", { deviceId: "a", pane: "%1" });
    await next.drain();
    expect(next.task(second.id)?.repeatNext?.slot).toBe(NOW + 20 * HOUR);
  });

  test("the 1 h floor: no two runs closer, even where the zone's clock skips an hour", async () => {
    const s = setup();
    // 02:30 and 03:30 every day: on 2027-03-28 02:30 does not exist and runs at 03:00 CEST, half an hour before 03:30.
    const twice: Repeat = {
      start: "2027-03-27T02:30:00",
      timeZone: "Europe/Oslo",
      recurrenceRules: [{ frequency: "daily", byHour: [2, 3] }],
    };
    const gap = Date.parse("2027-03-28T01:00:00Z");
    at(s, gap);
    await started(s, { repeat: twice, notBefore: gap });
    at(s, gap + 5 * 60_000);
    await finish(s, "first");
    // 03:30 CEST (01:30Z) is within the hour: the next is the following night's 02:30.
    expect(held(s, "first").repeatNext?.slot).toBe(Date.parse("2027-03-29T00:30:00Z"));
  });

  test("a successor's finish mints from the series' prompt, not the pass's", async () => {
    const s = setup();
    const succeeds = {
      task: "old",
      account: "org:a",
      trigger: "manual" as const,
      at: { deviceId: "a", exclave: "main", clone: "app" },
    };
    await s.store.put("old", 0, { id: "old", spec: spec(), state: "superseded", createdAt: NOW, successor: "carry" });
    await s.scheduler.refresh("old");
    await started(s, { prompt: "the pass's prompt", succeeds, series: "old", seriesPrompt: "do it" }, "carry");
    at(s, NOW + 10 * 60_000);
    await finish(s, "carry");
    await pass(s.scheduler);
    const run = nextOf(s, "carry");
    expect(run.id).toBe(repeatRunId("old", NOW + 5 * HOUR));
    expect(run.spec).toMatchObject({ prompt: "do it", series: "old" });
    expect(run.spec).not.toHaveProperty("seriesPrompt");
    expect(run.spec).not.toHaveProperty("succeeds");
  });
});

describe("a takeover resumes the mint", () => {
  test("between the stamp and the create: the next leader creates the one run", async () => {
    const s = setup();
    await started(s);
    s.create = () => ({ ok: false, code: "internal_error" });
    at(s, NOW + 10 * 60_000);
    await finish(s, "first");
    await pass(s.scheduler);
    const slot = NOW + 5 * HOUR;
    expect(held(s, "first").repeatNext).toEqual({ slot });
    await pass(s.scheduler);
    expect(s.events).toEqual([
      { op: "refused", task: repeatRunId("first", slot), series: "first", reason: "create_failed" },
    ]);

    s.create = () => ({ ok: true });
    const next = s.another();
    await next.takeover();
    await pass(next);
    const id = repeatRunId("first", slot);
    expect(next.task("first")?.repeatNext).toEqual({ slot, task: id });
    expect((await s.store.list()).filter((e) => e.id.startsWith("first."))).toHaveLength(1);
  });

  test("between the create and the link: the next leader finds the run at its id and links it, creating none", async () => {
    const s = setup();
    await started(s);
    // The create lands; the leader is gone before it hears back: its pass never finishes, and is abandoned.
    const landed = Promise.withResolvers<void>();
    s.create = async (task) => {
      await s.store.put(task.id, 0, task);
      landed.resolve();
      return new Promise<TaskCreateResult>(() => {});
    };
    at(s, NOW + 10 * 60_000);
    void finish(s, "first");
    await landed.promise;
    const slot = NOW + 5 * HOUR;
    expect(held(s, "first").repeatNext).toEqual({ slot });

    s.create = () => ({ ok: true });
    const before = s.creates.length;
    const next = s.another();
    await next.takeover();
    await pass(next);
    const id = repeatRunId("first", slot);
    expect(next.task("first")?.repeatNext).toEqual({ slot, task: id });
    expect(s.creates.length).toBe(before);
    expect(next.task(id)?.spec.series).toBe("first");
  });

  test("a record at the run's id that is not this series' next run ends it `collision`, never overwritten", async () => {
    const s = setup();
    await started(s);
    const id = repeatRunId("first", NOW + 5 * HOUR);
    await s.store.put(id, 0, { id, spec: spec({ prompt: "someone else's" }), state: "queued", createdAt: NOW });
    at(s, NOW + 10 * 60_000);
    await finish(s, "first");
    await pass(s.scheduler);
    expect(held(s, "first")).toMatchObject({ repeatEnd: "collision" });
    expect(held(s, "first")).not.toHaveProperty("repeatNext");
    expect(held(s, id).spec.prompt).toBe("someone else's");
    expect(s.events).toContainEqual({ op: "ended", task: "first", series: "first", reason: "collision" });
  });
});

describe("the series' end", () => {
  test("B1: cancelling a running run ends the series; nothing follows", async () => {
    const s = setup();
    await started(s);
    const result = await s.scheduler.cancel("first");
    expect(result).toMatchObject({ ok: true, task: { state: "cancelled", repeatEnd: "cancelled" } });
    await pass(s.scheduler);
    expect(held(s, "first")).not.toHaveProperty("repeatNext");
    expect(s.creates).toEqual([]);
    expect(s.events).toEqual([{ op: "ended", task: "first", series: "first", reason: "cancelled" }]);
  });

  test("B1: cancelling a run still waiting for its slot ends the series too", async () => {
    const s = setup();
    await started(s);
    at(s, NOW + 10 * 60_000);
    await finish(s, "first");
    await pass(s.scheduler);
    const waiting = nextOf(s, "first");
    expect(waiting.state).toBe("ready");
    expect(await s.scheduler.cancel(waiting.id)).toMatchObject({ ok: true, task: { repeatEnd: "cancelled" } });
    at(s, NOW + 6 * HOUR);
    await pass(s.scheduler);
    expect(s.creates).toHaveLength(1);
  });

  test("B3: three failed runs in a row end it; a done run between resets the count", async () => {
    const s = setup();
    await started(s);
    await fail(s, "first");
    await pass(s.scheduler);
    const second = nextOf(s, "first");
    expect(second.spec.failures).toBe(1);

    at(s, NOW + 5 * HOUR);
    await pass(s.scheduler);
    await fail(s, second.id);
    await pass(s.scheduler);
    const third = nextOf(s, second.id);
    expect(third.spec.failures).toBe(2);

    at(s, NOW + 10 * HOUR);
    await pass(s.scheduler);
    await fail(s, third.id);
    await pass(s.scheduler);
    expect(held(s, third.id)).toMatchObject({ state: "failed", repeatEnd: "failures" });
    expect(held(s, third.id)).not.toHaveProperty("repeatNext");
    expect(s.events).toContainEqual({ op: "ended", task: third.id, series: "first", reason: "failures" });

    // A done run after one failure starts the count again.
    const t = setup();
    await started(t, { series: "s", failures: 1 }, "s.run");
    await finish(t, "s.run");
    await pass(t.scheduler);
    expect(nextOf(t, "s.run").spec).not.toHaveProperty("failures");
  });

  test("amend `repeat: null` stops it after the current run: the run goes on, nothing follows it", async () => {
    const s = setup();
    await started(s);
    expect(await s.scheduler.amend({ taskId: "first", repeat: null })).toMatchObject({ ok: true });
    expect(held(s, "first")).toMatchObject({ state: "running", repeatEnd: "cleared" });
    expect(held(s, "first").spec).not.toHaveProperty("repeat");
    await finish(s, "first");
    await pass(s.scheduler);
    expect(held(s, "first")).toMatchObject({ state: "done", repeatEnd: "cleared" });
    expect(s.creates).toEqual([]);
    expect(s.events).toEqual([{ op: "ended", task: "first", series: "first", reason: "cleared" }]);
    // A finished run's series is settled.
    expect(await s.scheduler.amend({ taskId: "first", repeat: EVERY_5H })).toEqual({ ok: false, code: "finished" });
  });

  test("amend a rule onto a running task: it repeats from its finish", async () => {
    const s = setup();
    await enqueue(s.store, s.scheduler, spec(), "plain", NOW);
    await pass(s.scheduler);
    expect(await s.scheduler.amend({ taskId: "plain", repeat: EVERY_5H })).toMatchObject({ ok: true });
    at(s, NOW + 10 * 60_000);
    await finish(s, "plain");
    await pass(s.scheduler);
    expect(nextOf(s, "plain").spec).toMatchObject({ series: "plain", repeat: EVERY_5H });
  });
});

describe("the cap", () => {
  test(`a first run admitted while ${REPEAT_LIMITS.liveSeries} series are live fails repeat_limit and ends its series`, async () => {
    const s = setup();
    for (let i = 0; i < REPEAT_LIMITS.liveSeries - 1; i += 1) {
      const id = `s${i}.run`;
      // oxlint-disable-next-line no-await-in-loop -- seeded in order
      await s.store.put(id, 0, {
        id,
        spec: spec({ repeat: EVERY_5H, series: `s${i}`, notBefore: NOW + 100 * HOUR }),
        state: "queued",
        createdAt: NOW,
      });
    }
    await s.scheduler.load();
    await enqueue(s.store, s.scheduler, spec({ repeat: EVERY_5H }), "sixteenth", NOW);
    await enqueue(s.store, s.scheduler, spec({ repeat: EVERY_5H }), "seventeenth", NOW + 1);
    await pass(s.scheduler);
    expect(held(s, "sixteenth").state).not.toBe("failed");
    expect(held(s, "seventeenth")).toMatchObject({
      state: "failed",
      failure: { code: "repeat_limit" },
      repeatEnd: "limit",
    });
    expect(s.events).toContainEqual({ op: "refused", task: "seventeenth", series: "seventeenth", reason: "limit" });
    // An amend that would make a seventeenth series is refused, nothing written.
    await enqueue(s.store, s.scheduler, spec(), "plain", NOW);
    expect(await s.scheduler.amend({ taskId: "plain", repeat: EVERY_5H })).toEqual({ ok: false, code: "repeat_limit" });
  });
});

describe("prune", () => {
  test("holds a finished run until its next run is linked", async () => {
    const s = setup();
    await started(s);
    s.create = () => ({ ok: false, code: "internal_error" });
    at(s, NOW + 10 * 60_000);
    await finish(s, "first");
    await pass(s.scheduler);
    await s.scheduler.prune(0);
    expect((await s.store.list()).map((e) => e.id)).toContain("first");

    s.create = () => ({ ok: true });
    await pass(s.scheduler);
    await s.scheduler.prune(0);
    const ids = (await s.store.list()).map((e) => e.id);
    expect(ids).not.toContain("first");
    expect(ids).toContain(repeatRunId("first", NOW + 5 * HOUR));
  });
});
