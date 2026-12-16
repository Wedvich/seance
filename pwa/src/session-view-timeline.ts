import type { NeedsInputReason, Plan, SessionModelEvent, ToolClass, ToolStatus } from "@seance/shared";

/**
 * The live view's timeline (docs/session-view.md D4, D5): a viewed pane's level-2 events folded into turns, held in the
 * panel's component state alone and dropped when it closes. Pure, so it is testable without a DOM.
 */

/** One tool call, by its id: its reading as it last came, and when it started and settled. */
export interface ToolRow {
  readonly id: string;
  readonly name: string;
  readonly class: ToolClass;
  readonly summary: string | null;
  readonly status: ToolStatus;
  readonly startedAt: number;
  /** Null while it runs. */
  readonly endedAt: number | null;
}

/** What a needs-input names: its reason and, beside a permission ask, its one tool. */
export interface Waiting {
  readonly reason: NeedsInputReason | null;
  readonly tool: string | null;
}

export type TurnStatus = "running" | "completed" | "interrupted" | "failed";

export interface TurnItem {
  readonly kind: "turn";
  readonly key: string;
  /** The agent's turn id; null for a turn the view joined after it started (its events came with no turn-start). */
  readonly turn: string | null;
  readonly user: string | null;
  readonly tools: readonly ToolRow[];
  /** How many times the plan moved in this turn; the plan itself is the side facts'. */
  readonly planChanges: number;
  readonly answer: string | null;
  readonly status: TurnStatus;
  /** A dialog the session reported open in this turn, until a later state closed it. */
  readonly waiting: Waiting | null;
}

export interface GapItem {
  readonly kind: "gap";
  readonly key: string;
}

export type TimelineItem = TurnItem | GapItem;

export interface Timeline {
  /** The last `seq` taken: the next expected is one past it. */
  readonly seq: number;
  readonly items: readonly TimelineItem[];
  /** The plan as the last `plan` event gave it; null until one came. */
  readonly plan: Plan | null;
  /** The pane's state as the last `state` event gave it; null until one came. */
  readonly state: Extract<SessionModelEvent, { kind: "state" }> | null;
  /** Bumped for each item made, so keys stay unique across a dropped head. */
  readonly made: number;
}

/** Turns kept: older ones fall off the top, as a long-open panel must not grow without bound. */
export const TIMELINE_TURNS_MAX = 100;
/** Tool rows kept per turn: past it the oldest fall off. */
export const TURN_TOOLS_MAX = 200;

/** A timeline as `open` answered: `seq` is the last event already past, so the stream's first is `seq + 1`. */
export function startTimeline(seq: number): Timeline {
  return { seq, items: [], plan: null, state: null, made: 0 };
}

interface Draft {
  seq: number;
  items: TimelineItem[];
  plan: Plan | null;
  state: Timeline["state"];
  made: number;
}

function newTurn(d: Draft, turn: string | null): TurnItem {
  d.made += 1;
  return {
    kind: "turn",
    key: `turn-${d.made}`,
    turn,
    user: null,
    tools: [],
    planChanges: 0,
    answer: null,
    status: "running",
    waiting: null,
  };
}

/** The index of the turn an event without a turn id belongs to: the last one while it runs, else a fresh one. */
function currentTurn(d: Draft): number {
  const last = d.items.at(-1);
  if (last?.kind === "turn" && last.status === "running") return d.items.length - 1;
  d.items.push(newTurn(d, null));
  return d.items.length - 1;
}

/** The index of the turn with this id: the newest such, else the running turn the view joined mid-way, else new. */
function turnNamed(d: Draft, turn: string): number {
  for (let i = d.items.length - 1; i >= 0; i--) {
    const item = d.items[i];
    if (item?.kind === "turn" && item.turn === turn) return i;
  }
  const last = d.items.at(-1);
  if (last?.kind === "turn" && last.turn === null && last.status === "running") {
    d.items[d.items.length - 1] = { ...last, turn };
    return d.items.length - 1;
  }
  d.items.push(newTurn(d, turn));
  return d.items.length - 1;
}

function patch(d: Draft, index: number, change: (turn: TurnItem) => TurnItem): void {
  const item = d.items[index];
  if (item?.kind === "turn") d.items[index] = change(item);
}

function withTool(tools: readonly ToolRow[], event: Extract<SessionModelEvent, { kind: "tool" }>): ToolRow[] {
  const settled = event.status !== "running";
  const found = tools.findIndex((row) => row.id === event.id);
  const prior = found === -1 ? undefined : tools[found];
  const row: ToolRow = {
    id: event.id,
    name: event.name,
    class: event.class,
    summary: event.summary ?? prior?.summary ?? null,
    status: event.status,
    startedAt: prior?.startedAt ?? event.at,
    endedAt: settled ? event.at : null,
  };
  if (found === -1) return [...tools, row].slice(-TURN_TOOLS_MAX);
  const next = [...tools];
  next[found] = row;
  return next;
}

function apply(d: Draft, event: SessionModelEvent): void {
  switch (event.kind) {
    case "turn-start": {
      const at = turnNamed(d, event.turn);
      patch(d, at, (turn) => ({ ...turn, status: "running" }));
      return;
    }
    case "turn-end": {
      const at = turnNamed(d, event.turn);
      patch(d, at, (turn) => ({ ...turn, status: event.status, waiting: null }));
      return;
    }
    case "message": {
      // A delta is the agent's interim text: v2 sends finals only, and a delta, if one comes, is not the answer.
      if (event.part !== "final") return;
      const at = turnNamed(d, event.turn);
      patch(d, at, (turn) =>
        event.role === "user"
          ? { ...turn, user: turn.user === null ? event.text : `${turn.user}\n\n${event.text}` }
          : { ...turn, answer: event.text },
      );
      return;
    }
    case "tool": {
      const at = currentTurn(d);
      patch(d, at, (turn) => ({ ...turn, tools: withTool(turn.tools, event) }));
      return;
    }
    case "plan": {
      d.plan = {
        steps: event.steps,
        ...(event.more === undefined ? {} : { more: event.more }),
        ...(event.moreOpen === undefined ? {} : { moreOpen: event.moreOpen }),
      };
      const last = d.items.at(-1);
      if (last?.kind === "turn" && last.status === "running") {
        patch(d, d.items.length - 1, (turn) => ({ ...turn, planChanges: turn.planChanges + 1 }));
      }
      return;
    }
    case "state": {
      d.state = event;
      // A needs-input is always mid-turn: after a gap, or first after an opening, it starts the turn it waits in, as a
      // tool does, or the wait would show nowhere.
      if (event.state === "needs-input") {
        const at = currentTurn(d);
        const waiting: Waiting = { reason: event.reason ?? null, tool: event.tool ?? null };
        patch(d, at, (turn) => ({ ...turn, waiting }));
        return;
      }
      const last = d.items.at(-1);
      if (last?.kind !== "turn" || last.status !== "running") return;
      patch(d, d.items.length - 1, (turn) => ({ ...turn, waiting: null }));
      break;
    }
    case "diff":
      break;
  }
}

/**
 * The timeline after one batch, in `seq` order. An event at or below the last `seq` taken is old (a batch for an earlier
 * opening) and skipped; one past the next expected says events were skipped, shown once where they were, and the view
 * carries on (the owner's rule, 2026-12-16).
 */
export function applyEvents(timeline: Timeline, events: readonly SessionModelEvent[]): Timeline {
  const d: Draft = {
    seq: timeline.seq,
    items: [...timeline.items],
    plan: timeline.plan,
    state: timeline.state,
    made: timeline.made,
  };
  for (const event of events) {
    if (event.seq <= d.seq) continue;
    if (event.seq > d.seq + 1 && d.items.at(-1)?.kind !== "gap") {
      d.made += 1;
      d.items.push({ kind: "gap", key: `gap-${d.made}` });
    }
    d.seq = event.seq;
    apply(d, event);
  }
  let turns = d.items.filter((item) => item.kind === "turn").length;
  while (turns > TIMELINE_TURNS_MAX && d.items.length > 0) {
    if (d.items.shift()?.kind === "turn") turns -= 1;
  }
  return { seq: d.seq, items: d.items, plan: d.plan, state: d.state, made: d.made };
}

/**
 * The timeline after the panel opened again on the same pane (the page came back into view, or a lapsed lease): the new
 * opening's `seq` is where the stream picks up, and anything in between is events skipped. The gap is said whatever the
 * `seq`: a daemon counts nothing for a pane nobody watched, so an unchanged one still hides what happened, and one that
 * restarted numbers from zero again, so a lower one is taken as is rather than dropping every event below the old one.
 */
export function reopened(timeline: Timeline, seq: number): Timeline {
  const last = timeline.items.at(-1);
  if (last === undefined || last.kind === "gap") return seq === timeline.seq ? timeline : { ...timeline, seq };
  const made = timeline.made + 1;
  return { ...timeline, seq, made, items: [...timeline.items, { kind: "gap", key: `gap-${made}` }] };
}

/** A tool row's duration as the row says it ("1.2 s", "3 min"); null while it runs, or under a second. */
export function toolDuration(row: ToolRow): string | null {
  if (row.endedAt === null) return null;
  const ms = row.endedAt - row.startedAt;
  // The daemon stamps a batch's events as it takes them, one batch every `SESSION_VIEW_BATCH_MS`: under a second, a
  // start and an end in one batch read 0, so no number is said.
  if (ms < 1_000) return null;
  if (ms < 60_000) return `${(ms / 1_000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

const REASON_WORDS: Record<NeedsInputReason, string> = {
  question: "a question",
  permission: "a permission prompt",
  elicitation: "a form",
};

/** A needs-input marker's line: what the session waits on, answered in the agent's own app, never here. */
export function waitingLine(waiting: Waiting): string {
  const what = waiting.reason === null ? "you" : REASON_WORDS[waiting.reason];
  const tool = waiting.reason === "permission" && waiting.tool !== null ? ` for ${waiting.tool}` : "";
  return `Waiting on ${what}${tool}`;
}
