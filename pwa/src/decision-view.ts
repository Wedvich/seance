import {
  AGENT_NAMES,
  accountNameIn,
  fleetTraits,
  formatNotBefore,
  knownAccounts,
  landedSeveral,
  lastHeardAt,
  openPrCount,
  reasonText,
  sessionExit,
  taskFailureText,
  traitHealthByMachine,
  type AgentLoginKind,
  type Candidate,
  type Decision,
  type Machine,
  type QuotaBasis,
  type Reason,
  type Score,
  type Task,
} from "@seance/shared";
import { sleepingMachine } from "./asleep.ts";
import { agentMark } from "./fleet-view.ts";
import type { PreviewState } from "./state.ts";
import { isMoment, timed, type AccountPart, type Moment, type Timed } from "./timed.ts";
import { failedBody, seen } from "./view.ts";

/**
 * A decision record as sentences: "chose X because …, rejected Y because …"
 * (the `Decision` that DESIGN.md's Scheduler section has `route.ts` return). Pure, so every reason and component
 * line is testable without a DOM; the card only lays these out.
 */

export interface DecisionLine {
  /** `deviceId/exclave`: unique in a record, where `where` is names, which two machines can share. */
  readonly id: string;
  /** `machine · exclave`, or the machine alone for a daemon that reports no exclaves. */
  readonly where: string;
  readonly outcome: "chosen" | "scored" | "rejected";
  readonly why: string;
  /** The account reading the candidate was judged on, worded as the account cards word it. */
  readonly quota: Timed | null;
}

export interface DecisionSummary {
  readonly headline: string;
  readonly chosen: DecisionLine | null;
  /** Scored losers first, best first, then the rejected — the record's own order. */
  readonly others: readonly DecisionLine[];
  /** Candidates the leader cut from this copy (`Decision.trimmed`): `others` is then partial. */
  readonly omitted: { readonly count: number; readonly text: string } | null;
}

export function sameMoment(a: Moment | undefined, b: Moment | undefined): boolean {
  return a === b || (a !== undefined && b !== undefined && a.text === b.text && a.at === b.at);
}

function sameTimed(a: Timed | null, b: Timed | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.length === b.length &&
    a.every((part, i) => {
      const other = b[i];
      if (typeof part === "string" || typeof other === "string" || other === undefined) return part === other;
      if (isMoment(part) || isMoment(other)) return isMoment(part) && isMoment(other) && sameMoment(part, other);
      return part.text === other.text && part.agent.kind === other.agent.kind;
    })
  );
}

function sameLine(a: DecisionLine | null, b: DecisionLine | null): boolean {
  if (a === null || b === null) return a === b;
  return (
    a.id === b.id && a.where === b.where && a.outcome === b.outcome && a.why === b.why && sameTimed(a.quota, b.quota)
  );
}

/**
 * Whether two summaries render alike, instants included (a `<time>` carries its own). The app re-derives every
 * summary on each state change, so a card compares what it shows rather than which object it was handed.
 */
export function sameSummary(a: DecisionSummary, b: DecisionSummary): boolean {
  return (
    a.headline === b.headline &&
    sameLine(a.chosen, b.chosen) &&
    a.others.length === b.others.length &&
    a.others.every((other, i) => sameLine(other, b.others[i] ?? null)) &&
    a.omitted?.count === b.omitted?.count &&
    a.omitted?.text === b.omitted?.text
  );
}

function omittedOf(decision: Decision): DecisionSummary["omitted"] {
  const count = decision.trimmed ?? 0;
  if (count === 0) return null;
  return { count, text: `${count} more not shown — left out to keep the record small` };
}

function lineId(deviceId: string, exclave: string | null): string {
  return `${deviceId}/${exclave ?? ""}`;
}

function where(candidate: Candidate): string {
  return candidate.exclave === null ? candidate.machine : `${candidate.machine} · ${candidate.exclave}`;
}

/** Two places, never more: the components are small fractions or a convex cost, and a third digit is noise. */
function n(value: number): string {
  return value.toFixed(2);
}

function scoreText(score: Score): string {
  const { components: c } = score;
  const parts = [
    `account ${n(c.accountPressure)}`,
    `load ${Math.round(c.machinePressure * 100)}%`,
    `queue ${c.queuePressure}`,
  ];
  if ((c.keepFree ?? 0) > 0) parts.push("kept free");
  if (c.dependencyDistance > 0) parts.push(`distance ${n(c.dependencyDistance)}`);
  if (score.sticky > 0) parts.push(`continuation −${n(score.sticky)}`);
  return `score ${n(score.total)} (${parts.join(" · ")})`;
}

/**
 * The observed line of an account card (`fleet-view.ts`): source, age, and
 * the machine that saw it, asleep or not — so the age on a decision reads
 * exactly as it does where the quota itself is shown.
 */
function quotaText(
  quota: QuotaBasis | undefined,
  decision: Decision,
  machines: readonly Machine[],
  now: number,
): Timed | null {
  if (quota === undefined) return null;
  const observer = machines.find((m) => m.deviceId === quota.observer);
  const named = observer?.name ?? decision.candidates.find((c) => c.deviceId === quota.observer)?.machine;
  const at = seen(quota.observedAt * 1000, now);
  if (named === undefined) return timed`quota: ${quota.source} · ${at}`;
  return timed`quota: ${quota.source} · ${at} on ${observer?.connected === false ? `${named}, asleep` : named}`;
}

/**
 * A placed task already spends them: "would" is wrong for a record read after the fact. A spill
 * past the line alone is a forecast in either tense — credits bill only once the window is full.
 */
function spillText(candidate: Candidate, tense: "would" | "did"): string | null {
  const { spill } = candidate;
  if (spill === undefined) return null;
  if (spill.spending !== true) {
    return `may spill into credits (${spill.window} projected at ${Math.round(spill.projectedPct)}%)`;
  }
  return tense === "would" ? `would spend credits (${spill.window} full)` : `spending credits (${spill.window} full)`;
}

function line(
  candidate: Candidate,
  outcome: DecisionLine["outcome"],
  decision: Decision,
  machines: readonly Machine[],
  now: number,
  winner: Candidate | undefined,
  tense: "would" | "did",
): DecisionLine {
  const quota = quotaText(candidate.quota, decision, machines, now);
  const id = lineId(candidate.deviceId, candidate.exclave);
  if (outcome === "rejected") {
    // Reasons a leader a version ahead minted are dropped at parse: say so rather than show none.
    const why =
      candidate.rejected.length === 0
        ? "rejected for a reason this app can't read; the leader may run another version"
        : candidate.rejected.map(reasonText).join(", ");
    return { id, where: where(candidate), outcome, why, quota };
  }
  const score = candidate.score;
  const scored = score === undefined ? "scored" : scoreText(score);
  const spill = spillText(candidate, tense);
  const why =
    outcome === "chosen"
      ? ["lowest score", scored, spill].filter((part) => part !== null).join(" — ")
      : [lostBy(scored, candidate, winner), spill].filter((part) => part !== null).join(" — ");
  return { id, where: where(candidate), outcome, why, quota };
}

/** An exact tie is named as one: `route` breaks it by device id, then exclave, so the record reproduces. */
function lostBy(scored: string, candidate: Candidate, winner: Candidate | undefined): string {
  const score = candidate.score;
  const best = winner?.score;
  if (best === undefined || score === undefined) return scored;
  if (score.total === best.total) {
    const breaker = candidate.deviceId === winner?.deviceId ? "the exclave sorted first" : "the lower device id";
    return `tied, ${scored} — a tie goes to ${breaker}`;
  }
  return `scored higher, ${scored} against ${n(best.total)}`;
}

/** The scored candidate the record chose; undefined when it chose none, or one a leader a version ahead left out. */
function winnerOf(decision: Decision): Candidate | undefined {
  const { chosen } = decision;
  if (chosen === null) return undefined;
  return decision.candidates.find(
    (c) => c.deviceId === chosen.deviceId && c.exclave === chosen.exclave && c.score !== undefined,
  );
}

/** Where the record chose, as `where` words it; the bare device id for a winner it left out. */
function chosenName(decision: Decision): string | null {
  if (decision.chosen === null) return null;
  const winner = winnerOf(decision);
  return winner === undefined ? decision.chosen.deviceId : where(winner);
}

/**
 * Scores this close are a coin toss by the time the task is queued. On `DEFAULT_CONFIG.weights` one task in flight on a
 * machine is 1, and 0.25 is about a 6% swing in its load (weight 4) or the gap between two accounts on one machine as
 * their quota readings move (0.02–0.12 measured 2026-12-14), so the next status beat or placement can reverse it.
 */
export const PREVIEW_NEAR_TIE = 0.25;

/** The best scored loser when it is within `PREVIEW_NEAR_TIE` of the winner: the one a moment's change would pick. */
function nearTie(decision: Decision, winner: Candidate | undefined): Candidate | undefined {
  const best = winner?.score;
  if (best === undefined) return undefined;
  const runnerUp = decision.candidates.find((c) => c !== winner && c.score !== undefined);
  if (runnerUp?.score === undefined) return undefined;
  return runnerUp.score.total - best.total <= PREVIEW_NEAR_TIE ? runnerUp : undefined;
}

/** A preview's headline; a near tie is worded as a lean, not a promise. */
function wouldHeadline(name: string, decision: Decision, winner: Candidate | undefined): string {
  const close = nearTie(decision, winner);
  return close === undefined
    ? `Would start on ${name}.`
    : `Would likely start on ${name} (${where(close)} about even).`;
}

/**
 * `tense`: a preview says what would happen, a placed task what did. A record
 * whose winner is not among its candidates (a leader a version ahead) still
 * names the target it chose.
 */
export function describeDecision(
  decision: Decision,
  machines: readonly Machine[],
  now: number,
  tense: "would" | "did",
): DecisionSummary {
  const { chosen } = decision;
  const winner = winnerOf(decision);
  const others = decision.candidates
    .filter((c) => c !== winner)
    .map((c) => line(c, c.score === undefined ? "rejected" : "scored", decision, machines, now, winner, tense));
  const omitted = omittedOf(decision);
  if (chosen === null) {
    return {
      headline:
        // A record cut to nothing still had candidates: it is a full fleet, not an empty one.
        decision.candidates.length === 0 && omitted === null
          ? "No machine is registered to take it."
          : tense === "would"
            ? "No machine can take it right now."
            : "Waiting — no machine can take it yet.",
      chosen: null,
      others,
      omitted,
    };
  }
  const name = winner === undefined ? chosen.deviceId : where(winner);
  return {
    headline: tense === "would" ? wouldHeadline(name, decision, winner) : `Placed on ${name}.`,
    chosen:
      winner === undefined
        ? { id: lineId(chosen.deviceId, chosen.exclave), where: name, outcome: "chosen", why: "chosen", quota: null }
        : line(winner, "chosen", decision, machines, now, undefined, tense),
    others,
    omitted,
  };
}

/** Candidate rows the Queue menu's preview shows: the popover never scrolls (a scroll inside it would close it). */
export const PREVIEW_BLOCK_ROWS = 3;

/** The placement preview as the Queue button's menu shows it: compact, no disclosure, nothing to focus. */
export type PreviewBlock =
  | { readonly kind: "asking" }
  | { readonly kind: "failed"; readonly message: string }
  | {
      readonly kind: "decided";
      /** A re-ask in flight: the previous answer stands, dimmed. */
      readonly pending: boolean;
      readonly age: Moment;
      readonly headline: string;
      /** The candidates turned down, the record's order, cut to `PREVIEW_BLOCK_ROWS`. */
      readonly others: readonly DecisionLine[];
      /** What the cut and the leader's own trim left out; null when every candidate shows. */
      readonly more: string | null;
    };

export function previewBlock(preview: PreviewState, machines: readonly Machine[], now: number): PreviewBlock {
  const pending = preview.kind === "loading";
  const decision = preview.kind === "ok" ? preview.decision : pending ? preview.previous : undefined;
  if (decision === undefined) {
    return preview.kind === "failed" ? { kind: "failed", message: preview.message } : { kind: "asking" };
  }
  const summary = describeDecision(decision, machines, now, "would");
  const others = summary.others.slice(0, PREVIEW_BLOCK_ROWS);
  const left = summary.others.length - others.length + (summary.omitted?.count ?? 0);
  return {
    kind: "decided",
    pending,
    age: seen(decision.at, now),
    headline: summary.headline,
    others,
    more: left === 0 ? null : `${left} more ${left === 1 ? "candidate" : "candidates"} not shown`,
  };
}

/**
 * The Queue button's Start now row, read off the placement preview. `sub` is set only when it says
 * something the label does not: a target, what it goes past, or why it is greyed.
 */
export interface StartNowItem {
  readonly sub?: string;
  readonly enabled: boolean;
}

const PLAIN: StartNowItem = { enabled: true };

/**
 * The prompt form's Start now, under the menu's preview block: where the preview
 * chose a target the block already names it, so the sub-line does not. A target
 * the preview did not choose (a lone candidate held by what `run-now` lifts) is
 * still named here: the block calls that one rejected.
 */
export function startNowItem(preview: PreviewState | null, pastPause: boolean): StartNowItem {
  // The decision the block shows: a re-ask must not un-gate the item under a dimmed "no machine can take it".
  const decision =
    preview?.kind === "ok" ? preview.decision : preview?.kind === "loading" ? (preview.previous ?? null) : null;
  if (decision !== null && decision.chosen !== null) return PLAIN;
  return decisionStartNowItem(decision, pastPause);
}

/**
 * Start now for a task already queued (its latest decision, if the leader has
 * made one), where nothing beside it names a target.
 *
 * The preview routes with the limit and the pause applied, so a candidate turned
 * down for what `run-now` lifts alone (`liftable`) is one it would take; anything
 * else it rejects holds Start now too. No decision to go by (asking, failed, a
 * pinned form) is no reason to block a tap the leader answers for itself.
 * `pastPause`: the verified leader's `run-now` lifts a whole-queue pause
 * (`CAPABILITIES.runNowPaused`).
 */
export function decisionStartNowItem(decision: Decision | null, pastPause: boolean): StartNowItem {
  if (decision === null) return PLAIN;
  const chosen = chosenName(decision);
  const held = decision.candidates.filter((c) => liftable(c, pastPause));
  // `run-now` weighs the held candidates too, unscored in the preview, so the target it picks is unknown.
  if (chosen !== null) {
    return held.length === 0 ? { sub: `Spawn on ${chosen}`, enabled: true } : PLAIN;
  }
  const [only] = held;
  if (only === undefined) {
    // A leader that keeps the pause: say the pause holds it, not that no machine could take it.
    const pausedAlone = !pastPause && decision.candidates.some((c) => liftable(c, true));
    return { sub: pausedAlone ? "The queue is paused" : "No machine can take it right now", enabled: false };
  }
  if (held.length === 1) return { sub: `Spawn on ${where(only)}`, enabled: true };
  const past = [
    held.some((c) => c.rejected.some(isQueuePause)) ? "the pause" : null,
    held.some((c) => c.rejected.some((r) => r.code === "cap_reached")) ? "the session limit" : null,
  ].filter((part) => part !== null);
  return { sub: `Past ${past.join(" and ")}`, enabled: true };
}

function isQueuePause(reason: Reason): boolean {
  return reason.code === "paused" && reason.scope === "queue";
}

/**
 * Turned down only for what `run-now` lifts: the session limit, and with `pastPause` a whole-queue
 * pause. An account's pause is a person closing that account, which `run-now` keeps.
 */
function liftable(candidate: Candidate, pastPause: boolean): boolean {
  return (
    candidate.rejected.length > 0 &&
    candidate.rejected.every((r) => r.code === "cap_reached" || (pastPause && isQueuePause(r)))
  );
}

/**
 * Why a needs-input task waits, as the clause after "It": hedged for a permission, since the
 * state also covers an approved call still running and the engine gives no settled-ask signal.
 */
function waitClause(task: Task): { readonly hedged: boolean; readonly text: string } {
  if (task.inputReason === "question") return { hedged: false, text: "asking a question" };
  if (task.inputReason === "elicitation") return { hedged: false, text: "waiting for an answer to an MCP server" };
  if (task.inputReason !== "permission") return { hedged: false, text: "waiting for input" };
  const text =
    task.inputTool === undefined ? "waiting for permission" : `waiting for permission to use ${task.inputTool}`;
  return { hedged: true, text };
}

/** The wait for a row's body, lower case: "may be waiting for permission to use Bash". */
export function inputWait(task: Task): string {
  const { hedged, text } = waitClause(task);
  return hedged ? `may be ${text}` : text;
}

/** The headline's sentence: "It's asking a question", "It may be waiting for permission to use Bash". */
function inputSentence(task: Task): string {
  const { hedged, text } = waitClause(task);
  return hedged ? `It may be ${text}` : `It's ${text}`;
}

/**
 * A Work card's headline: a running task on an awake machine is just that machine's name, since its section already
 * says it runs; every other state, and a sleeping machine, keeps the verdict's sentence.
 */
export function cardHeadline(
  task: Task,
  machines: readonly Machine[],
  aliases: Readonly<Record<string, string>>,
  now: number,
  leaderNow: number = now,
): Timed {
  const at = task.assignment;
  if (task.state !== "running" || at === undefined || sleepingMachine(task, machines) !== undefined) {
    return taskHeadline(task, machines, aliases, now, leaderNow);
  }
  const listed = machines.find((m) => m.deviceId === at.deviceId);
  return timed`${listed?.name ?? at.deviceId} · ${accountPart(listed, at.exclave, task.spec.agent, aliases)}`;
}

/** What became of a queued task, in one line: the verdict's headline. */
export function taskHeadline(
  task: Task,
  machines: readonly Machine[],
  aliases: Readonly<Record<string, string>>,
  now: number,
  leaderNow: number = now,
): Timed {
  const deferred = notBeforeLine(task, leaderNow);
  // A blocked task keeps its "Waiting on" headline: that wait outlasts the time, and the body carries the time.
  if (deferred !== null && task.state !== "blocked") return [`Queued — ${deferred}.`];
  const headline = headlineOf(task, machines, aliases, now);
  return typeof headline === "string" ? [headline] : headline;
}

/**
 * "until Wed 18 Nov, 21:30" while a waiting task's not-before time is still ahead of the leader's clock
 * (`leaderNow`: the device's plus the skew), else null. It stands in for everything the decision says: a
 * deferred task is never routed, so a decision on it is from before the time was set or is stale.
 */
export function notBeforeLine(task: Task, leaderNow: number): string | null {
  const at = task.spec.notBefore;
  if (at === null || at === undefined || leaderNow >= at) return null;
  if (task.state !== "queued" && task.state !== "blocked" && task.state !== "ready") return null;
  return `until ${formatNotBefore(at)}`;
}

/**
 * The account a placed task bills, as `accountPart` reads it, by id: null before it is placed, or while its machine's
 * blob names no signed-in login for it.
 */
export function taskAccountId(task: Task, machines: readonly Machine[]): string | null {
  const at = task.assignment;
  if (at === undefined) return null;
  const machine = machines.find((m) => m.deviceId === at.deviceId);
  return placedAccountId(machine, at.exclave, task.spec.agent) ?? null;
}

function placedAccountId(
  machine: Machine | undefined,
  exclave: string,
  agent: AgentLoginKind | undefined,
): string | null | undefined {
  return agent === undefined
    ? machine?.exclaves?.find((e) => e.id === exclave)?.accountId
    : machine?.logins?.find((l) => l.agent === agent)?.accountId;
}

/**
 * The account a placed task bills, as the scheduler's `accountOf` reads it: a Claude task its exclave's login, any
 * other agent the machine's own login of that agent, whatever exclave supplies the clone. Named by the account's
 * alias, else the exclave's id or the agent's name, as its account card is titled: never the email, too long for a
 * headline.
 */
function accountPart(
  machine: Machine | undefined,
  exclave: string,
  agent: AgentLoginKind | undefined,
  aliases: Readonly<Record<string, string>>,
): AccountPart {
  const aliased = (accountId: string | null | undefined, fallback: string): string =>
    accountId === null || accountId === undefined || !Object.hasOwn(aliases, accountId)
      ? fallback
      : (aliases[accountId] ?? fallback);
  const accountId = placedAccountId(machine, exclave, agent);
  if (agent === undefined) return { text: aliased(accountId, exclave), agent: agentMark(null) };
  return { text: aliased(accountId, AGENT_NAMES[agent]), agent: agentMark(agent) };
}

function headlineOf(
  task: Task,
  machines: readonly Machine[],
  aliases: Readonly<Record<string, string>>,
  now: number,
): string | Timed {
  const at = task.assignment ?? task.reservation;
  const listed = at === undefined ? undefined : machines.find((m) => m.deviceId === at.deviceId);
  const machine = at === undefined ? undefined : (listed?.name ?? at.deviceId);
  const place =
    at === undefined
      ? timed``
      : timed` on ${machine ?? ""} · ${accountPart(listed, at.exclave, task.spec.agent, aliases)}`;
  const asleep = sleepingMachine(task, machines);
  const slept = asleep === undefined ? timed`` : timed` — its machine went to sleep ${seen(lastHeardAt(asleep), now)}`;
  switch (task.state) {
    case "queued":
      return "Queued — waiting for the scheduler.";
    case "blocked":
      return "Queued — waiting on the tasks it depends on.";
    case "ready":
      return "Queued — waiting for a machine.";
    case "reserved":
      return asleep === undefined ? timed`Starting${place}…` : timed`Starting${place}${slept}.`;
    case "running":
      return timed`It's running${place}${slept}.`;
    case "needs-input":
      return timed`${inputSentence(task)}${place}${slept}.`;
    case "lost":
      // The leader's `lost` is the sleep itself; "Lost" stays for a machine back or gone.
      if (asleep !== undefined) return timed`Asleep${place}${slept}.`;
      if (listed !== undefined) return timed`Lost${place} — its machine is back but hasn't answered for it yet.`;
      return task.absentSince === undefined
        ? timed`Lost${place} — its machine stopped answering.`
        : timed`Lost${place} — its machine went away ${seen(task.absentSince, now)}.`;
    case "awaiting-merge":
      // A leader since 2026-11-30 settles this `done` by `merged`; an older one leaves it waiting on a report its
      // ended session can no longer send, which only mark-done ends.
      if (task.merged === true) return timed`Merged${place} — its session ended without reporting done.`;
      // A task with several PRs settles once none is open (DESIGN.md, "Several PRs").
      if (openPrCount(task) > 1) {
        return timed`Its session ended${place} — waiting for its ${String(openPrCount(task))} PRs to merge.`;
      }
      return timed`Its session ended${place} — waiting for the PR to merge.`;
    case "done":
      // `leftRunning` is "marked by hand" only for `manual`: the leader settles a merged PR whose session it never stopped.
      if (task.doneBy === "merged") {
        const merged = landedSeveral(task) ? "Its PRs merged" : "Its PR merged";
        return task.leftRunning === true
          ? timed`${merged} — its session may still be running${place}.`
          : timed`${merged}${place}.`;
      }
      if (task.leftRunning === true) return timed`Marked done — its session may still be running${place}.`;
      // Marked by hand: nothing saw it finish, so "finished" would claim too much.
      if (task.doneBy === "linear") return timed`Its Linear issue was closed${place}.`;
      if (task.doneBy === "reported") return timed`It reported done${place}.`;
      return task.doneBy === "manual" ? timed`Marked done${place}.` : timed`It finished${place}.`;
    case "failed":
      if (task.failure?.code === "dispatch_unconfirmed") {
        return timed`Never confirmed${place} — it may have started there.`;
      }
      if (task.failure?.code === "lost_expired") {
        return timed`Given up${place} — its session may still be running there.`;
      }
      if (task.failure?.code === "merge_expired") return "No merge seen for its PR — the scheduler gave up waiting.";
      if (task.failure?.code === "session_failed") {
        // No `exit` from an older leader: how it ended is unknown, and `sessionExit` says so.
        const { clause, hint } = sessionExit(task.failure.exit, task.failure.oomKill);
        const lacked = task.spec.until === "reported" ? "with no done report" : "with no PR";
        return timed`Its session ${clause}${place}${hint === undefined ? "" : `, ${hint}`}, ${lacked}.`;
      }
      if (task.failure?.code === "session_closed") {
        const lacked = task.spec.until === "reported" ? "with no done report" : "with no PR";
        return timed`Its session was gone${place} before it exited (window closed, or machine or tmux stopped), ${lacked}.`;
      }
      // A scheduler-set failure never reached a machine; only a daemon refusal "didn't take" there.
      return task.failure !== undefined && taskFailureText(task.failure.code) !== null
        ? "It won't run."
        : timed`It didn't take${place}.`;
    case "cancelled":
      return task.leftRunning === true ? timed`Cancelled — its session may still be running${place}.` : "Cancelled.";
    case "superseded":
      return task.leftRunning === true
        ? timed`Passed to a successor — its session may still be running${place}.`
        : "Passed to a successor.";
  }
}

/** How many rejected places a wait reason names before "+N more". */
const WAITING_LIMIT = 3;

/**
 * Why a ready task is still waiting, from its decision: each place that took it
 * out and the reasons, the clause `reasonText` words. Places the pin or the
 * avoid list rules out (`pin_mismatch`, `avoided`) are left out whole — the pin is the ask, not news —
 * and so is a place that lacks a required trait (`trait_absent`) or whose probe for it fails (`trait_unhealthy`),
 * whatever else is wrong with it: what the task requires is the ask, and `requiresLine` says which machines have
 * it and whose probe is failing. Null with no decision yet, or one that chose a place.
 */
export function waitingText(task: Task): string | null {
  const { decision } = task;
  if (task.state !== "ready" || decision === undefined || decision.chosen !== null) return null;
  const places = decision.candidates
    // A place the pin, the avoid list or a required trait rules out is moot whatever else is wrong with it (an
    // offline machine the task was never going to use is not news, and waking it would not help).
    .filter(
      (candidate) =>
        !candidate.rejected.some(
          (r) =>
            r.code === "pin_mismatch" ||
            r.code === "avoided" ||
            r.code === "trait_absent" ||
            r.code === "trait_unhealthy",
        ),
    )
    .filter((candidate) => candidate.rejected.length > 0)
    .map((candidate) => `${where(candidate)}: ${candidate.rejected.map(reasonText).join(", ")}`);
  if (places.length === 0) return null;
  const more = places.length - WAITING_LIMIT;
  return `${places.slice(0, WAITING_LIMIT).join("; ")}${more > 0 ? `; +${more} more` : ""}`;
}

/** A machine's registry name, else a short id: a forgotten machine still reads as something. */
function machineLabel(machines: readonly Machine[], deviceId: string): string {
  return machines.find((m) => m.deviceId === deviceId)?.name ?? deviceId.slice(0, 8);
}

/** "Avoids <machine>, <machine>" (capped like `waitingText`) for a task with an avoid list; null otherwise. */
export function avoidLine(task: Task, machines: readonly Machine[]): string | null {
  const avoid = task.spec.avoid ?? [];
  if (avoid.length === 0) return null;
  const labels = avoid.slice(0, WAITING_LIMIT).map((id) => machineLabel(machines, id));
  const more = avoid.length - WAITING_LIMIT;
  return `Avoids ${labels.join(", ")}${more > 0 ? `, +${more} more` : ""}`;
}

/** Names capped like `waitingText`: the first few, then ", +N more". */
function cappedNames(names: readonly string[]): string {
  const more = names.length - WAITING_LIMIT;
  return `${names.slice(0, WAITING_LIMIT).join(", ")}${more > 0 ? `, +${more} more` : ""}`;
}

/**
 * What a task requires, one clause per trait: "Needs atlas (on Desktop, Laptop)" with the machines that declare it
 * (capped like `waitingText`), or "Needs atlas — no machine has it" when none does. A machine whose probe for the
 * trait is failing (on every exclave that carries it: `traitHealthByMachine`, the one rule routing shares) is
 * named apart — "Needs atlas (Laptop's probe is failing)", "(on Desktop; Laptop's probe is failing)", or "probe
 * failing on A, B" for several. Null for a task requiring nothing.
 */
export function requiresLine(task: Task, machines: readonly Machine[], now: number): string | null {
  const { requires } = task.spec;
  if (requires === undefined || requires.length === 0) return null;
  const fleet = fleetTraits(machines);
  return requires
    .map((trait) => {
      const holders = fleet.get(trait) ?? [];
      if (holders.length === 0) return `Needs ${trait} — no machine has it`;
      const { failing } = traitHealthByMachine(machines, trait, now);
      if (failing.length === 0) return `Needs ${trait} (on ${cappedNames(holders)})`;
      const probe =
        failing.length === 1 ? `${failing[0]}'s probe is failing` : `probe failing on ${cappedNames(failing)}`;
      const healthy = holders.filter((name) => !failing.includes(name));
      return `Needs ${trait} (${healthy.length === 0 ? "" : `on ${cappedNames(healthy)}; `}${probe})`;
    })
    .join(" · ");
}

/** "Pinned to <machine> · <account>" for a pinned task; null otherwise. The labels are display text from the registry. */
export function pinLine(
  task: Task,
  machines: readonly Machine[],
  aliases: Readonly<Record<string, string>>,
): string | null {
  const { pin } = task.spec;
  if (pin === undefined) return null;
  const parts: string[] = [];
  if (pin.deviceId !== undefined) parts.push(machineLabel(machines, pin.deviceId));
  if (pin.account !== undefined) {
    const known = knownAccounts(machines, [pin.account]);
    parts.push(
      accountNameIn(known, pin.account, Object.hasOwn(aliases, pin.account) ? aliases[pin.account] : undefined),
    );
  }
  return parts.length === 0 ? null : `Pinned to ${parts.join(" · ")}`;
}

/** Keyed on `assignment`, not the state: a waiting task marked done was never placed, so its decision stays a "would". */
export function isPlaced(task: Task): boolean {
  return task.assignment !== undefined;
}

/** A cancel or a mark done that could not reach the task's machine: whatever session it had may outlive the record. */
const LEFT_RUNNING =
  "Its machine was away, so nothing was stopped there. Close the session on that machine if it is still running.";

/** What the person can do next about a task the scheduler holds, by its state. */
export function queuedBody(task: Task): string {
  switch (task.state) {
    case "queued":
      return "It is in the queue. The scheduler picks it up as soon as one is running. Nothing is running yet.";
    case "blocked":
      return "It waits for the tasks it depends on. Nothing is running yet.";
    case "ready":
      return "The scheduler holds it and places it as soon as a machine can take it. Nothing is running yet.";
    case "reserved":
      return "The scheduler picked a machine and is starting the session there.";
    case "running":
    case "needs-input":
      return "Open Claude on your phone and continue the session from there.";
    case "lost":
      return "Its machine stopped answering and the session may still be alive there, so the scheduler starts it nowhere else unless that machine proves it never began. It settles once that machine is back, or is given up on after a week.";
    case "awaiting-merge":
      if (task.merged === true) {
        return "Its PR merged, but it was set to settle on its session's done report, which has not come. Tasks that wait for it to be done stay blocked; mark it done if the work is finished. The scheduler gives up after a week, and they fail.";
      }
      return "The session ended with a pull request open. Tasks that wait for it to merge stay blocked until it does; the scheduler gives up after a week, and they fail.";
    case "done":
      if (task.doneBy === "merged") {
        const merged = "Its pull request merged, so the scheduler marked it done.";
        // Not LEFT_RUNNING: a settle off a live session leaves it running with its machine present.
        return task.leftRunning === true
          ? `${merged} Its session was left as it was. Close the session on that machine if it is still running.`
          : merged;
      }
      if (task.leftRunning === true) return `Marked done by hand. ${LEFT_RUNNING}`;
      if (task.doneBy === "linear") return "Its Linear issue was closed, so the scheduler marked it done.";
      if (task.doneBy === "reported") return "Its session reported it done.";
      return task.doneBy === "manual" ? "Marked done by hand." : "The session ended.";
    case "failed":
      return failedBody(
        task.failure?.code,
        task.failure?.exit,
        task.spec.until,
        task.failure?.oomKill,
        task.failure?.message,
      );
    case "cancelled":
      return task.leftRunning === true ? LEFT_RUNNING : "Nothing is running.";
    case "superseded": {
      const passed = `Its work went to task ${task.successor ?? "unknown"}, which continues it.`;
      return task.leftRunning === true ? `${passed} ${LEFT_RUNNING}` : passed;
    }
  }
}
