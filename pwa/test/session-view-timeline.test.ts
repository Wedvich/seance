import { describe, expect, test } from "bun:test";
import type { SessionModelEvent } from "@seance/shared";
import {
  applyEvents,
  reopened,
  startTimeline,
  TIMELINE_TURNS_MAX,
  toolDuration,
  waitingLine,
  type TimelineItem,
  type ToolRow,
  type TurnItem,
} from "../src/session-view-timeline.ts";

let next = 0;

/** An event as a daemon sends it, less its stamp. */
type Unstamped = SessionModelEvent extends infer E
  ? E extends SessionModelEvent
    ? Omit<E, "seq" | "at">
    : never
  : never;

/** Stamped in `seq` order from `next`, unless a test names its `seq`. */
function at(event: Unstamped, stamp: { readonly seq?: number; readonly at?: number } = {}): SessionModelEvent {
  return { ...event, seq: stamp.seq ?? ++next, at: stamp.at ?? 1_000 };
}

const turns = (items: readonly TimelineItem[]): TurnItem[] =>
  items.filter((item): item is TurnItem => item.kind === "turn");

describe("applyEvents", () => {
  test("folds a turn: its prompt, tools with their durations, plan moves and answer, then its end", () => {
    next = 4;
    const events: SessionModelEvent[] = [
      at({ kind: "turn-start", turn: "t1" }),
      at({ kind: "message", role: "user", text: "fix it", turn: "t1", part: "final" }),
      at({ kind: "tool", id: "a", name: "Read", class: "read", summary: "src/a.ts", status: "running" }, { at: 1_000 }),
      at({ kind: "tool", id: "a", name: "Read", class: "read", summary: "src/a.ts", status: "ok" }, { at: 2_200 }),
      at({ kind: "plan", steps: [{ text: "Ship", status: "active" }] }),
      at({ kind: "message", role: "assistant", text: "Fixed.", turn: "t1", part: "final" }),
      at({ kind: "turn-end", turn: "t1", status: "completed" }),
    ];
    const timeline = applyEvents(startTimeline(4), events);
    expect(timeline.seq).toBe(11);
    expect(timeline.plan).toEqual({ steps: [{ text: "Ship", status: "active" }] });
    const [turn] = turns(timeline.items);
    expect(timeline.items).toHaveLength(1);
    expect(turn).toMatchObject({ turn: "t1", user: "fix it", answer: "Fixed.", status: "completed", planChanges: 1 });
    expect(turn?.tools).toEqual([
      { id: "a", name: "Read", class: "read", summary: "src/a.ts", status: "ok", startedAt: 1_000, endedAt: 2_200 },
    ]);
    expect(turn?.tools[0] === undefined ? null : toolDuration(turn.tools[0])).toBe("1.2 s");
  });

  test("a batch can arrive in parts: the timeline carries on from the last one", () => {
    next = 0;
    const first = applyEvents(startTimeline(0), [at({ kind: "turn-start", turn: "t1" })]);
    const second = applyEvents(first, [at({ kind: "tool", id: "a", name: "Bash", class: "shell", status: "running" })]);
    expect(turns(second.items)[0]?.tools.map((row) => row.status)).toEqual(["running"]);
    expect(turns(second.items)[0]?.status).toBe("running");
  });

  test("a turn joined mid-way gets its id from its first named event, and a tool before any turn starts one", () => {
    next = 0;
    const timeline = applyEvents(startTimeline(0), [
      at({ kind: "tool", id: "a", name: "Bash", class: "shell", status: "running" }),
      at({ kind: "message", role: "assistant", text: "done", turn: "t9", part: "final" }),
      at({ kind: "turn-end", turn: "t9", status: "interrupted" }),
      at({ kind: "tool", id: "b", name: "Read", class: "read", status: "running" }),
    ]);
    const [joined, fresh] = turns(timeline.items);
    expect(joined).toMatchObject({ turn: "t9", answer: "done", status: "interrupted" });
    expect(joined?.tools.map((row) => row.id)).toEqual(["a"]);
    expect(fresh).toMatchObject({ turn: null, status: "running" });
    expect(fresh?.tools.map((row) => row.id)).toEqual(["b"]);
  });

  test("a seq that jumps shows events skipped once, and the view carries on; an old seq is dropped", () => {
    const timeline = applyEvents(startTimeline(10), [
      at({ kind: "turn-start", turn: "t1" }, { seq: 11 }),
      at({ kind: "turn-end", turn: "t1", status: "completed" }, { seq: 14 }),
      at({ kind: "turn-start", turn: "t2" }, { seq: 20 }),
      at({ kind: "turn-start", turn: "t0" }, { seq: 9 }),
    ]);
    expect(timeline.items.map((item) => item.kind)).toEqual(["turn", "gap", "turn"]);
    expect(turns(timeline.items).map((turn) => turn.turn)).toEqual(["t1", "t2"]);
    // A gap at the very start (events before the first batch were dropped) shows too.
    expect(applyEvents(startTimeline(0), [at({ kind: "turn-start", turn: "t" }, { seq: 3 })]).items[0]?.kind).toBe(
      "gap",
    );
  });

  test("a needs-input marks the running turn with its reason until a later state or the turn's end", () => {
    next = 0;
    const waiting = applyEvents(startTimeline(0), [
      at({ kind: "turn-start", turn: "t1" }),
      at({ kind: "state", state: "needs-input", reason: "permission", tool: "Bash" }),
    ]);
    const [turn] = turns(waiting.items);
    expect(turn?.waiting).toEqual({ reason: "permission", tool: "Bash" });
    expect(turn?.waiting === null || turn?.waiting === undefined ? null : waitingLine(turn.waiting)).toBe(
      "Waiting on a permission prompt for Bash",
    );
    expect(waiting.state?.state).toBe("needs-input");
    const resumed = applyEvents(waiting, [at({ kind: "state", state: "busy" })]);
    expect(turns(resumed.items)[0]?.waiting).toBeNull();
    expect(waitingLine({ reason: "question", tool: null })).toBe("Waiting on a question");
  });

  test("a needs-input after a gap starts the turn it waits in, rather than going unshown", () => {
    const timeline = applyEvents(startTimeline(0), [
      at({ kind: "turn-start", turn: "t1" }, { seq: 1 }),
      at({ kind: "state", state: "needs-input", reason: "question" }, { seq: 5 }),
    ]);
    expect(timeline.items.map((item) => item.kind)).toEqual(["turn", "gap", "turn"]);
    expect(turns(timeline.items)[1]).toMatchObject({ turn: null, status: "running", waiting: { reason: "question" } });
  });

  test("keeps the newest turns past the cap", () => {
    next = 0;
    const events: SessionModelEvent[] = [];
    for (let i = 0; i < TIMELINE_TURNS_MAX + 5; i++) {
      events.push(
        at({ kind: "turn-start", turn: `t${i}` }),
        at({ kind: "turn-end", turn: `t${i}`, status: "completed" }),
      );
    }
    const timeline = applyEvents(startTimeline(0), events);
    const kept = turns(timeline.items);
    expect(kept).toHaveLength(TIMELINE_TURNS_MAX);
    expect(kept[0]?.turn).toBe("t5");
    expect(new Set(timeline.items.map((item) => item.key)).size).toBe(timeline.items.length);
  });
});

describe("reopened", () => {
  test("a later opening's seq picks up there, with events skipped between; none for an empty view", () => {
    next = 0;
    const timeline = applyEvents(startTimeline(0), [at({ kind: "turn-start", turn: "t1" })]);
    const again = reopened(timeline, 9);
    expect(again.seq).toBe(9);
    expect(again.items.map((item) => item.kind)).toEqual(["turn", "gap"]);
    expect(reopened(again, 9)).toBe(again);
    expect(reopened(startTimeline(0), 5).items).toEqual([]);
  });

  test("an unchanged seq still says events were skipped, and a lower one (a daemon restart) is where it picks up", () => {
    next = 0;
    const timeline = applyEvents(startTimeline(40), [at({ kind: "turn-start", turn: "t1" }, { seq: 41 })]);
    const same = reopened(timeline, 41);
    expect(same.items.map((item) => item.kind)).toEqual(["turn", "gap"]);
    const restarted = reopened(timeline, 0);
    expect(restarted.seq).toBe(0);
    const resumed = applyEvents(restarted, [at({ kind: "turn-start", turn: "t2" }, { seq: 1 })]);
    expect(turns(resumed.items).map((turn) => turn.turn)).toEqual(["t1", "t2"]);
  });
});

describe("toolDuration", () => {
  test("names a settled call's time, and none while it runs", () => {
    const row: ToolRow = {
      id: "a",
      name: "Bash",
      class: "shell",
      summary: null,
      status: "ok",
      startedAt: 0,
      endedAt: 0,
    };
    // Under a second is under the stream's own grain: no number.
    expect(toolDuration({ ...row, endedAt: 340 })).toBeNull();
    expect(toolDuration({ ...row, endedAt: 0 })).toBeNull();
    expect(toolDuration({ ...row, endedAt: 130_000 })).toBe("2 min");
    expect(toolDuration({ ...row, status: "running", endedAt: null })).toBeNull();
  });
});
