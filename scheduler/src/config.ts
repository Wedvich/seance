import {
  LAUNCH_LEDGER_MAX_AGE_MS,
  MEM_HIGH_PCT,
  MIN_FREE_MIB,
  STORE_TOMBSTONE_MS,
  type QuotaSpan,
} from "@seance/shared";

/** How long a quota window runs: the 5h session window, or any weekly (all-models or per-model). */
export type WindowSpan = QuotaSpan;

/** One tier's size and the gated models its quota covers (docs/scheduler.md, Settled defaults 17). */
export interface TierProfile {
  /** Quota relative to the largest tier; the per-task estimate there is `taskEstimatePct[span] / capacity`. */
  readonly capacity: number;
  /** `gatedModels` families this tier's quota covers; any other gated one is billed to credits. */
  readonly includes: readonly string[];
}

/**
 * Every tunable the routing reads. Defaults are docs/scheduler.md's "Settled
 * defaults"; changing one there is changing it here, and the reverse.
 */
export interface SchedulerConfig {
  /** Score weights; lower total wins. */
  readonly weights: {
    readonly accountPressure: number;
    /** CPU as a fraction, linear: a spike passes, so it only nudges. */
    readonly cpuPressure: number;
    /** Memory as the convex `(m/(1-m))²` cost, the same curve as account pressure. */
    readonly memPressure: number;
    readonly dependencyDistance: number;
    readonly queuePressure: number;
    /** Applied to the flat 0/1 `keepFree` component: an exclave kept free for a trait this task does not require. */
    readonly keepFree: number;
  };
  /** Subtracted from the lineage owner's total — the only thing stickiness does. */
  readonly stickyBonus: number;
  /** Projected usage above this, in any window, filters the account unless it may spill into credits. */
  readonly quotaLinePct: number;
  /** A window resetting within this counts as empty for the filter: a task started now runs mostly after it. */
  readonly resetGraceMs: number;
  /**
   * Fixed per-task usage estimate, percent of a window on a capacity-1 tier, by
   * the window's span (v1; tuned later from observed deltas). Per span because a
   * task's share of a week is a fraction of its share of five hours; per-model
   * weeklies take `7d`. A smaller tier's is scaled up by its `capacity`.
   */
  readonly taskEstimatePct: Readonly<Record<WindowSpan, number>>;
  /** By `ExclaveInfo.seatTier`. */
  readonly tiers: Readonly<Record<string, TierProfile>>;
  /**
   * A tier `tiers` lacks, or none reported (older daemon, non-Team
   * account): estimated as today, but including no gated model — an unknown
   * tier may bill one to credits, so it never gets one.
   */
  readonly unknownTier: TierProfile;
  /** Model families a tier bills to credits unless it `includes` them; found case-insensitively in the task's model. */
  readonly gatedModels: readonly string[];
  /** Disk floor, MiB free; above it disk adds nothing to the score. */
  readonly minFreeMib: number;
  /** Memory ceiling, whole percent used; at or over it the machine is filtered `mem_high`. */
  readonly memHighPct: number;
  /**
   * A task in `needs-input` this long is alerted once (`inputAlert`): well above the seconds an
   * auto-mode classifier call flickers it, well below the escalation. A question, which cannot
   * flicker, skips it (`questionAlert`).
   */
  readonly needsInputAlertMs: number;
  /** A task in `needs-input` this long is escalated once: re-alerted, never killed, its slot kept. */
  readonly needsInputEscalateMs: number;
  readonly reservationTtlMs: number;
  /**
   * A running task whose machine has been absent this long is `lost`: shown as
   * such, never dispatched again, until that machine answers for it or
   * `lostExpiryMs` gives up on it.
   */
  readonly lostAfterMs: number;
  /**
   * An in-flight task whose machine has been absent this long stops counting
   * toward the session limit (`SchedulerLimits.fleet`) and projected usage, its state unchanged:
   * nothing runs there while it sleeps. Short of `lostAfterMs`, which settles
   * reservations and writes a record. A blip or reconnect frees nothing; a
   * dark wake restarts the clock, so slots return only after the
   * connected-read window (~2.5 min) plus this. Counted again once its machine is back.
   */
  readonly slotReleaseAfterMs: number;
  /**
   * A `running` task whose session has sat idle at its prompt this long (its
   * own machine's `idle` event, nothing since) stops counting toward the
   * session limit and projected usage, as `slotReleaseAfterMs` does: nothing bills
   * while it waits for a reply. Counted again on its next state, over the limit
   * or not. `needs-input` keeps its slot: a dialog is mid-task.
   */
  readonly idleReleaseAfterMs: number;
  /**
   * A `lost` task whose machine went away (`absentSince`, else `createdAt`)
   * longer ago than this, and is disconnected now (a connected machine's
   * `sessions` is about to settle it), is `failed` `lost_expired`. Never pruned while `lost`,
   * it would hold no slot but outlive every term.
   */
  readonly lostExpiryMs: number;
  /**
   * An `awaiting-merge` task this long past `endedAt` (else `createdAt`) is
   * `failed` `merge_expired`, for the same reason. Its `after: "merged"`
   * dependents fail with it. Seven days because that is as long as a machine can
   * report the merge at all: its launch ledger evicts a task after
   * `LAUNCH_LEDGER_MAX_AGE_MS` or 128 launches, and a `here`
   * task is never read back, so past it nothing waits on a signal that can still arrive.
   */
  readonly mergeExpiryMs: number;
  /**
   * A continuation (`TaskSpec.continues`) still `ready` this long past `createdAt` is
   * `failed` `continue_expired`. Fixed, not per-machine: expiry runs in the leader and
   * leadership moves. Must stay below the launch ledger's age, since past that the
   * target daemon would refuse the continuation anyway, and failing earlier is never
   * premature.
   */
  readonly continueExpiryMs: number;
  /**
   * A pinned task (`pin.deviceId` or `pin.account`, no `continues`) still `ready` this
   * long past `createdAt` is `failed` `pin_expired`. Its target may be retired, re-keyed
   * or signed out for good, and a `ready` task is never pruned; a machine back later
   * would also start a prompt too stale to run unannounced. Fixed, as
   * `continueExpiryMs` is.
   */
  readonly pinExpiryMs: number;
  /**
   * How often a pass also reads `sessions` from each connected machine holding
   * a running or `awaiting-merge` task: the backstop for an `ended` event that
   * never arrived (its task would read `running` and hold its slot for good) and
   * a `branch-state` merge that did not (its dependents would wait for good).
   */
  readonly sweepIntervalMs: number;
  /**
   * How long a PR-less `ended` from a machine reporting exit statuses waits for
   * that machine's answer to stop listing the session (`#ending`). Past it the
   * task settles as the event would have without an exit: a claude that stays
   * alive after its SessionEnd hook must not hold its slot, and be asked about,
   * for good. Well past `sweepIntervalMs` plus a `sessions` op (10s): the
   * deadline also waits for a check out and one begun after it, so a late
   * exit is not dropped, and only a disconnected machine settles on it alone.
   */
  readonly endingTimeoutMs: number;
  /**
   * How long a placed task's machine may answer without listing its session or saying how it ended (a trimmed reply
   * with no entry for it: `unknownEnd`) before the task settles as gone, `failed` and continuable. Several sweeps, so
   * one trimmed reply never settles it; memory only, so a leader change restarts it and only delays the settle.
   */
  readonly unknownEndGraceMs: number;
  /**
   * Finished tasks kept for `queue` to show; older ones are pruned, so creates
   * stay under the store's `MAX_TASKS`.
   */
  readonly keepFinished: number;
  /**
   * A pass prunes only once the store holds this many records (held plus
   * unreadable): pruning every pass would delete a finished task an app is
   * about to name in `deps` before the app's create reaches us, failing it
   * `dependency_missing`. Below the store's `MAX_TASKS`, so apps' creates still
   * have room until it fires.
   */
  readonly pruneAt: number;
  /**
   * How long after an automatic quota pass was refused for a reason that can pass (a push that failed,
   * a PR that could not be read) the leader tries once more within the same window reset. Without
   * it the retry would fire on the next tick, into the same failure.
   */
  readonly quotaPassRetryMs: number;
  /**
   * How long after a machine's drain start (`drainStart`: `dr`, or `cl` from a daemon without `softClose`) the leader leaves its sessions alone before it passes their tasks off
   * (docs/drain.md `DRAIN_SELF_PASS_MS`): the window in which a reopen stops the drain before any session is
   * ended, and in which a session may pass itself. `drainWaitMs` is the one predicate that reads it.
   * Clients carry it as the literal "10 minutes" (the close sheet, `seance close`, MCP `set_machine_open`): a
   * change here updates those texts, which have no way to read it.
   */
  readonly drainSelfPassMs: number;
  /**
   * How long after a drain pass attempt on a task the leader tries it again while the machine stays closed.
   * A refusal is often a tree its session has yet to commit; without the wait the retry would fire on the
   * next tick, into the same refusal, and one push per tick is the cost it bounds.
   */
  readonly drainRetryMs: number;
}

export const DEFAULT_CONFIG: SchedulerConfig = {
  // Account and memory pressure are the convex `(u/(1-u))²` cost (1 at 50%, 16 at 80%), so memory
  // near full weighs like an account near its line (owner, 2026-12-16: memory is what has killed
  // sessions; a CPU spike passes). CPU is a linear fraction worth 2 at full, and the farthest base
  // 2, on the scale of an account near 60% (docs/scheduler.md). keepFree is a flat 1: at 8 it is
  // worth eight in-flight tasks on a competitor (queuePressure), a competitor near 74% memory, or an
  // account near 74% at the start of a window (less of it counts later, scaled by the window left),
  // so a kept-free machine fills last, never not at all. Ties go by deviceId.
  weights: { accountPressure: 1, cpuPressure: 2, memPressure: 1, dependencyDistance: 4, queuePressure: 1, keepFree: 8 },
  stickyBonus: 2,
  quotaLinePct: 90,
  resetGraceMs: 15 * 60_000,
  taskEstimatePct: { "5h": 5, "7d": 1 },
  // Premium tiers have 5× a standard tier's limits, and only they cover Fable from quota.
  tiers: {
    team_tier_1: { capacity: 1, includes: ["fable"] },
    team_standard: { capacity: 1 / 5, includes: [] },
  },
  unknownTier: { capacity: 1, includes: [] },
  gatedModels: ["fable"],
  minFreeMib: MIN_FREE_MIB,
  memHighPct: MEM_HIGH_PCT,
  needsInputAlertMs: 2 * 60_000,
  needsInputEscalateMs: 30 * 60_000,
  // Outlives the leader's wait for a spawn reply (`OP_TIMEOUT_MS.spawn`): a daemon past its fetch deadline launches nothing.
  reservationTtlMs: 240_000,
  lostAfterMs: 15 * 60_000,
  slotReleaseAfterMs: 2 * 60_000,
  // docs/scheduler.md, Settled defaults 20.
  idleReleaseAfterMs: 10 * 60_000,
  lostExpiryMs: 7 * 24 * 60 * 60_000,
  // Tied to the ledger: past its age no machine can report the merge (`mergeExpiryMs` doc).
  mergeExpiryMs: LAUNCH_LEDGER_MAX_AGE_MS,
  // docs/scheduler.md, Settled defaults 19.
  continueExpiryMs: 4 * 24 * 60 * 60_000,
  // docs/scheduler.md, Settled defaults 21. The tombstone's life by choice, not by need.
  pinExpiryMs: STORE_TOMBSTONE_MS,
  sweepIntervalMs: 120_000,
  endingTimeoutMs: 300_000,
  unknownEndGraceMs: 10 * 60_000,
  keepFinished: 50,
  pruneAt: 96,
  // docs/scheduler.md, Settled defaults 22.
  quotaPassRetryMs: 5 * 60_000,
  drainSelfPassMs: 10 * 60_000,
  drainRetryMs: 5 * 60_000,
};
