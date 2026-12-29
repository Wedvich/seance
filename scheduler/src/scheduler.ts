import {
  amendSpec,
  depsBasis,
  CAPABILITIES,
  continuationUnderway,
  taskRef,
  withoutTaskTags,
  DECISION_MAX_CANDIDATES,
  autonomyOf,
  PASS_CLOSE_GRACE_MS,
  parseSpillStamp,
  passOffer,
  promptBasis,
  queuedTask,
  quote,
  REPEAT_LIMITS,
  successorPrompt,
  successorSpec,
  CARRIED_BRANCHES_MAX,
  type CarriedBranch,
  type CarriedPush,
  type AgentLoginKind,
  type AmendRefusal,
  type AmendRequest,
  type BranchState,
  type CustodianEvent,
  type FleetQuotaEntry,
  type IdleNote,
  type IdleRelease,
  type DrainRefusal,
  type IdleTaskRef,
  type PrAlertStamp,
  type PassResponse,
  type QuotaAlertReason,
  type PrStatus,
  type RepeatEnd,
  type PauseHold,
  type PauseRequest,
  type ResumeRequest,
  type SchedulerLimits,
  type SessionState,
  type SetLimitsRequest,
  type SpillStamp,
  type SuccessorTrigger,
  type Target,
  type TaskDep,
  closedAt,
  drainStart,
} from "@seance/shared";
import { isDeepStrictEqual } from "node:util";
import {
  escalation,
  inputAlert,
  inputClock,
  prBlockedAlert,
  questionAlert,
  SpillAlerts,
  type SchedulerAlert,
} from "./alerts.ts";
import { dispatchOrder } from "./batch.ts";
import { DEFAULT_CONFIG, type SchedulerConfig } from "./config.ts";
import { chainOwnerTags } from "./chain-tags.ts";
import { continuedChange } from "./continued.ts";
import { admission, depsAmendRefusal, depsReleased, type DepsAmendRefusal } from "./deps.ts";
import { resolveMessageTarget, type MessageRoute } from "./message-route.ts";
import { branchChange, ended as settledEnd, GONE_CONTINUED, prBound, prChange } from "./done.ts";
import { endClock, expiry } from "./expiry.ts";
import { LimitsRecord, type LimitsResult } from "./limits.ts";
import { PauseRecord, withHold, withoutHold, type PauseResult } from "./pause.ts";
import {
  StoreRevoked,
  UNREACHABLE,
  WRITE_ATTEMPTS,
  type Fleet,
  type PrHeadReading,
  type QueueStore,
  type StoreEntry,
  type StoreWrite,
  type StoreWriteFailure,
  type TaskCreateResult,
  type TaskSessionsReply,
  type UnreadableTask,
} from "./ports.ts";
import { codeUnitOrder } from "./order.ts";
import { carriedRepos, splitPrs } from "./carried.ts";
import { prunable, unprunable } from "./prune.ts";
import { stackOf, stackRecord } from "./stack.ts";
import { drainDue, stampDrain, stampDrainRefusal } from "./drain-trigger.ts";
import { quotaDue, spillAlerted, stampQuota } from "./quota-trigger.ts";
import {
  accountOf,
  accountOfPlacement,
  accountResetAt,
  exhaustion,
  route,
  type Decision,
  type Exhaustion,
} from "./route.ts";
import {
  answerable,
  asSeen,
  deviceOf,
  holds,
  sessionChange,
  settle,
  verdict,
  waitsForExit,
  type SessionSource,
} from "./settle.ts";
export { sourceOf } from "./settle.ts";
import { advance, FINISHED, forgetPrompt, PLACED, type Reservation, type Task, type TaskSpec } from "./task.ts";
import { traitsHolding, type TraitHold } from "./traits.ts";
import { isSeriesRun, repeatRunIdOf, repeatRunSpec, repeatStamp, seriesOf } from "./repeat.ts";

export type { SessionSource } from "./settle.ts";
export type { PauseResult } from "./pause.ts";

/**
 * The `client` a scheduler spawn audits as: `origin=relay client=scheduler`
 * (Settled defaults 3) on another machine, `origin=leader` on the leader's own.
 */
export const SCHEDULER_CLIENT = "scheduler";

/**
 * Legacy finished records rewritten lean (`lean`) per pass. Sequential
 * round-trips inside `#pass` delay the next admission and dispatch and nudge
 * every app per write, so the backlog (up to `pruneAt` - 1 records, once) is
 * worked off a few at a time.
 */
const LEAN_PER_PASS = 8;
/** How long a stamp write the store refused outright waits before `#stampIdle` tries it again. */
const STAMP_RETRY_MS = 5 * 60_000;

export interface SchedulerOptions {
  readonly store: QueueStore;
  readonly fleet: Fleet;
  readonly config?: SchedulerConfig;
  readonly now: () => number;
  /**
   * A dispatch runs outside any tick (`#launch`), so its fault has no caller to
   * reject. Without this, the first one surfaces from the next `drain()`.
   */
  readonly onError?: (err: unknown) => void;
  /**
   * A dispatch past the quota line on an account that may spill into credits, or
   * already spends them (once its spawn is confirmed), or an escalated wait for
   * input (once its write lands) — `SchedulerAlert`. A throw goes to `onError`.
   */
  readonly onAlert?: (alert: SchedulerAlert) => void;
  /**
   * A task's idle release (`idle`) began or ended with no write of its own, so
   * no store nudge says it: the host tells apps to re-read that task.
   */
  readonly onIdleChange?: (taskId: string) => void;
  /**
   * A required trait first holds a task unplaced (`traitsHolding`), once per task and trait in this
   * scheduler's memory: a new term tells again, and a trait that changes why it holds does not. `why` is
   * `absent` (no machine carries the trait) or `unhealthy` (the ones that do have a failing probe). The
   * host logs it ("What to measure"); a throw goes to `onError`.
   */
  readonly onTraitHeld?: (taskId: string, trait: string, why: TraitHold["why"]) => void;
  /**
   * Creates a task record at `expect: 0` through the leader's app-role leg: what `pass` makes its
   * successor with, since the daemon leg may not create under `task:`. Absent, `pass` answers
   * `successor_unsupported`.
   */
  readonly create?: (task: Task) => Promise<TaskCreateResult>;
  /**
   * Reads the head of a task's PR with the host's own `gh` (`PrHeadReading`), for `pass`. Absent, a
   * task with a PR answers `pr_unreadable`.
   */
  readonly prHead?: (prUrl: string) => Promise<PrHeadReading>;
  /**
   * One line per audited or measured event (`audit pass`, `pass joined`, `successor settled`,
   * `successor placed`, `pass create unconfirmed`): never a branch name, a PR head or a record.
   */
  readonly log?: (line: string) => void;
  /**
   * One repeat act, for the host's audit (origin `repeat`): a run minted, a series ended (`RepeatEnd`), a mint the
   * store refused (`create_failed`, tried again next pass, told once per run) or a first run refused at admission (`limit`). Ids and an
   * enum only: never the slot, the zone or the prompt. A throw goes to `onError`.
   */
  readonly onRepeat?: (event: RepeatEvent) => void;
}

/** What `SchedulerOptions.onRepeat` is told. `task` is the run minted, ended or refused; `series` its series' id. */
export type RepeatEvent =
  | { readonly op: "minted"; readonly task: string; readonly series: string }
  | { readonly op: "ended"; readonly task: string; readonly series: string; readonly reason: RepeatEnd }
  | {
      readonly op: "refused";
      readonly task: string;
      readonly series: string;
      readonly reason: "create_failed" | "limit";
    };

/**
 * `cancel` and `markDone`: the task as written, or why not (`#byHand`).
 * `dispatching`: it is `reserved`, its spawn in flight. `despawn_failed`: its
 * machine refused to close the session. `conflict`: it moved under the write.
 * `unrecorded`: the session was ended, then the term was lost before the write.
 */
export type ByHandResult =
  | { readonly ok: true; readonly task: Task }
  | {
      readonly ok: false;
      readonly code: "not_found" | "dispatching" | "finished" | "despawn_failed" | "conflict" | "unrecorded";
    };

export type CancelResult = ByHandResult;
export type MarkDoneResult = ByHandResult;

/**
 * `runNow`: the task as reserved, or why not. `not_waiting`: it is not `ready`
 * (waiting on admission or deps, or already placed). `unplaceable`: something
 * besides the session limit holds it. `conflict`: it moved under the write.
 */
export type RunNowResult =
  | { readonly ok: true; readonly task: Task }
  | {
      readonly ok: false;
      readonly code: "not_found" | "dispatching" | "finished" | "not_waiting" | "unplaceable" | "conflict";
    };

/**
 * `amend`: the task as amended (or as it stands, when the amendment changed nothing), or why not.
 * `placed`: it left the waiting states; `dispatching`: it is `reserved`, or its spawn is still out.
 * `prompt_changed`: its prompt is not the one `basis` names. `prompt_too_long` and `append_only`:
 * `amendSpec`'s, or the store refused the record as too large; `agent_unsupported`: `amendSpec`'s, an effort the
 * task's agent refuses. `deps_changed`: its deps are not the list `deps.basis` names; the rest (`DepsAmendRefusal`): an
 * edge the leader will not write. `conflict`: it kept moving under the write.
 */
export type AmendResult =
  | { readonly ok: true; readonly task: Task }
  | {
      readonly ok: false;
      readonly code:
        | "not_found"
        | "finished"
        | "dispatching"
        | "placed"
        | "prompt_changed"
        | "deps_changed"
        | DepsAmendRefusal
        | AmendRefusal
        | "repeat_limit"
        | "conflict";
    };

type AmendFailure = Extract<AmendResult, { readonly ok: false }>;

const PROMPT_CHANGED: AmendFailure = { ok: false, code: "prompt_changed" };
const DEPS_CHANGED: AmendFailure = { ok: false, code: "deps_changed" };

/** What `amend` takes: a task no reservation has been made for yet. */
const AMENDABLE: ReadonlySet<Task["state"]> = new Set<Task["state"]>(["queued", "blocked", "ready"]);

/**
 * `pass`: the old task and its successor, or why not. `ok` also answers a task that already carries
 * `successor` (a repeat pass, or a retry after a timeout), with that successor. `unrecorded`: the
 * term ended before the commit was written. `pass_failed` may follow a create that landed unseen: the
 * create is re-sent once and then read back, and a successor it left behind waits `blocked`; the task's next
 * pass (the quota retry included) creates under that same id, so it is found landed and named, never a second. A
 * new term forgets the id: the orphan then ends with the task (`done` (`merged`) if it merges, `pass_abandoned`
 * otherwise). The codes are `SCHEDULER_ERROR_CODES`' (`not_found` is `task_not_found` on the wire).
 */
export type PassResult =
  | ({ readonly ok: true } & PassResponse)
  | {
      readonly ok: false;
      readonly code:
        | "not_found"
        | "finished"
        | "dispatching"
        | "not_running"
        | "needs_input"
        | "here"
        | "offline"
        | "successor_unsupported"
        | "account_unknown"
        | "pr_unreadable"
        | "pr_not_open"
        | "branch_mismatch"
        | "dirty_worktree"
        | "detached_head"
        | "default_branch"
        | "push_rejected"
        | "push_failed"
        | "not_launched"
        | "pass_failed"
        | "branch_missing"
        | "branch_ambiguous"
        | "too_many_branches"
        | "repo_unknown"
        | "conflict"
        | "unrecorded";
    };

type PassFailure = Extract<PassResult, { readonly ok: false }>;

/**
 * What a drain pass's refusal writes into the stamp: null for a settled race (`finished`, `not_found`),
 * for `unrecorded` (the term ended mid-commit: nothing can be written, the next term retries) and for a
 * `conflict` before this attempt's create (the task moved during the push: looked at again after
 * `drainRetryMs`); `held` for a `conflict` after it (a retry would leave a second successor); else the
 * refusal itself. `created` is whether this attempt reached the successor's create. A `switch` with no
 * default, so a new `PassResult` code fails the build here.
 */
function drainOutcome(code: PassFailure["code"], created: boolean): DrainRefusal | "held" | null {
  switch (code) {
    case "finished":
    case "not_found":
      return null;
    case "conflict":
      return created ? "held" : null;
    case "unrecorded":
      return null;
    case "dispatching":
    case "not_running":
    case "needs_input":
    case "here":
    case "offline":
    case "successor_unsupported":
    case "account_unknown":
    case "pr_unreadable":
    case "pr_not_open":
    case "branch_mismatch":
    case "dirty_worktree":
    case "detached_head":
    case "default_branch":
    case "push_rejected":
    case "push_failed":
    case "not_launched":
    case "pass_failed":
      return code;
    // A drain stamp holds only codes an older leader's parser knows: a carried branch's refusal reads as the branch's.
    case "branch_missing":
    case "branch_ambiguous":
    case "too_many_branches":
    case "repo_unknown":
      return "branch_mismatch";
  }
}

/**
 * What a session's own pass (`session-pass`) brings: the machine that sent it (the leader acts only for the
 * task's own), the branch its daemon pushed and the commit it holds (so the push is not asked again), and
 * what the session wrote for its successor, which is prompt text: never logged.
 */
/** A pass's pushes: the task's own branch (both fields, or neither beside `carried`) and its carried branches. */
export interface PassPushed {
  readonly remoteBranch?: string;
  readonly tip?: string;
  readonly carried?: readonly CarriedPush[];
}

export interface SessionPassInput {
  readonly from: string;
  /**
   * What the daemon pushed: the task's own branch (`remoteBranch` and `tip`, together or neither: absent when it held
   * nothing of its own beside a carried branch) and the carried branches.
   */
  readonly pushed: PassPushed;
  readonly record?: string;
  /** The daemon sent it while its machine was closed: `trigger: "drain"` when the machine's status carries `cl`. */
  readonly drain?: true;
  /** `SessionPass.at`, the daemon's clock: echoed in `sessionPassRefusals` so the session's own tool can tell its pass's verdict from an earlier one's. */
  readonly sentAt?: number;
}

/**
 * A session's own pass the leader refused (`sessionPassRefusals`): the refusal, the daemon's `sentAt` it answers, and
 * when the leader decided it (its own clock, for expiry only). Memory only, so a new term forgets it.
 */
export interface SessionPassRefusal {
  readonly taskId: string;
  readonly code: Extract<PassResult, { readonly ok: false }>["code"];
  readonly sentAt?: number;
  readonly at: number;
}

/** How long a session pass's refusal stays readable: the session's tool reads it within seconds of its push. */
export const SESSION_PASS_REFUSAL_TTL_MS = 10 * 60_000;
/** At most this many refusals are kept, the oldest dropped first: a refusal is rare, and each is read once. */
const SESSION_PASS_REFUSALS_MAX = 64;

/** What a settle by hand knew before its write: the task as it was, whether its session was live, and whether one was despawned. */
interface ByHand {
  readonly task: Task;
  readonly live: boolean;
  readonly despawned: boolean;
}

/**
 * `discard`: `not_found` when no record by that id is held unreadable,
 * `conflict` when it is held at another version — the caller re-reads first.
 */
export type DiscardResult = { readonly ok: true } | { readonly ok: false; readonly code: "not_found" | "conflict" };

type CancelFailure = { readonly ok: false; readonly code: "despawn_failed" };

interface Held {
  readonly version: number;
  readonly task: Task;
}

/**
 * The loop's state and its transitions, driven by the host: `tick()` on every
 * registry or status push and on a timer (the leader's fires every 30s). It
 * owns no timer, socket or clock, so a host that stops calling it leaves
 * nothing running but the spawns already sent.
 *
 * Writes go through the store per transition, never per tick: an unplaceable
 * task's latest decision is kept here (`lastDecision`) and written only with the
 * reservation it eventually leads to.
 */
export class Scheduler {
  readonly #store: QueueStore;
  readonly #fleet: Fleet;
  readonly #config: SchedulerConfig;
  readonly #now: () => number;
  readonly #onError: (err: unknown) => void;
  readonly #onAlert: (alert: SchedulerAlert) => void;
  readonly #onIdleChange: (taskId: string) => void;
  readonly #onTraitHeld: (taskId: string, trait: string, why: TraitHold["why"]) => void;
  readonly #create: SchedulerOptions["create"];
  readonly #prHead: SchedulerOptions["prHead"];
  readonly #log: (line: string) => void;
  readonly #onRepeat: (event: RepeatEvent) => void;
  /** Runs whose next run's create is out (`#mintRepeats`), so a pass that overlaps it does not create twice. */
  readonly #minting = new Set<string>();
  /** Run ids whose refused create was audited: a store refusing every pass writes one line, not one a pass. */
  readonly #mintRefused = new Set<string>();
  readonly #held = new Map<string, Held>();
  readonly #pause: PauseRecord;
  readonly #limits: LimitsRecord;
  readonly #spills: SpillAlerts;
  /** Records the store holds that no reader can use: reported, never acted on, never deleted unasked. */
  readonly #unreadable = new Map<string, UnreadableTask>();
  readonly #decisions = new Map<string, Decision>();
  /** The traits `onTraitHeld` has told per task, forgotten with the task's decision. */
  readonly #traitHeld = new Map<string, Set<string>>();
  /**
   * deviceId → when a pass first saw it not connected (or gone from the
   * registry), for machines holding placed or `awaiting-merge` tasks: what
   * `lost` and slot release (`#released`) both age from. Memory only: a new
   * leader starts the count again, which can only delay either, never hasten
   * it — and it is this clock, not `Machine.lastSeen`, because a
   * timeout's offline mark can make a machine read disconnected beside a
   * `lastSeen` hours old.
   */
  readonly #absentSince = new Map<string, number>();
  /**
   * Task id → when its session went idle at its prompt, and on which machine:
   * what `#released` frees an idle task's slot by. Set only by an `idle` from
   * the machine the task runs on, cleared by any other state it reports, and
   * pruned once the task is not `running` there. Once a release begins it is
   * stamped on the record (`Task.idleRelease`, `#stampIdle`), which `load`
   * seeds this from, so a release outlives the term; a clock still inside its
   * grace is memory only, and a new leader counts that task until its next `idle`.
   */
  readonly #idleSince = new Map<string, IdleRelease & { readonly note?: IdleNote }>();
  /** Task id → the stamp write the store last refused outright, and when: `#stampIdle` holds off repeating it. */
  readonly #stampRefused = new Map<string, { readonly key: string; readonly at: number }>();
  /** The idle releases last told to the host (`onIdleChange`): what `#syncIdle` diffs against. */
  #idleTold: ReadonlySet<string> = new Set();
  /**
   * deviceId → when its `sessions` first failed, until one answers: how long
   * a connected machine has said nothing usable, for a reservation past its
   * TTL (`goneSince`). Memory only, as `#absentSince` is.
   */
  readonly #unansweredSince = new Map<string, number>();
  /**
   * taskId → when an answered check of its machine first listed no session carrying it, until one does or the task
   * leaves the placed states: what bounds `unknownEnd` (`Observed.unlistedSince`). Memory only, as `#unansweredSince` is.
   */
  readonly #unlistedSince = new Map<string, number>();
  /**
   * Machines seen absent that are connected again, until the next `#due` reads
   * their tasks' `sessions`: what they sent while away (`branch-state`) went
   * to no one, and `progress` holds it.
   */
  #returned = new Set<string>();
  /**
   * Tasks whose session's PR-less `ended` came from a machine that reports exit
   * statuses (`onSession`): each pass checks their machine until its answer
   * settles them, since a check landing before the pane died still lists the
   * session. Memory only — a takeover checks every placed task anyway.
   */
  /** Task id → when its PR-less `ended` was deferred to its machine's next answer. */
  readonly #ending = new Map<string, number>();
  /**
   * Task id → its cancels still out (`cancel`): the session end a cancel's own
   * despawn causes is left to the cancel's write (`#yieldToCancel`). It catches
   * an end reaching the scheduler while the despawn is out, not one that ended
   * on its own and is still queued or in flight there (a `cancelled` write may
   * win over it). Memory only: a new leader mid-cancel may still settle it as
   * its session ended.
   */
  readonly #cancelling = new Map<string, number>();
  /**
   * Task id → its `cancel` and `markDone` calls still out, counted or not (`#cancelling` is the subset that
   * holds the despawn's own `ended`). A pass refuses `conflict` while one is out, before it pushes, before
   * it creates and inside the commit write, so a stop that began first wins over a pass that starts or
   * commits under its despawn, as one that begins after the commit does (`#counting`).
   */
  readonly #stopping = new Map<string, number>();
  /** Task id → its pass, still out (`pass`): a second pass of the task waits for it and answers its result. */
  readonly #passInFlight = new Map<string, Promise<PassResult>>();
  /**
   * Task id → what its pass in flight is: its trigger, whether it is a session's own, whether a session's pass
   * joined it, and whether it reached the successor's create by the time it ended.
   */
  readonly #passInfo = new Map<
    string,
    { readonly trigger: SuccessorTrigger; readonly session: boolean; created: boolean; joinedBySession: boolean }
  >();
  /**
   * Task id → the id of a successor whose create nothing confirmed or refused (unanswered twice and not seen on
   * read-back, or thrown): it may have landed. The next pass of the task creates under that id, which the relay
   * reads as landed if it did, so a retry never leaves a second successor beside an orphan. Memory only: a new term's
   * pass makes a fresh id, and the orphan ends with its task (`pass_abandoned`, or `done` if it merges).
   */
  readonly #unsureSuccessors = new Map<string, string>();
  /** Task ids whose latest `#runPass` reached the successor's create: read by `#drainPass` per attempt, not per task. */
  readonly #reachedCreate = new Set<string>();
  /** Task id → its automatic quota pass (`#autoPass`), detached from the tick that began it: `drain` waits for it. */
  readonly #autoPasses = new Map<string, Promise<void>>();
  /** One drain pass at a time per closed machine (by deviceId), detached from the tick: it waits on a push. */
  readonly #drainPasses = new Map<string, { readonly taskId: string; readonly run: Promise<void> }>();
  /** What each detached automatic pass's successor is about to take (`#slotKeys`), until the pass is over. */
  readonly #autoTargets = new Map<string, readonly string[]>();
  /** Tasks whose session's own refused pass was alerted this term (`pass-refused`): once each, in memory, since a refusal is rare. */
  readonly #passRefusedAlerted = new Set<string>();
  /**
   * Task id → its session's latest own pass, refused (`sessionPassRefusals`). The pass is fire-and-forget, so this is
   * the only way its session learns why no successor came: `queue` carries it to the tool that sent the pass.
   */
  readonly #sessionPassRefusals = new Map<string, SessionPassRefusal>();
  /**
   * Task id → when the leader closes its session itself, for a task carrying `successor` whose close has
   * not landed. Entered before the commit write (so no pass sees a task carrying `successor` that no
   * entry covers), kept while the task still carries it, and retried every pass once past `deadline`.
   * Memory only: reconcile (`#closePasses`) re-enters every such task after a takeover.
   */
  readonly #passing = new Map<string, { deadline: number }>();
  /** Tasks whose dependency chain was reported unreadable, so it is logged once per stall. */
  readonly #stalled = new Set<string>();
  /**
   * `#ending` notes made by a hold (`#yieldToCancel`), not by a session's own
   * deferred `ended`: only the latter means "ended first" to a cancel. Cleared
   * with the note (`#clearEnding`), so a retry after `despawn_failed` holds again.
   */
  readonly #heldNotes = new Set<string>();
  /**
   * Finished records whose leaning write (`#leanFinished`) did not land this
   * term: a refusal repeats, so retrying would take a slot of every pass and
   * log every time. Cleared on takeover.
   */
  readonly #leanFailed = new Set<string>();
  /** Task id → the tail of its writes (`#serial`). */
  readonly #chains = new Map<string, Promise<void>>();
  /**
   * The ids each deps amend still out names, from before its check until its write settles: a prune keeps them, since
   * the held copy names them only once the write lands.
   */
  readonly #amendNames: (readonly string[])[] = [];
  /** The tail of the deps amends, run one at a time (`amend`). */
  #depsTurn: Promise<void> = Promise.resolve();
  /** Task id → its spawn, still out. No pass awaits one; `drain` does. */
  readonly #dispatches = new Map<string, Promise<void>>();
  /** deviceId → its `sessions` check, still out (`#checkOut`): one per machine. No pass awaits one; `drain` does. */
  readonly #checks = new Map<string, Promise<void>>();
  /**
   * deviceId → whether it was connected when its `sessions` went unanswered:
   * not asked again until the next sweep, unless that changes. A hung peer
   * would otherwise cost a timed-out call every pass, and passes run on every
   * registry push. Memory only.
   */
  readonly #quiet = new Map<string, boolean>();
  /**
   * deviceId → when the last `sessions` that answered ok was asked (not
   * answered: a pane that died while the call was out may still be listed).
   * `#settleEndings` reads it: a deadline settles a session only once a read
   * begun after it still listed it. Memory only.
   */
  readonly #listedAt = new Map<string, number>();
  #sweptAt: number;
  #fault: { readonly err: unknown } | null = null;
  #ticking: Promise<void> | null = null;
  #again = false;

  constructor(options: SchedulerOptions) {
    this.#store = options.store;
    this.#fleet = options.fleet;
    this.#config = options.config ?? DEFAULT_CONFIG;
    this.#now = options.now;
    this.#onError =
      options.onError ??
      ((err) => {
        this.#fault ??= { err };
      });
    this.#onAlert = options.onAlert ?? (() => {});
    this.#onIdleChange = options.onIdleChange ?? (() => {});
    this.#onTraitHeld = options.onTraitHeld ?? (() => {});
    this.#create = options.create;
    this.#prHead = options.prHead;
    this.#log = options.log ?? (() => {});
    this.#onRepeat = options.onRepeat ?? (() => {});
    this.#pause = new PauseRecord(this.#store, this.#now, this.#onError);
    this.#limits = new LimitsRecord(this.#store, this.#onError);
    this.#spills = new SpillAlerts(this.#config.resetGraceMs);
    this.#sweptAt = this.#now();
  }

  /** The store's view replaces this one, unreconciled — a new leader calls `takeover` instead. */
  async load(): Promise<void> {
    const stored = await this.#store.list();
    this.#held.clear();
    this.#unreadable.clear();
    this.#decisions.clear();
    this.#traitHeld.clear();
    for (const entry of stored) this.#keep(entry);
    // Windows an earlier term alerted, so this one does not alert an ongoing spill once more.
    for (const { task } of this.#held.values())
      if (task.spillAlert !== undefined) this.#spills.seed(task.spillAlert, this.#now());
    // Releases an earlier term stamped, so this one does not count them until their next `idle`.
    for (const { task } of this.#held.values()) {
      const stamp = task.idleRelease;
      if (stamp !== undefined && idleHere(task, stamp.deviceId) && !this.#idleSince.has(task.id))
        // The stamp proves the grace passed, but its `since` is another leader's wall clock: capped, so skew never withholds the release.
        this.#idleSince.set(task.id, {
          since: Math.min(stamp.since, this.#now() - this.#config.idleReleaseAfterMs),
          deviceId: stamp.deviceId,
        });
    }
    await this.#pause.load();
    await this.#limits.load();
  }

  /** The limits a person set (none while `unreadable`, when routing places nothing). */
  limits(): { readonly limits: SchedulerLimits; readonly unreadable: boolean } {
    return { limits: this.#limits.limits, unreadable: this.#limits.unreadable };
  }

  /**
   * Sets every limit as the request states it (`fleet` null: none). Running sessions are never
   * touched: under a limit below what runs, nothing new is placed until the count falls under it.
   */
  async setLimits(request: SetLimitsRequest): Promise<LimitsResult> {
    return this.#limits.write(request.fleet === null ? {} : { fleet: request.fleet });
  }

  /** The holds in force now: a reset hold past its `resumeAt` has lifted, written or not. */
  holds(): readonly PauseHold[] {
    return this.#pause.active();
  }

  /**
   * Holds dispatch on the whole queue (no `account`) or on one account's
   * candidates; running sessions are never touched. `until: "reset"` lifts at
   * the account's next reset (`accountResetAt`), resolved now and stored, so a
   * later leader lifts it at the same time.
   */
  async pause(request: PauseRequest): Promise<PauseResult> {
    const now = this.#now();
    const { account } = request;
    let hold: PauseHold;
    if (request.until === "resume") {
      hold = { ...(account === undefined ? {} : { account }), until: "resume", at: now };
    } else {
      const resumeAt =
        account === undefined
          ? null
          : accountResetAt(
              account,
              this.#fleet.machines(),
              this.tasks(),
              now,
              this.#config,
              this.#fleetQuota(),
              this.#released(now),
            );
      if (account === undefined || resumeAt === null) return { ok: false, code: "reset_unknown" };
      hold = { account, until: "reset", at: now, resumeAt };
    }
    return this.#pause.write((current) => withHold(current, hold, now));
  }

  /** Lifts the hold on `account`, or the whole-queue hold when absent; lifting none writes nothing. */
  async resume(request: ResumeRequest): Promise<PauseResult> {
    return this.#pause.write((current) => withoutHold(current, request.account, this.#now()));
  }

  /**
   * One record re-read, as `load` reads them all — what a host calls when the
   * store says a key changed under it (`store-changed`). Serialized with the
   * task's own writes, so it never lands between a write and its refresh.
   */
  async refresh(id: string): Promise<void> {
    await this.#serial(id, async () => {
      const entry = await this.#store.get(id);
      this.#held.delete(id);
      this.#unreadable.delete(id);
      if (entry === null) {
        this.#forgetDecision(id);
        return;
      }
      this.#keep(entry);
    });
  }

  /** What the store holds that this scheduler cannot read, and why — for the host to report. */
  unreadable(): readonly UnreadableTask[] {
    return [...this.#unreadable.values()];
  }

  /**
   * Deletes a record held as unreadable (`unreadable`), at the version it was
   * read at: junk a token holder planted, or a record sealed under an old PSK.
   * Nothing else ever deletes one, and each holds a slot of the store's cap.
   * A readable task is never `discard`ed, nor one that changed since the caller
   * saw it. A lost reply or a conflict is read back, as prune reads it: gone
   * is done, otherwise the record is held as it now reads. A refusal throws,
   * as the pause's does: no race to retry.
   */
  async discard(taskId: string, version: number): Promise<DiscardResult> {
    return this.#serial(taskId, async (): Promise<DiscardResult> => {
      const held = this.#unreadable.get(taskId);
      if (held === undefined) return { ok: false, code: "not_found" };
      if (held.version !== version) return { ok: false, code: "conflict" };
      const write = await this.#store.delete(taskId, version);
      if (write.ok) {
        this.#unreadable.delete(taskId);
        return { ok: true };
      }
      if (write.code !== "version_conflict" && write.code !== "indeterminate") {
        throw new Error(`store refused delete of task ${taskId}: ${write.code}`);
      }
      const fresh = await this.#store.get(taskId);
      this.#unreadable.delete(taskId);
      if (fresh === null) return { ok: true };
      this.#keep(fresh);
      return { ok: false, code: "conflict" };
    });
  }

  /**
   * Takeover (docs/scheduler.md): load the store, then check every task the
   * previous leader left reserved or placed against its machine's own
   * `sessions` — one call per machine — before the host's first `tick`
   * dispatches anything. Each is settled as a pass settles it (`settle`), except
   * that a reservation is checked at any age: a session or `ended` entry
   * carrying its id resolves it inside its TTL, and past the TTL an unanswered
   * check on a machine no longer connected makes it `lost`. A placed task whose
   * session is gone ended while no leader was listening: `awaiting-merge` if its
   * machine's `progress` (or its record) shows a PR, `done` if the branch merged
   * meanwhile or there was none. An `awaiting-merge` task is read back the same
   * way, for a merge the gap hid — what a pass checks, by the same rule
   * (`answerable`). An unanswered machine leaves everything else
   * as it was. Expiry, pruning and leaning finished records (`#leanFinished`)
   * run in the first pass after it, which the host ticks right away, so the
   * term answers after one list and one round of `sessions`.
   */
  async takeover(): Promise<void> {
    await this.load();
    this.#sweptAt = this.#now();
    this.#leanFailed.clear();
    this.#unansweredSince.clear();
    this.#unlistedSince.clear();
    this.#quiet.clear();
    this.#listedAt.clear();
    await this.#check(this.tasks().filter(answerable));
  }

  /**
   * The store caps `task:` (`MAX_TASKS`), so past `keep` the oldest finished
   * tasks are deleted (`prunable`) — never one with anything left to happen,
   * nor one an unfinished task names. Runs at the end of a pass once the store
   * holds `pruneAt` records — an app's create meeting `store_full` is never
   * seen here. The deletes go out together: each is its own CAS on its own
   * task's chain, so crossing `pruneAt` costs one round trip, not one per record.
   */
  /** What pruning must keep: `unprunable` over the held copies, and every id a deps amend still out names. */
  #unprunable(): ReadonlySet<string> {
    return new Set([...unprunable(this.tasks()), ...this.#amendNames.flat()]);
  }

  async prune(keep = this.#config.keepFinished): Promise<void> {
    await Promise.all(
      prunable(this.tasks(), keep).map((task) =>
        this.#serial(task.id, async () => {
          const held = this.#held.get(task.id);
          if (held === undefined || !FINISHED.includes(held.task.state) || this.#unprunable().has(task.id)) return;
          const write = await this.#store.delete(task.id, held.version);
          if (write.ok) {
            this.#held.delete(task.id);
            this.#forgetDecision(task.id);
            return;
          }
          if (write.code !== "version_conflict" && write.code !== "indeterminate") {
            this.#refused(task.id, "delete", write);
            return;
          }
          // A lost reply may be our delete landing, a conflict another write: the store says which,
          // and a record held after it is gone would take a slot of every later prune.
          const fresh = await this.#store.get(task.id);
          this.#held.delete(task.id);
          if (fresh === null) {
            this.#forgetDecision(task.id);
            return;
          }
          this.#keep(fresh);
        }),
      ),
    );
  }

  tasks(): readonly Task[] {
    return [...this.#held.values()].map((h) => h.task);
  }

  task(id: string): Task | undefined {
    return this.#held.get(id)?.task;
  }

  /** Where a session message to `to` goes, from the leader's own list: the table is `resolveMessageTarget`'s. */
  resolveMessage(to: string): MessageRoute {
    return resolveMessageTarget(to, this.tasks());
  }

  /**
   * Whether `deviceId` may speak as `taskId`: the task is assigned or reserved there (a session can send before its
   * spawn reply is written). `absent` is a task this list does not hold (pruned while its session may live), which is
   * not `elsewhere`: that one is a machine speaking for another's task.
   */
  sentFrom(taskId: string, deviceId: string): "here" | "elsewhere" | "absent" {
    const task = this.task(taskId);
    if (task === undefined) return "absent";
    return task.assignment?.deviceId === deviceId || task.reservation?.deviceId === deviceId ? "here" : "elsewhere";
  }

  /** The newest routing outcome for a task, placed or not. */
  lastDecision(id: string): Decision | undefined {
    return this.#decisions.get(id) ?? this.#held.get(id)?.task.decision;
  }

  /**
   * A dry run over the current fleet: what `tick` would decide for this spec now.
   * `attachments`: route-preview's flag, as though the spec carried a manifest.
   */
  preview(spec: TaskSpec, attachments = false): Decision {
    const now = this.#now();
    const task: Task = { id: "", spec, state: "ready", createdAt: now };
    return this.#route(task, now, false, attachments);
  }

  /** `task` routed over the current fleet and queue, as a pass would. */
  #route(task: Task, now: number, runNow = false, attachments = false, release: readonly string[] = []): Decision {
    return capped(
      route({
        task,
        machines: this.#fleet.machines(),
        tasks: this.tasks(),
        now,
        config: this.#config,
        holds: this.#pause.holds,
        pauseUnread: this.#pause.unread,
        limits: this.#limits.enforced(),
        fleetQuota: this.#fleetQuota(),
        // Per route, not per pass: each reservation's await can land a `busy` or a reconnect that counts a task again.
        released: release.length === 0 ? this.#released(now) : new Set([...this.#released(now), ...release]),
        runNow,
        attachments,
      }),
    );
  }

  /**
   * Where routing would place `task`'s successor now, or null: the spec `successorSpec` builds (`succeeds`
   * naming the old account), carrying the prompt `successorPrompt` will give it since routing reads a
   * task's skills from the prompt, routed through the same filters and judgement a queued task meets, with
   * the predecessor's slot released, since it settles `superseded` once the pass commits. Asked of routing
   * itself so no rule is restated: a successor held by `quota_over_line` (it never spills), auth, a model
   * its tier lacks, a skill, traits or the repo would strand `ready`, and the task is alerted instead of passed.
   * Read-only: nothing is decided, reserved or logged.
   */
  #successorTarget(task: Task, accountId: string, now: number): Target | null {
    const { assignment } = task;
    if (assignment === undefined) return null;
    // Placeholder branch and tip: the preamble holds no skill token, and the old prompt follows it whole.
    const tip = "0".repeat(40);
    // The repos it would carry a branch of, so routing holds the successor to machines with a clone of each.
    const carried = carriedRepos(task).map((repo) => ({ repo, remoteBranch: "placeholder", tip }));
    const { prompt } = successorPrompt({ task, remoteBranch: "placeholder", tip });
    const successor: Task = {
      id: `${task.id}.successor`,
      spec: successorSpec({ ...task, assignment }, accountId, "quota", prompt, undefined, carried),
      state: "ready",
      createdAt: now,
    };
    return this.#route(successor, now, false, false, [task.id]).chosen;
  }

  /**
   * What a successor placed at `target` takes that no other could also have: its machine and its account
   * (a tier's cap). At most one automatic pass is out per key, so several tasks filling at once, or while
   * a pass is still pushing, never all count the one free slot: the rest are judged on a later tick, when
   * routing itself counts the first successor. Restates no cap.
   */
  #slotKeys(target: Target, agent: AgentLoginKind | undefined): readonly string[] {
    const account = accountOfPlacement(this.#fleet.machines(), target, agent);
    return [`device:${target.deviceId}`, ...(account === null ? [] : [`account:${account}`])];
  }

  /**
   * Tasks that hold no slot (`RouteInput.released`): placed on a machine
   * absent past `slotReleaseAfterMs` by `#absentSince` and still away — one
   * back since the last `#markAbsent` already counts again, so a `preview`
   * between the two says what the next pass will — or `running` where their
   * session has been idle past `idleReleaseAfterMs`.
   */
  #released(now: number): ReadonlySet<string> {
    const connected = this.#connectedIds();
    const asleep = (deviceId: string): boolean => {
      const since = this.#absentSince.get(deviceId);
      return since !== undefined && !connected.has(deviceId) && now - since >= this.#config.slotReleaseAfterMs;
    };
    const idle = new Set(this.#idleReleases(now).map((r) => r.taskId));
    return new Set(
      this.tasks()
        .filter((t) => {
          const at = t.assignment ?? t.reservation;
          return (at !== undefined && asleep(at.deviceId)) || idle.has(t.id);
        })
        .map((t) => t.id),
    );
  }

  /** Tasks holding no slot for sitting idle at their prompt past `idleReleaseAfterMs`, and since when: `queue` shows them. */
  idle(): readonly IdleTaskRef[] {
    return this.#idleReleases(this.#now());
  }

  #idleReleases(now: number): IdleTaskRef[] {
    return this.tasks().flatMap((task) => {
      const clock = this.#idleSince.get(task.id);
      if (clock === undefined || !idleHere(task, clock.deviceId)) return [];
      if (now - clock.since < this.#config.idleReleaseAfterMs) return [];
      return [{ taskId: task.id, since: clock.since, ...clock.note }];
    });
  }

  /** Tells the host of each task whose idle release began or ended since it was last told. */
  #syncIdle(): void {
    const now = new Set(this.#idleReleases(this.#now()).map((r) => r.taskId));
    const told = this.#idleTold;
    this.#idleTold = now;
    for (const id of new Set([...now, ...told])) if (now.has(id) !== told.has(id)) this.#onIdleChange(id);
  }

  /**
   * Keeps each `running` record's `Task.idleRelease` equal to the clock's release: stamps one as a
   * release begins (once, never per turn, so the next term seeds it), and drops a stamp the
   * clock no longer backs. The drop is retried on every pass, since a clearing write that failed
   * must not leave a stamp the next leader would free a working session on. Judged again inside the
   * write against the clock, so a write queued behind an event that moved it writes nothing
   * (`onSession` stops the clock before its write). A write the store refused outright is not
   * repeated for `STAMP_RETRY_MS`, so a persistent refusal costs an error line per interval, not per event.
   * `only` narrows it to one task, for an event that can have moved no other.
   */
  async #stampIdle(only?: string): Promise<void> {
    const target = (task: Task): IdleRelease | undefined => {
      const clock = this.#idleSince.get(task.id);
      const due =
        clock !== undefined &&
        idleHere(task, clock.deviceId) &&
        this.#now() - clock.since >= this.#config.idleReleaseAfterMs;
      return due ? clock : undefined;
    };
    const same = (a: IdleRelease | undefined, b: IdleRelease | undefined): boolean =>
      a?.since === b?.since && a?.deviceId === b?.deviceId;
    for (const id of this.#stampRefused.keys()) if (!this.#held.has(id)) this.#stampRefused.delete(id);
    await Promise.all(
      [...this.#held.values()].flatMap(({ task }) => {
        if (task.state !== "running" || (only !== undefined && task.id !== only)) return [];
        const want = target(task);
        if (same(task.idleRelease, want)) return [];
        const key = want === undefined ? "clear" : `${want.since}/${want.deviceId}`;
        const refused = this.#stampRefused.get(task.id);
        if (refused !== undefined && refused.key === key && this.#now() - refused.at < STAMP_RETRY_MS) return [];
        return [
          this.#update(
            task.id,
            (current) => {
              const now = target(current);
              if (current.state !== "running" || same(current.idleRelease, now)) return null;
              if (now !== undefined) return { ...current, idleRelease: { since: now.since, deviceId: now.deviceId } };
              const { idleRelease: _stamp, ...rest } = current;
              return rest;
            },
            () => this.#stampRefused.set(task.id, { key, at: this.#now() }),
          ),
        ];
      }),
    );
  }

  #fleetQuota(): readonly FleetQuotaEntry[] {
    return this.#fleet.fleetQuota?.() ?? [];
  }

  /** Coalesces: a tick asked for while one runs runs once more after it, never alongside. */
  tick(): Promise<void> {
    if (this.#ticking !== null) {
      this.#again = true;
      return this.#ticking;
    }
    this.#ticking = (async () => {
      try {
        do {
          this.#again = false;
          // oxlint-disable-next-line no-await-in-loop -- passes are sequential by design: that is the coalescing
          await this.#pass();
        } while (this.#again);
      } finally {
        this.#ticking = null;
      }
    })();
    return this.#ticking;
  }

  /**
   * Resolves once no tick runs and no spawn or check is out, rejecting with the
   * first fault no `onError` took. For tests, and a host that wants quiet.
   */
  async drain(): Promise<void> {
    for (;;) {
      const out = [
        ...this.#dispatches.values(),
        ...this.#autoPasses.values(),
        ...[...this.#drainPasses.values()].map((p) => p.run),
        ...this.#checks.values(),
        ...(this.#ticking === null ? [] : [this.#ticking]),
      ];
      if (out.length === 0) break;
      // oxlint-disable-next-line no-await-in-loop -- a settled spawn's verdict can start no other, but a tick can
      await Promise.allSettled(out);
    }
    const fault = this.#fault;
    this.#fault = null;
    if (fault !== null) throw fault.err;
  }

  /**
   * A session's state, from a `session-event`. For a reserved task it is proof
   * the spawn landed — the reply may be lost — so it resolves the reservation:
   * the assignment is the reservation's target plus the reporting pane. `from`
   * is checked against where the task was placed, so a machine can move only
   * the tasks it was given; without `from` (a host that cannot say) a reserved
   * task is left to its verdict or its TTL. `prUrl` is the event's: a session
   * that ends with one is `awaiting-merge`, not `done`. One that ends with no
   * PR known, from a machine advertising `exitStatus`, waits for that
   * machine's answer (`sessionChange`, `#ending`): its exit says `failed` or
   * `done`. `done` is the session's own report (#21): it settles a
   * `until: "reported"` task from the machine it was placed on, and nothing else.
   * A `needs-input` whose source says `reason: "question"` is alerted in the
   * same write, without the debounce (`questionAlert`). The event's reason and
   * tool are written onto the record (display-only) by `sessionChange`. An
   * `idle` whose note `asks` is alerted the same way, once per stay at the
   * prompt, from the idle clock (`#idleClock`): memory only, nothing written.
   */
  async onSession(taskId: string, state: SessionState, from?: SessionSource, prUrl?: string): Promise<void> {
    const awaitsExit = from !== undefined && this.#reportsExit(from.deviceId);
    let defers = false;
    let asked = false;
    // Before the write, so a release stamp queued on the task's chain finds its clock gone (`#stampIdle`).
    const before = this.#held.get(taskId)?.task;
    if (before !== undefined && stopsIdle(before, state, from)) this.#idleSince.delete(taskId);
    const written = await this.#update(taskId, (task) => {
      defers = waitsForExit(task, state, from, prUrl, awaitsExit);
      const moved = this.#yieldToCancel(task, sessionChange(task, state, from, prUrl, awaitsExit));
      if (state !== "needs-input" || from?.reason !== "question") return idleEnded(task, moved, state, from);
      const alerted = questionAlert(task, moved, from.deviceId, this.#now(), this.#config.needsInputEscalateMs);
      // Set on every run that gets here: a version conflict applies the change again to what the store holds.
      asked = alerted !== null;
      return idleEnded(task, alerted ?? moved, state, from);
    });
    // From the written record: `inputClock` stamped the stay's start as it landed.
    if (asked && written?.inputAlerted === true && written.needsInputSince !== undefined) {
      this.#alert({
        kind: "needs-input",
        taskId: written.id,
        since: written.needsInputSince,
        escalated: false,
        question: true,
        message: `needs input: task=${quote(written.id)} asking a question`,
      });
    }
    if (this.#idleClock(taskId, state, from)) {
      const since = this.#idleSince.get(taskId)?.since ?? this.#now();
      this.#alert({
        kind: "needs-input",
        taskId,
        since,
        escalated: false,
        question: true,
        message: `needs input: task=${quote(taskId)} asking a question at its prompt`,
      });
    }
    this.#syncIdle();
    await this.#stampIdle(taskId);
    if (!defers) return;
    const held = this.#held.get(taskId)?.task;
    if (held === undefined || !PLACED.includes(held.state)) return;
    if (!this.#ending.has(taskId)) this.#ending.set(taskId, this.#now());
    // Asked now, not at the next timed pass: the answer is what settles it, and frees its slot.
    this.tick().catch(this.#onError);
  }

  /**
   * An `idle` from the machine the task runs on starts its clock unless one
   * runs already, since a turn's end and a hooks-worker restart both say idle
   * again; any other state it reports stops it. Another machine's event
   * touches nothing, as `sessionChange` moves nothing for it — or any machine
   * could hold a slot by resetting the clock. A sender that does not say which
   * machine it is starts nothing, but its other states stop the clock, since
   * `sessionChange` accepts them for a confirmed task. Each idle replaces the
   * clock's note (its daemon joins the latest to every idle, so none is none),
   * and never its start: display-only, it moves no clock and frees no slot.
   * True when this idle's note `asks` and the stay's last one did not: the one
   * alert of a stay at the prompt asking the person something. Decided here,
   * synchronously against the clock, so an idle re-sent with a late note, or
   * two racing through `onSession`'s write, alert once.
   */
  #idleClock(taskId: string, state: SessionState, from: SessionSource | undefined): boolean {
    const task = this.#held.get(taskId)?.task;
    if (task === undefined) return false;
    if (stopsIdle(task, state, from)) {
      this.#idleSince.delete(taskId);
      return false;
    }
    if (state !== "idle" || from === undefined || task.assignment?.deviceId !== from.deviceId) return false;
    const clock = this.#idleSince.get(taskId);
    // Only this machine's own clock is kept: another's start must never count toward this one's release.
    const since = clock?.deviceId === from.deviceId ? clock.since : this.#now();
    this.#idleSince.set(taskId, {
      since,
      deviceId: from.deviceId,
      ...(from.note === undefined ? {} : { note: from.note }),
    });
    const askedBefore = clock?.deviceId === from.deviceId && clock.note?.asks === true;
    return from.note?.asks === true && !askedBefore;
  }

  #reportsExit(deviceId: string): boolean {
    const machine = this.#fleet.machines().find((m) => m.deviceId === deviceId);
    return machine?.capabilities?.includes(CAPABILITIES.exitStatus) === true;
  }

  /**
   * A task branch's state, from a `branch-state` sealed by `from`: its branch
   * and `pushed` recorded, a merge making it `done` (`branchChange`). Only the
   * machine the task was placed on moves it. A dependent it releases moves on
   * the next pass.
   */
  async onBranchState(state: BranchState, from: string): Promise<void> {
    await this.#update(state.taskId, (task) => branchChange(task, state, from));
  }

  /**
   * The leader's own forge reading of a task's PR (`prChange`): never a frame,
   * so it carries no `from`. Bound to `prUrl`, the URL it was read for: one of
   * the task's PRs (`taskPrs`). A dependent it releases moves on the next pass,
   * as with `onBranchState`.
   */
  async onPrStatus(taskId: string, prUrl: string, status: PrStatus): Promise<void> {
    let raised: PrAlertStamp | undefined;
    const next = await this.#update(taskId, (task) => {
      // The mutator may run again on a conflict: each run starts clean.
      raised = undefined;
      const read = prChange(task, prUrl, status) ?? task;
      // Also when the reading changed nothing: a continuation that ended without pushing alerts at the next poll.
      const alerted =
        read.prUrl === prUrl ? prBlockedAlert(read, continuationUnderway(read, this.tasks()), this.#now()) : null;
      if (alerted !== null) raised = alerted.prAlert;
      return alerted ?? (read === task ? null : read);
    });
    // Once the stamp has landed, as `#alertInput` does, so a new leader never repeats it.
    if (raised === undefined || next === null || !isDeepStrictEqual(next.prAlert, raised)) return;
    this.#alert({
      kind: "pr-blocked",
      taskId,
      reason: raised.reason,
      head: raised.head,
      message: `pr blocked: task=${quote(taskId)} reason=${raised.reason}`,
    });
  }

  /**
   * The custodian's flag on a task, from a `custodian-event` sealed by `from`: written only when `from` is
   * the machine the task is placed on, in any state (a session often outlives its task's `done`), and
   * removed only by its `unflag`. The daemon resends a flag on every accepted call, so a repeat of what
   * the record holds writes nothing and pushes nothing. A new `stuck` raises one alert once the write
   * has landed, as `onPrStatus` does, so a new term never repeats it. Neither the log line nor the alert
   * carries the note.
   */
  async onFlag(event: Extract<CustodianEvent, { kind: "flag" | "unflag" }>, from: string): Promise<void> {
    let raised: number | undefined;
    let wrote: "flag" | "unflag" | "note" | undefined;
    const next = await this.#update(event.taskId, (task) => {
      // The mutator may run again on a conflict: each run starts clean.
      raised = undefined;
      wrote = undefined;
      if (task.assignment?.deviceId !== from) return null;
      if (event.kind === "unflag") {
        if (task.flag === undefined) return null;
        wrote = "unflag";
        const { flag: _dropped, ...rest } = task;
        return rest;
      }
      const note = event.note === undefined ? {} : { note: event.note };
      if (task.flag?.reason === event.reason) {
        if (task.flag.note === event.note) return null;
        wrote = "note";
        return { ...task, flag: { reason: event.reason, ...note, at: task.flag.at } };
      }
      const at = this.#now();
      wrote = "flag";
      if (event.reason === "stuck") raised = at;
      return { ...task, flag: { reason: event.reason, ...note, at } };
    });
    if (next === null || wrote === undefined) return;
    this.#log(
      wrote === "unflag"
        ? `unflag: task=${quote(event.taskId)} from=${quote(from)}`
        : `flag: task=${quote(event.taskId)} reason=${next.flag?.reason ?? "-"} from=${quote(from)}`,
    );
    if (raised === undefined || next.flag?.reason !== "stuck" || next.flag.at !== raised) return;
    this.#alert({
      kind: "flag",
      taskId: event.taskId,
      reason: "stuck",
      message: `flag: task=${quote(event.taskId)} reason=stuck`,
    });
  }

  /**
   * A reserved task is mid-dispatch: its spawn may already be running, so it is
   * refused until the verdict lands rather than raced. A `queued`, `blocked` or
   * `awaiting-merge` task has no session to stop, so it is cancelled as it
   * stands. A `lost` task whose
   * machine is back is despawned like a running one; with its machine still
   * gone nothing can be despawned, so it is cancelled as it stands and marked
   * `leftRunning` — the record says plainly that a session may outlive it.
   * While the despawn is out, the session's end it causes (`ended`, its machine's
   * answer, the `#ending` deadline) settles nothing (`#yieldToCancel`), so the
   * task reads `cancelled`, never `done` or `failed`: its dependents fail, and
   * it is continuable. Only an `ended` already deferred on a machine reporting
   * exit statuses (`#ending`, noted by `onSession`, not by a hold) when the
   * cancel began ended first, and is not held. One sent on its own but still
   * queued or in flight (or, there, a real crash in that window) is written
   * `cancelled`: the window is inherent. A merge, a PR open and the session's
   * own `done` report are facts or its statement, not held. A task that
   * finished anyway is answered as it finished. A despawn that ran and then lost the right to write `cancelled`
   * is `unrecorded`: the session is gone, the term ends, and asking again is
   * safe (the despawn finds no session).
   */
  async cancel(taskId: string): Promise<CancelResult> {
    const result = await this.#stopOut(taskId, () =>
      this.#counting(taskId, () =>
        this.#byHand(taskId, (current, { task, live }) => {
          if (FINISHED.includes(current.state)) return { ok: true, task: current };
          if (current.state === "reserved") return { ok: false, code: "dispatching" };
          const leftRunning = task.state === "lost" && task.assignment !== undefined && !live;
          // What was despawned, or found gone, must still be what is cancelled.
          if (leftRunning ? current.state !== "lost" : current.assignment?.deviceId !== task.assignment?.deviceId) {
            return null;
          }
          return advance(current, "cancelled", leftRunning ? { leftRunning: true } : {});
        }),
      ),
    );
    // A settle held for this cancel waits on the machine's answer: ask now, not at the next sweep.
    if (!result.ok && result.code === "despawn_failed" && this.#heldNotes.has(taskId)) {
      this.tick().catch(this.#onError);
    }
    return result;
  }

  /** `run` with a stop (`cancel`, `markDone`) registered for `taskId` (`#stopping`), whatever it returns or throws. */
  async #stopOut<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    this.#stopping.set(taskId, (this.#stopping.get(taskId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      const left = (this.#stopping.get(taskId) ?? 1) - 1;
      if (left > 0) this.#stopping.set(taskId, left);
      else this.#stopping.delete(taskId);
    }
  }

  /**
   * `run` with a cancel counted out for `taskId` (`#cancelling`), unless an `ended` was already deferred
   * on the machine before it began (that one ended first, and is not held): what `cancel` and the
   * `markDone` of a task carrying `successor` share, so the despawn's own `ended` settles neither as
   * `failed`, `done` by session or `superseded`.
   */
  async #counting<T>(taskId: string, run: () => Promise<T>): Promise<T> {
    const held = !this.#ending.has(taskId) || this.#heldNotes.has(taskId);
    if (held) this.#cancelling.set(taskId, (this.#cancelling.get(taskId) ?? 0) + 1);
    try {
      return await run();
    } finally {
      if (held) {
        const left = (this.#cancelling.get(taskId) ?? 1) - 1;
        if (left > 0) this.#cancelling.set(taskId, left);
        else this.#cancelling.delete(taskId);
      }
    }
  }

  /**
   * `next`, unless it settles a task whose cancel is out (`#cancelling`) as its
   * session ended — `failed`, or `done` by `session`: the cancel's own despawn
   * closes that session, and its write says `cancelled`. A merge and the
   * session's own `done` report are its statement, not the despawn's. A
   * `superseded` settle is held the same way: a task a person cancels or marks done after a pass's
   * commit ends as they said, and its successor fails `pass_abandoned`. The
   * state stands and only the facts `next` carried are written (null when
   * none is new). Noted in `#ending`, so a cancel that writes nothing
   * (`despawn_failed`) leaves the next pass to ask its machine again.
   */
  #yieldToCancel(current: Task, next: Task | null): Task | null {
    const id = current.id;
    if (next === null || current.state === "reserved" || !this.#cancelling.has(id)) return next;
    const heldEnd =
      next.state === "failed" ||
      next.state === "superseded" ||
      (next.state === "done" && next.doneBy !== "merged" && next.doneBy !== "reported");
    if (!heldEnd) return next;
    if (!this.#ending.has(id)) this.#ending.set(id, this.#now());
    // Even for a note an `ended` made during the cancel: it began held, so a retry holds too.
    this.#heldNotes.add(id);
    const { state: _state, doneBy: _doneBy, failure: _failure, ...facts } = next;
    const kept: Task = { ...current, ...facts };
    return isDeepStrictEqual(kept, current) ? null : kept;
  }

  #clearEnding(id: string): void {
    this.#ending.delete(id);
    this.#heldNotes.delete(id);
  }

  /**
   * What `cancel` and `markDone` share: refuse a `reserved` or finished task,
   * close the session of a live one (`running`, `needs-input`, or `lost` on a
   * machine that is connected), then write what `decide` makes of the task as
   * it is by then — a result instead answers without writing, and null is a
   * `conflict`. A despawn that ran and then lost the right to write is
   * `unrecorded`: the session is gone but the record still says otherwise, so
   * the term must end, yet the caller must not read that as "nothing happened".
   */
  async #byHand(
    taskId: string,
    decide: (current: Task, at: ByHand) => Task | ByHandResult | null,
  ): Promise<ByHandResult> {
    const task = this.task(taskId);
    if (task === undefined) return { ok: false, code: "not_found" };
    if (task.state === "reserved") return { ok: false, code: "dispatching" };
    if (FINISHED.includes(task.state)) return { ok: false, code: "finished" };
    const { assignment } = task;
    const live =
      task.state === "running" ||
      task.state === "needs-input" ||
      (task.state === "lost" && assignment !== undefined && this.#connected(assignment.deviceId));
    const ended = live ? await this.#endSession(task) : { ok: true as const, despawned: false };
    if (!ended.ok) return ended;
    const at: ByHand = { task, live, despawned: ended.despawned };
    let outcome: ByHandResult = { ok: false, code: "conflict" };
    const next = await this.#update(taskId, (current) => {
      const step = decide(current, at);
      if (step === null || !("ok" in step)) return step;
      outcome = step;
      return null;
    }).catch((err: unknown) => {
      if (!at.despawned || !(err instanceof StoreRevoked)) throw err;
      this.#onError(err);
      outcome = { ok: false, code: "unrecorded" };
      return null;
    });
    if (next === null) return outcome;
    this.#forgetDecision(taskId);
    return { ok: true, task: next };
  }

  /**
   * Closes the session of a placed task: whether it was despawned, or refused as
   * `despawn_failed`. No pane to name and none listed is nothing to end.
   */
  async #endSession(task: Task): Promise<{ readonly ok: true; readonly despawned: boolean } | CancelFailure> {
    const { assignment } = task;
    if (assignment === undefined || !PLACED.includes(task.state)) return { ok: true, despawned: false };
    // A `task_running` verdict may name no pane; the machine's sessions still carry the task id.
    let pane = assignment.pane;
    if (pane === undefined) {
      const listed = await this.#fleet.sessions(assignment.deviceId);
      if (!listed.ok) return { ok: false, code: "despawn_failed" };
      pane = listed.sessions.find((s) => s.taskId === task.id)?.id;
    }
    if (pane === undefined) return { ok: true, despawned: false };
    const reply = await this.#fleet.despawn(assignment.deviceId, { id: pane, client: SCHEDULER_CLIENT });
    if (!reply.ok && reply.code !== "session_not_found") return { ok: false, code: "despawn_failed" };
    return { ok: true, despawned: true };
  }

  /**
   * Settles an unfinished task `done` (`doneBy: "manual"`) as it stands: the
   * human says its work is over, so it wins over whatever else the task was
   * waiting for. A `running` or `needs-input` task, or a `lost` one whose
   * machine is connected, has its session ended first, as `cancel` does, since a
   * `done` task holds no slot and a session left running would keep working
   * beyond the session limit. `lost`, `awaiting-merge` and the waiting states are settled
   * as they stand (their session is gone, or unreachable, or never was); a
   * `lost` one is marked `leftRunning`, as `cancel` marks it. A later event for a `done` task is ignored
   * (`sessionChange` and `branchChange` touch placed tasks only). `reserved` is
   * refused as `cancel` refuses it: its spawn is in flight. A despawn that ran
   * and then lost the right to write `done` is `unrecorded`, as for `cancel`.
   */
  async markDone(taskId: string): Promise<MarkDoneResult> {
    const decide = (current: Task, { task, live, despawned }: ByHand): Task | ByHandResult | null => {
      // The despawn's `ended` event may have settled it first: unlike for cancel, that is the answer.
      if (FINISHED.includes(current.state))
        return despawned ? { ok: true, task: current } : { ok: false, code: "finished" };
      if (current.state === "reserved") return { ok: false, code: "dispatching" };
      // No despawn ran, yet a session is live now: it would outlive a `done` write.
      if (!live && (current.state === "running" || current.state === "needs-input")) return null;
      // What was despawned must still be what is settled.
      if (live && current.assignment?.deviceId !== task.assignment?.deviceId) return null;
      const leftRunning = !live && current.state === "lost";
      return advance(current, "done", { doneBy: "manual", ...(leftRunning ? { leftRunning: true } : {}) });
    };
    // A passed task's despawn closes its session as a cancel's does, and would settle it `superseded` first; so
    // would one whose pass is in flight, which may commit while this despawn runs.
    const counted = this.task(taskId)?.successor !== undefined || this.#passInFlight.has(taskId);
    return this.#stopOut(taskId, () =>
      counted ? this.#counting(taskId, () => this.#byHand(taskId, decide)) : this.#byHand(taskId, decide),
    );
  }

  /**
   * Places a `ready` task now, past the session limit and the whole-queue pause
   * (`RouteInput.runNow`) and nothing else: an account's hold, the quota line,
   * disk, a pin and every other filter still hold it, answered `unplaceable` with
   * nothing written. The pause stays: the next pass places nothing else. Once placed it
   * counts toward the limit like any task, so the fleet may run over it until
   * the count drains — as when a machine wakes with released slots. One-shot:
   * nothing on the record says it was forced, so a takeover mid-way leaves it
   * `ready`, waiting as before.
   */
  async runNow(taskId: string): Promise<RunNowResult> {
    const task = this.task(taskId);
    if (task === undefined) return { ok: false, code: "not_found" };
    if (FINISHED.includes(task.state)) return { ok: false, code: "finished" };
    if (task.state === "reserved" || this.#dispatches.has(taskId)) return { ok: false, code: "dispatching" };
    if (task.state !== "ready") return { ok: false, code: "not_waiting" };
    const now = this.#now();
    // Skips `notBefore` too: one-shot, nothing written.
    const decision = this.#route(task, now, true);
    if (decision.chosen === null) return { ok: false, code: "unplaceable" };
    const reserved = await this.#reserve(taskId, task.spec, decision.chosen, decision, now);
    if (reserved !== null) return { ok: true, task: reserved };
    // A pass may have placed it meanwhile, which is what was asked.
    const current = this.task(taskId);
    return current?.state === "reserved" ? { ok: true, task: current } : { ok: false, code: "conflict" };
  }

  /**
   * Amends a task that has not been placed (DESIGN.md, Scheduler, "Amending a waiting task"): its
   * prompt, title, model or effort, in place, through the one write path, so a reservation or a
   * cancel serialized ahead of it wins and it answers what the task became instead. `basis` is
   * checked against the prompt held when the request arrives and again inside the write, so a prompt
   * changed by another amend in between is `prompt_changed`, never overwritten. An amendment that
   * changes nothing answers the task as it stands, writing nothing. An amendment of the owner's tags alone (`ownerTags`,
   * DESIGN.md, "Task tags") is taken in any state, finished included: a label changes nothing the leader routes, so it
   * needs no `basis`, meets no state rule beyond `not_found` and forgets no decision. Beside another field it meets
   * today's rules.
   */
  async amend(request: AmendRequest): Promise<AmendResult> {
    const { taskId } = request;
    // `ownerTags` and `repeat` are taken in any state (`repeat` in any unfinished one), and only beside each other.
    const tagsOnly =
      (request.ownerTags !== undefined || request.repeat !== undefined) &&
      request.prompt === undefined &&
      request.title === undefined &&
      request.model === undefined &&
      request.effort === undefined &&
      request.notBefore === undefined &&
      request.deps === undefined;
    const task = this.task(taskId);
    const early = tagsOnly ? this.#anyState(task, request) : this.#unamendable(task, taskId);
    if (early !== null) return early;
    const against = task?.spec.prompt;
    if (request.basis !== undefined && (await promptBasis(against)) !== request.basis) {
      return { ok: false, code: "prompt_changed" };
    }
    const list = request.deps?.list;
    if (list === undefined) return this.#amendWrite(request, tagsOnly, against, undefined);
    const basis = request.deps?.basis;
    if ((await depsBasis(task?.spec.deps)) !== basis) return DEPS_CHANGED;
    const names = list.map((d) => d.task);
    this.#amendNames.push(names);
    // One deps amend at a time, leader-wide: two on different tasks, each checked before the other landed, could
    // close a loop between them that admission would then fail both on.
    const turn = this.#depsTurn.then(async (): Promise<AmendResult> => {
      await this.#settleNames(names);
      // The task again, since the reads above may have let a reservation, a cancel or another amend land first.
      const now = this.task(taskId);
      const late = this.#unamendable(now, taskId);
      if (late !== null || now === undefined) return late ?? { ok: false, code: "not_found" };
      if ((await depsBasis(now.spec.deps)) !== basis) return DEPS_CHANGED;
      const refused = this.#depsRefusal(now, list);
      if (refused !== null) return refused;
      return this.#amendWrite(request, tagsOnly, against, now.spec.deps);
    });
    this.#depsTurn = turn.then(
      () => undefined,
      () => undefined,
    );
    try {
      return await turn;
    } finally {
      this.#amendNames.splice(this.#amendNames.indexOf(names), 1);
    }
  }

  /**
   * Each id a deps amend names, made current before its check: one not held (nor held unreadable) is read from the
   * store once, so a task created seconds ago is found before its `store-changed` arrives; one held waits out any
   * write queued on it first, so a prune's delete either landed (and the check reads it gone) or will see the name
   * in `#amendNames` and keep it.
   */
  async #settleNames(names: readonly string[]): Promise<void> {
    await Promise.all(
      [...new Set(names)].map((id) =>
        this.#held.has(id) || this.#unreadable.has(id) ? this.#serial(id, async () => undefined) : this.refresh(id),
      ),
    );
  }

  #depsRefusal(task: Task, list: readonly TaskDep[]): AmendFailure | null {
    const code = depsAmendRefusal(task, list, this.tasks(), new Set(this.#unreadable.keys()));
    return code === null ? null : { ok: false, code };
  }

  /**
   * The amend's one write. Every check runs again against the copy held when its turn comes; with deps the task's
   * state follows the new list in the same write: `ready` with an unmet edge goes back to `blocked`, `blocked` with
   * every edge met goes on to `ready`, and `queued` stays for admission's first move.
   */
  async #amendWrite(
    request: AmendRequest,
    tagsOnly: boolean,
    against: string | undefined,
    depsAgainst: readonly TaskDep[] | undefined,
  ): Promise<AmendResult> {
    const { taskId } = request;
    const list = request.deps?.list;
    let outcome: AmendResult = { ok: false, code: "conflict" };
    let tooLarge = false;
    const next = await this.#update(
      taskId,
      (current) => {
        const moved = request.basis !== undefined && current.spec.prompt !== against;
        const depsMoved = list !== undefined && !isDeepStrictEqual(current.spec.deps, depsAgainst);
        const refused = tagsOnly
          ? this.#anyState(current, request)
          : (this.#unamendable(current, taskId) ??
            (moved ? PROMPT_CHANGED : null) ??
            (depsMoved ? DEPS_CHANGED : null) ??
            (list === undefined ? null : this.#depsRefusal(current, list)));
        if (refused !== null) {
          outcome = refused;
          return null;
        }
        const spec = amendSpec(current.spec, request);
        if (typeof spec === "string") {
          outcome = { ok: false, code: spec };
          return null;
        }
        if (isDeepStrictEqual(spec, current.spec)) {
          outcome = { ok: true, task: current };
          return null;
        }
        const amended = withRepeatAmend({ ...current, spec }, request.repeat);
        if (list === undefined || current.state === "queued") return amended;
        const met = depsReleased(list, this.tasks());
        if (current.state === "ready" && !met) return advance(amended, "blocked");
        if (current.state === "blocked" && met) return advance(amended, "ready");
        return amended;
      },
      (code) => {
        tooLarge = code === "too_large";
      },
    );
    // A label alone sent no prompt: the store's refusal is about the record's room for it, or for the rule.
    const roomCode = request.repeat !== undefined ? "repeat_invalid" : tagsOnly ? "tags_full" : "prompt_too_long";
    if (next === null) return tooLarge ? { ok: false, code: roomCode } : outcome;
    if (!tagsOnly) this.#forgetDecision(taskId);
    return { ok: true, task: next };
  }

  /**
   * Why an amend of `ownerTags` or `repeat` alone cannot apply to `task`, or null. `repeat` needs an unfinished task
   * (a finished run's series is settled); a new rule needs a task id a run id can extend (a first run's) and, on a task
   * that did not repeat, room under `REPEAT_LIMITS.liveSeries`, as admission's cap would refuse its create.
   */
  #anyState(task: Task | undefined, request: AmendRequest): AmendFailure | null {
    if (task === undefined) return { ok: false, code: "not_found" };
    const { repeat } = request;
    if (repeat === undefined) return null;
    if (FINISHED.includes(task.state)) return { ok: false, code: "finished" };
    if (repeat === null || task.spec.repeat !== undefined) return null;
    if (task.spec.series === undefined && task.id.length > REPEAT_LIMITS.seriesId) {
      return { ok: false, code: "repeat_invalid" };
    }
    const live = this.tasks().filter((t) => t.spec.repeat !== undefined && !FINISHED.includes(t.state)).length;
    return live >= REPEAT_LIMITS.liveSeries ? { ok: false, code: "repeat_limit" } : null;
  }

  /** Why `task` cannot be amended now, or null: only the three states before a reservation take one. */
  #unamendable(task: Task | undefined, taskId: string): AmendFailure | null {
    if (task === undefined) return { ok: false, code: "not_found" };
    if (FINISHED.includes(task.state)) return { ok: false, code: "finished" };
    if (task.state === "reserved" || this.#dispatches.has(taskId)) return { ok: false, code: "dispatching" };
    if (!AMENDABLE.has(task.state)) return { ok: false, code: "placed" };
    return null;
  }

  /**
   * Passes a running task to a successor (DESIGN.md, "Passing to a successor"): its branch is pushed by
   * its machine, a queued successor is created and held until the old task is `superseded`, the pass is
   * committed on the old task (`successor`), its session is closed and it settles `superseded`. One pass
   * per task at a time: a second call waits for the first and answers its result, and a task that
   * already carries `successor` answers `ok` with it, so a client that timed out can ask again.
   * Refused, with nothing written beyond a pushed branch, before the successor exists; after the commit
   * a failed close still answers `ok` (the old task stays `running` with `successor` set, and `#closePasses`
   * retries it every pass). A `cancel` or `markDone` out for the task is `conflict` (`#stopping`).
   *
   * With `session` (the session's own pass, `session-pass`) the machine already pushed, so the push is skipped and
   * its branch is compared with the PR's head instead; a `needs-input` task is accepted, since the session
   * calling the tool is waiting on nobody; the record becomes the successor's prompt; and the close is the
   * daemon's, at the session's turn end, armed by `pass-close` once the commit is written. Only the
   * task's own machine may ask. A session pass marked `drain` (its machine was closed) writes `trigger: "drain"`
   * when that machine's status carries `cl`, else `session`. A session pass that arrives while the drain's outside
   * pass is in flight waits for it, and runs as its own pass if that one was refused before the successor's create
   * (a dirty tree read before the session committed); the drain pass then stamps no refusal, and one that succeeded
   * answers it. Any other pass in flight (manual, quota) answers its joiners, a session's included, as before.
   *
   * `since` is the reading's time (ms) of a `quota` pass, written into the successor's `succeeds`.
   */
  pass(
    taskId: string,
    trigger: SuccessorTrigger = "manual",
    session?: SessionPassInput,
    since?: number,
  ): Promise<PassResult> {
    if (session === undefined) return this.#passTask(taskId, trigger, session, since);
    // A new pass of the task answers for itself: an earlier refusal must not be read as this one's.
    this.#sessionPassRefusals.delete(taskId);
    return this.#passTask(taskId, trigger, session, since).then((result) => {
      if (!result.ok) this.#noteSessionRefusal(taskId, result.code, session.sentAt);
      return result;
    });
  }

  /** Session passes this leader refused within `SESSION_PASS_REFUSAL_TTL_MS`: `queue` shows them. */
  sessionPassRefusals(): readonly SessionPassRefusal[] {
    const now = this.#now();
    return [...this.#sessionPassRefusals.values()].filter((r) => now - r.at < SESSION_PASS_REFUSAL_TTL_MS);
  }

  #noteSessionRefusal(taskId: string, code: SessionPassRefusal["code"], sentAt: number | undefined): void {
    const now = this.#now();
    for (const [id, refusal] of this.#sessionPassRefusals) {
      if (now - refusal.at >= SESSION_PASS_REFUSAL_TTL_MS) this.#sessionPassRefusals.delete(id);
    }
    this.#sessionPassRefusals.delete(taskId);
    this.#sessionPassRefusals.set(taskId, { taskId, code, ...(sentAt === undefined ? {} : { sentAt }), at: now });
    for (const id of this.#sessionPassRefusals.keys()) {
      if (this.#sessionPassRefusals.size <= SESSION_PASS_REFUSALS_MAX) break;
      this.#sessionPassRefusals.delete(id);
    }
  }

  #passTask(
    taskId: string,
    trigger: SuccessorTrigger,
    session: SessionPassInput | undefined,
    since: number | undefined,
  ): Promise<PassResult> {
    const joined = this.#passInFlight.get(taskId);
    if (joined !== undefined) {
      this.#log(`pass joined task=${quote(taskId)}`);
      const info = this.#passInfo.get(taskId);
      // Only the drain's outside pass is ever re-run: a manual or quota pass answers its joiners as it always did.
      if (session === undefined || info === undefined || info.session || info.trigger !== "drain") return joined;
      info.joinedBySession = true;
      // The drain pass refused before it created anything must not swallow the session's: that one holds the
      // commit and the record the outside pass could not make.
      return joined.then((result) =>
        result.ok || info.created ? result : this.#passTask(taskId, trigger, session, since),
      );
    }
    const info = {
      trigger: session === undefined ? trigger : ("session" as const),
      session: session !== undefined,
      created: false,
      joinedBySession: false,
    };
    this.#passInfo.set(taskId, info);
    const run = this.#runPass(taskId, session === undefined ? trigger : "session", session, since)
      .then((result) => {
        info.created = this.#reachedCreate.has(taskId);
        this.#alertSessionRefusal(taskId, session, result);
        return result;
      })
      .finally(() => {
        this.#passInFlight.delete(taskId);
        this.#passInfo.delete(taskId);
      });
    this.#passInFlight.set(taskId, run);
    return run;
  }

  #passed(task: Task, successorId: string, created?: Task): PassResult {
    return { ok: true, task, successorId, successor: this.task(successorId) ?? created ?? null };
  }

  /**
   * A session's own pass the leader refused leaves the session running with only a warn in the daemon's log:
   * a refusal that is not a race (`conflict`, `finished`, `not_found`) is pushed once per task and term.
   * The push names the task only, never the code, the record or the branch.
   */
  #alertSessionRefusal(taskId: string, session: SessionPassInput | undefined, result: PassResult): void {
    if (session === undefined || result.ok) return;
    if (result.code === "conflict" || result.code === "finished" || result.code === "not_found") return;
    if (this.#passRefusedAlerted.has(taskId)) return;
    this.#passRefusedAlerted.add(taskId);
    this.#alert({
      kind: "pass-refused",
      taskId,
      code: result.code,
      message: `pass refused: task=${quote(taskId)} outcome=${result.code}`,
    });
  }

  async #runPass(
    taskId: string,
    trigger: SuccessorTrigger,
    session?: SessionPassInput,
    since?: number,
  ): Promise<PassResult> {
    this.#reachedCreate.delete(taskId);
    const task = this.task(taskId);
    if (task === undefined) return { ok: false, code: "not_found" };
    if (task.successor !== undefined) {
      this.#unsureSuccessors.delete(taskId);
      return this.#passed(task, task.successor);
    }
    if (FINISHED.includes(task.state)) {
      this.#unsureSuccessors.delete(taskId);
      return { ok: false, code: "finished" };
    }
    if (task.state === "reserved") return { ok: false, code: "dispatching" };
    // The session's own pass is let through a `needs-input` task: its caller is waiting on nobody, and the
    // leader's view can lag the answer by an event, which would silently drop a pass already pushed.
    // The drain is the person's own act on the machine they closed (N4): it passes a task waiting on them too.
    const waits = session !== undefined || trigger === "drain";
    if (task.state === "needs-input" && !waits) return { ok: false, code: "needs_input" };
    const { assignment } = task;
    if ((task.state !== "running" && task.state !== "needs-input") || assignment === undefined) {
      return { ok: false, code: "not_running" };
    }
    if (task.spec.mode === "here") return { ok: false, code: "here" };
    if (session !== undefined && session.from !== assignment.deviceId) {
      // Nothing to answer: the frame is fire-and-forget, and another machine has no say over this task.
      this.#log(`pass refused op=session-pass task=${quote(taskId)} from=${quote(session.from)} outcome=not_holder`);
      return { ok: false, code: "conflict" };
    }
    // A cancel or mark-done already out wins: its despawn would otherwise close a session this pass then supersedes.
    if (this.#stopping.has(taskId)) return { ok: false, code: "conflict" };
    const fleet = this.#fleet;
    const create = this.#create;
    // Before any push: an older host answers an unknown op `invalid_request`, which would read as a failure to push.
    if (create === undefined || (session === undefined ? fleet.pushBranch : fleet.passClose) === undefined) {
      return { ok: false, code: "successor_unsupported" };
    }
    const machine = fleet.machines().find((m) => m.deviceId === assignment.deviceId);
    if (machine === undefined || !machine.connected) return { ok: false, code: "offline" };
    const needed = session === undefined ? CAPABILITIES.successor : CAPABILITIES.successorSelf;
    if (machine.capabilities?.includes(needed) !== true) return { ok: false, code: "successor_unsupported" };
    // A Codex task only off a daemon that closes and asks its session over the connection (docs/codex.md, item 11).
    if (task.spec.agent !== undefined && machine.capabilities?.includes(CAPABILITIES.codexPass) !== true) {
      return { ok: false, code: "successor_unsupported" };
    }
    // The account the task bills, by its agent: a Codex task's is the machine's Codex login, never the exclave's.
    const exclave = machine.exclaves?.find((x) => x.id === assignment.exclave);
    const account = exclave === undefined ? null : accountOf(machine, exclave, task.spec.agent);
    if (account === null) return { ok: false, code: "account_unknown" };
    // The daemon's mark only chooses the label, and only while the machine's own status says it is closed.
    const effective: SuccessorTrigger =
      trigger === "session" && session?.drain === true && closedAt(machine) !== null ? "drain" : trigger;

    // DESIGN.md, "Carried branches": the task's own PR is checked against its own branch, each open one elsewhere
    // against a carried branch of its repo.
    const prs = splitPrs(task);
    const prHead = this.#prHead;
    if ((prs.own !== undefined || prs.others.length > 0) && prHead === undefined) {
      return { ok: false, code: "pr_unreadable" };
    }
    let expect: string | undefined;
    if (prs.own !== undefined && prHead !== undefined) {
      const reading = await prHead(prs.own);
      if (reading.kind === "unreadable") return { ok: false, code: "pr_unreadable" };
      if (reading.kind === "read") {
        if (reading.crossRepository) return { ok: false, code: "branch_mismatch" };
        if (reading.state === "merged" || reading.state === "closed") return { ok: false, code: "pr_not_open" };
        // The session's push has happened: all that is left to say is that it went to another branch than the PR's.
        if (session !== undefined && reading.head !== session.pushed.remoteBranch) {
          return { ok: false, code: "branch_mismatch" };
        }
        expect = reading.head;
      }
    }
    const asks: { readonly repo: string; readonly expect: string; readonly pr?: string }[] = [];
    for (const other of prs.others) {
      if (prHead === undefined) break;
      // oxlint-disable-next-line no-await-in-loop -- a few PRs, each one read of the leader's own budget
      const reading = await prHead(other.url);
      if (reading.kind === "unreadable") return { ok: false, code: "pr_unreadable" };
      if (reading.kind !== "read") continue;
      if (reading.crossRepository) return { ok: false, code: "branch_mismatch" };
      // A merged or closed PR elsewhere is that part done: nothing to carry.
      if (reading.state === "merged" || reading.state === "closed") continue;
      const same = asks.find((a) => a.repo === other.repo);
      // One branch per repo: two open PRs there on two branches cannot both be carried.
      if (same !== undefined && same.expect !== reading.head) return { ok: false, code: "too_many_branches" };
      if (same === undefined) asks.push({ repo: other.repo, expect: reading.head, pr: other.url });
    }
    // A leader-driven pass of a successor carries its PR-less branches on: no session is there to list them again.
    if (session === undefined) {
      for (const c of task.spec.carried ?? []) {
        if (c.pr === undefined && !asks.some((a) => a.repo === c.repo))
          asks.push({ repo: c.repo, expect: c.remoteBranch });
      }
    }
    if (asks.length > CARRIED_BRANCHES_MAX) return { ok: false, code: "too_many_branches" };

    let pushed: PassPushed;
    if (session !== undefined) {
      pushed = session.pushed;
      for (const ask of asks) {
        const carried = pushed.carried?.find((c) => c.repo === ask.repo);
        if (carried === undefined) return { ok: false, code: "branch_missing" };
        if (carried.remoteBranch !== ask.expect) return { ok: false, code: "branch_mismatch" };
      }
    } else {
      const pushBranch = fleet.pushBranch;
      if (pushBranch === undefined) return { ok: false, code: "successor_unsupported" };
      // An older daemon would push the task's own branch alone and leave the carried ones behind.
      if (asks.length > 0 && machine.capabilities?.includes(CAPABILITIES.successorCarried) !== true) {
        return { ok: false, code: "successor_unsupported" };
      }
      const reply = await pushBranch.call(fleet, assignment.deviceId, {
        taskId,
        ...(expect === undefined ? {} : { expect }),
        ...(asks.length === 0 ? {} : { carried: asks.map(({ repo, expect: head }) => ({ repo, expect: head })) }),
      });
      if (!reply.ok) return passPushFailure(reply.code);
      // The task's own PR's branch is the work: a reply that skipped it, or pushed elsewhere, would start the
      // successor from the default branch beside an open PR.
      if (expect !== undefined && reply.remoteBranch !== expect) return { ok: false, code: "branch_mismatch" };
      // The daemon answers every ask, on the head asked, or refuses: anything else is not this pass's.
      for (const ask of asks) {
        const carried = reply.carried?.find((c) => c.repo === ask.repo);
        if (carried?.remoteBranch !== ask.expect) return { ok: false, code: "push_failed" };
      }
      pushed = reply;
    }
    if (pushed.remoteBranch === undefined && (pushed.carried ?? []).length === 0)
      return { ok: false, code: "push_failed" };
    const carried: CarriedBranch[] = [];
    for (const c of pushed.carried ?? []) {
      // The task's own repo is its own branch, never a carried one: the spec parser refuses the successor that names it.
      if (c.repo === task.spec.repo) return { ok: false, code: "branch_mismatch" };
      const pr = asks.find((a) => a.repo === c.repo)?.pr;
      carried.push({ repo: c.repo, remoteBranch: c.remoteBranch, tip: c.tip, ...(pr === undefined ? {} : { pr }) });
    }

    // The pushes and reads above took time: the task must still be the one that was checked.
    const current = this.task(taskId);
    const at = current?.assignment;
    // Another pass named a successor meanwhile (a refresh pulled another term's write into this view): the task
    // is passed, which is what was asked, and D15 answers it `ok` with that one. Nothing of ours is created yet.
    if (current?.successor !== undefined) return this.#passed(current, current.successor);
    if (
      current === undefined ||
      (current.state !== "running" && !(waits && current.state === "needs-input")) ||
      at === undefined ||
      at.deviceId !== assignment.deviceId ||
      this.#stopping.has(taskId)
    ) {
      return { ok: false, code: "conflict" };
    }
    const built = successorPrompt({
      task: current,
      ...(pushed.remoteBranch === undefined || pushed.tip === undefined
        ? {}
        : { remoteBranch: pushed.remoteBranch, tip: pushed.tip }),
      ...(carried.length === 0 ? {} : { carried }),
      ...(session?.record === undefined ? {} : { record: session.record }),
    });
    if (built.recordCut) this.#log(`pass record cut task=${quote(taskId)}`);
    const spec: TaskSpec = {
      ...successorSpec({ ...current, assignment: at }, account, effective, built.prompt, since, carried),
      client: SCHEDULER_CLIENT,
    };
    const unsure = this.#unsureSuccessors.get(taskId);
    const successor: Task = {
      ...queuedTask(spec, this.#now()),
      ...(unsure === undefined ? {} : { id: unsure }),
      ...(current.prUrl === undefined ? {} : { prUrl: current.prUrl }),
      ...(current.prs === undefined ? {} : { prs: current.prs }),
    };
    this.#reachedCreate.add(taskId);
    if (!(await this.#createSuccessor(create, successor, taskId))) return { ok: false, code: "pass_failed" };

    // Entered before the commit: no pass may see a task carrying `successor` that no entry covers.
    this.#passing.set(taskId, { deadline: this.#now() + PASS_CLOSE_GRACE_MS });
    let committed: Task | null = null;
    try {
      committed = await this.#update(taskId, (c) =>
        (c.state === "running" || (waits && c.state === "needs-input")) &&
        c.successor === undefined &&
        c.assignment?.deviceId === assignment.deviceId &&
        !this.#stopping.has(taskId)
          ? { ...c, successor: successor.id }
          : null,
      );
    } catch (err) {
      this.#passing.delete(taskId);
      if (!(err instanceof StoreRevoked)) throw err;
      // The successor exists but its predecessor never named it: admission fails it `pass_abandoned` once this one ends.
      this.#onError(err);
      return { ok: false, code: "unrecorded" };
    }
    if (committed === null) {
      this.#passing.delete(taskId);
      // The commit declined because another pass named a successor first (the create's refresh pulled it in):
      // answered as the check after the push answers it, `ok` with that one. Ours is an orphan that ends with the task.
      const other = this.task(taskId);
      if (other?.successor !== undefined && other.successor !== successor.id) {
        return this.#passed(other, other.successor);
      }
      return { ok: false, code: "conflict" };
    }
    this.#log(`audit pass task=${quote(taskId)} successor=${quote(successor.id)} trigger=${effective}`);

    if (session !== undefined) {
      // The daemon closes at the turn's end, the gentler close; the deadline (`#closePasses`) backs anything
      // that does not answer, and a session already gone settles through its `ended`.
      await this.#armClose(assignment.deviceId, taskId);
      return this.#passed(this.task(taskId) ?? committed, successor.id, successor);
    }
    const closed = await this.#endSession(committed);
    if (!closed.ok) {
      const entry = this.#passing.get(taskId);
      if (entry !== undefined) entry.deadline = this.#now();
      return this.#passed(this.task(taskId) ?? committed, successor.id, successor);
    }
    await this.#settlePassed(taskId);
    return this.#passed(this.task(taskId) ?? committed, successor.id, successor);
  }

  /**
   * The successor's create, and whether it exists afterwards. A refused create is final. One nothing answered
   * may have landed, so the identical task (same id) is sent once more, which `createTask` reads as landed if the
   * first did; if that is unanswered too, the key is read back, and only a record seen there counts. A read-back
   * is one snapshot, so a create still in flight can land after it: that successor then waits `blocked`. Its id
   * stays in `#unsureSuccessors` while the outcome is unknown (also when the create throws), so the task's next
   * pass creates under it and finds it landed, instead of leaving a second successor, which the automatic quota
   * retry would otherwise make. Recorded in DESIGN.md.
   */
  async #createSuccessor(
    create: (task: Task) => Promise<TaskCreateResult>,
    successor: Task,
    taskId: string,
  ): Promise<boolean> {
    this.#unsureSuccessors.set(taskId, successor.id);
    let made = await create(successor);
    const doubted = !made.ok && made.unconfirmed === true;
    if (!made.ok && !doubted) {
      this.#unsureSuccessors.delete(taskId);
      return false;
    }
    if (doubted) {
      this.#log(`pass create unconfirmed task=${quote(taskId)} successor=${quote(successor.id)}`);
      made = await create(successor);
    }
    if (!made.ok) {
      try {
        await this.refresh(successor.id);
      } catch (err) {
        // Not `.catch(this.#onError)`: a plain error there may end the term, and this one only means "unknown".
        if (err instanceof StoreRevoked) this.#onError(err);
        return false;
      }
      const seen = this.task(successor.id) !== undefined;
      if (seen) this.#unsureSuccessors.delete(taskId);
      return seen;
    }
    this.#unsureSuccessors.delete(taskId);
    // Held now, not at the store's nudge: admission keeps it `blocked` from this pass on. A failed read is not a
    // failed pass: it exists, the commit names it, and a retry would only leave this one an orphan.
    await this.refresh(successor.id).catch(this.#onError);
    return true;
  }

  /** `pass-close`: the daemon holding a session-passed task may close it at its turn's end. Best effort; the deadline backs it. */
  async #armClose(deviceId: string, taskId: string): Promise<void> {
    const passClose = this.#fleet.passClose;
    if (passClose === undefined) return;
    try {
      const reply = await passClose.call(this.#fleet, deviceId, { taskId });
      this.#log(`audit pass-close task=${quote(taskId)} outcome=${reply.ok ? "armed" : reply.code}`);
      // No live pane carries the task: its session is already gone, so no turn's end is coming for the daemon to
      // close at, and waiting out the grace only holds the successor blocked. The next tick's `#closePass` settles it.
      if (!reply.ok && reply.code === "no_pane") {
        const entry = this.#passing.get(taskId);
        if (entry !== undefined) entry.deadline = this.#now();
      }
    } catch (err) {
      this.#onError(err);
    }
  }

  /**
   * A passed task's session is closed: it settles `superseded`, unless a cancel or a mark-done is out for it
   * (`#yieldToCancel`) or already settled it, or the despawn's own `ended` got there first. A term that ends
   * before the write leaves it to reconcile (`#closePasses`) in the next one, which closes again harmlessly.
   */
  async #settlePassed(taskId: string): Promise<void> {
    try {
      await this.#update(taskId, (c) => (passCarried(c) ? this.#yieldToCancel(c, advance(c, "superseded")) : null));
    } catch (err) {
      if (!(err instanceof StoreRevoked)) throw err;
      this.#onError(err);
      return;
    }
    const after = this.task(taskId);
    if (after === undefined || !passCarried(after)) this.#passing.delete(taskId);
  }

  /**
   * Passes whose close has not landed: a task carrying `successor` that is still `running`, `needs-input`
   * or `lost` has its session closed through `#endSession` once its entry's deadline passes, every pass
   * until it settles. Every such task not in `#passing` or `#passInFlight` gets an entry with no wait
   * first (reconcile: a takeover between the commit and the close, or a close that never landed). An entry
   * is dropped once its task no longer carries `successor` in one of those states; a `lost` task on a
   * machine that is not connected waits for it or for its expiry (`expiry`: `superseded` with `leftRunning`).
   */
  async #closePasses(): Promise<void> {
    const now = this.#now();
    const rearmed: Task[] = [];
    for (const task of this.tasks()) {
      if (!passCarried(task) || this.#passing.has(task.id) || this.#passInFlight.has(task.id)) continue;
      // A session's own pass is closed by its daemon at the turn's end, so reconcile asks again (idempotent)
      // and waits a fresh grace; anything else is closed at once, as an outside pass is.
      if (this.#asksItsDaemon(task)) {
        this.#passing.set(task.id, { deadline: now + PASS_CLOSE_GRACE_MS });
        rearmed.push(task);
      } else {
        this.#passing.set(task.id, { deadline: now });
      }
    }
    // Not awaited: the entry's deadline is already set, so nothing here depends on the answer, and a daemon that is
    // connected but slow must not hold the tick's admission and dispatch for its 10 s (`#armClose` never rejects).
    for (const t of rearmed) void this.#armClose(t.assignment?.deviceId ?? "", t.id);
    const due: string[] = [];
    for (const [id, entry] of this.#passing) {
      const task = this.task(id);
      if (task === undefined || !passCarried(task)) this.#passing.delete(id);
      else if (entry.deadline <= now && !this.#passInFlight.has(id)) due.push(id);
    }
    await Promise.all(due.map((id) => this.#closePass(id)));
  }

  /**
   * Whether a passed task's close is its daemon's to make: a session-triggered (or unreadable) successor, its
   * machine 2b and connected; a `drain` one too on a machine that also asks its sessions (`drainAsk`), where the
   * successor is the session's own marked pass and the daemon closes at its turn end, so an outside drain pass
   * there waits the grace for its despawn.
   */
  #asksItsDaemon(task: Task): boolean {
    const deviceId = task.assignment?.deviceId;
    if (deviceId === undefined || task.successor === undefined || this.#fleet.passClose === undefined) return false;
    const trigger = this.task(task.successor)?.spec.succeeds?.trigger;
    return this.#fleet.machines().some((m) => {
      if (m.deviceId !== deviceId || !m.connected || m.capabilities?.includes(CAPABILITIES.successorSelf) !== true) {
        return false;
      }
      if (trigger === undefined || trigger === "session") return true;
      return trigger === "drain" && m.capabilities.includes(CAPABILITIES.drainAsk);
    });
  }

  async #closePass(id: string): Promise<void> {
    const task = this.task(id);
    if (task === undefined || !passCarried(task)) return;
    const deviceId = task.assignment?.deviceId;
    if (task.state === "lost" && (deviceId === undefined || !this.#connected(deviceId))) return;
    const closed = await this.#endSession(task);
    // Kept, so the next pass tries again.
    if (!closed.ok) return;
    await this.#settlePassed(id);
  }

  #connected(deviceId: string): boolean {
    return this.#fleet.machines().some((m) => m.deviceId === deviceId && m.connected);
  }

  /**
   * `lost` and `awaiting-merge` are never pruned, hold no slot and outlive
   * every term: past their bound they fail (`expiry`). Before admission, so
   * dependents fail in the same pass. A task whose machine's check is out is
   * left to it, so a machine back in time settles its task first; so is a
   * `lost` task whose machine is connected now, for the next check. Judged
   * again inside the write, since either may change between the two. A `ready`
   * continuation or pinned task also fails past its bound, worded from the held decision.
   */
  async #expire(): Promise<void> {
    const now = this.#now();
    const spared = (t: Task): boolean => {
      const deviceId = deviceOf(t);
      if (deviceId === undefined) return false;
      return this.#checks.has(deviceId) || (t.state === "lost" && this.#connected(deviceId));
    };
    await Promise.all(
      this.tasks()
        .filter((t) => expiry(t, now, this.#config, this.lastDecision(t.id)) !== null && !spared(t))
        .map((seen) =>
          this.#update(seen.id, (current) =>
            spared(current) ? null : expiry(current, now, this.#config, this.lastDecision(current.id)),
          ),
        ),
    );
  }

  async #pass(): Promise<void> {
    for (const [id, { deviceId }] of this.#idleSince) {
      const task = this.#held.get(id)?.task;
      if (task === undefined || !idleHere(task, deviceId)) this.#idleSince.delete(id);
    }
    this.#syncIdle();
    await this.#stampIdle();
    await this.#settleEndings();
    await this.#markAbsent();
    this.#checkOut(this.#due());
    await this.#expire();
    await this.#markContinued();
    await this.#alertInput();
    await this.#escalate();
    await this.#closePasses();
    await this.#triggerDrain();
    await this.#triggerQuota();
    await this.#mintRepeats();
    // A check ticks again once its answer is settled, so a predecessor it settled releases or fails its dependents then.
    await this.#admit();
    // Again: a task admission just released may already be past its bound, and must not launch.
    await this.#expire();
    const ready = dispatchOrder(this.tasks().filter((t) => t.state === "ready" && !this.#dispatches.has(t.id)));
    // Reserve one at a time, so each sees the reservations before it in projected
    // usage and the session limit. The spawns are not awaited: one slow machine
    // must not hold every other placement, TTL and absence check behind its 90s
    // timeout.
    for (const seen of ready) {
      // A `runNow` may have placed it while an earlier reservation was awaited: its decision must not
      // be overwritten with this snapshot's, which nothing would clear while it runs.
      const task = this.task(seen.id);
      if (task?.state !== "ready" || this.#dispatches.has(task.id)) continue;
      const now = this.#now();
      // Held at placement, not admission (DESIGN.md "Not before"): no decision, no write; the spec says why it waits.
      if (task.spec.notBefore !== undefined && now < task.spec.notBefore) continue;
      const decision = this.#route(task, now);
      this.#decisions.set(task.id, decision);
      this.#tellTraitHeld(task, decision);
      if (decision.chosen === null) continue;
      // oxlint-disable-next-line no-await-in-loop -- each route must see the reservation before it
      await this.#reserve(task.id, task.spec, decision.chosen, decision, now);
    }
    // Lazily: a finished task an app is about to name in `deps` must outlive the refresh that tells us of it.
    await this.#pruneDue();
    await this.#leanFinished();
  }

  /**
   * Finished records written before a finished task was kept lean (`lean`), or
   * by an older leader, still hold a prompt or a full decision: rewrite them
   * lean, oldest first and at most `LEAN_PER_PASS` per pass, each its own
   * fenced CAS'd put. `#update` leans at the boundary, so handing back
   * `current` is enough. A write that did not land is reported by `#update`,
   * and the record stays as it was and is skipped until the next term
   * (`#leanFailed`). `StoreRevoked` propagates: the term is over. Not in
   * `takeover`: a throw there fails the takeover and blocks the term.
   */
  async #leanFinished(): Promise<void> {
    const stale = this.tasks()
      .filter((t) => lean(t) !== t && !this.#leanFailed.has(t.id))
      .toSorted((a, b) => a.createdAt - b.createdAt || codeUnitOrder(a.id, b.id))
      .slice(0, LEAN_PER_PASS);
    for (const task of stale) {
      // oxlint-disable-next-line no-await-in-loop -- one CAS'd write at a time
      const written = await this.#update(task.id, (current) => (lean(current) === current ? null : current));
      if (written === null) this.#leanFailed.add(task.id);
    }
  }

  /**
   * The automatic quota trigger (docs/scheduler.md, Successor, stage 3): a running task whose account has run
   * out (`exhaustion`: a judged window reads full, never a forecast) is passed on when it is `auto` and
   * routing would place its successor now, and otherwise alerted, once per window (`quotaDue`). An auto task
   * alerted for lack of room is stamped `waiting` and looked at again each tick (`recheck`): it is passed,
   * without a second alert, once routing would place its successor. A pass that cannot be offered (the task's
   * machine is offline or too old) is left alone and looked at again each tick. The pass is detached
   * (`#autoPasses`): it reads the PR head and waits on a push. One automatic pass at a time per slot its
   * successor would take (`#slotKeys`).
   */
  async #triggerQuota(): Promise<void> {
    const now = this.#now();
    const machines = this.#fleet.machines();
    const fleetQuota = this.#fleetQuota();
    const config = this.#config;
    const alerted: { readonly task: Task; readonly ex: Exhaustion; readonly due: "act" | "retry" }[] = [];
    const taken = new Set([...this.#autoTargets.values()].flat());
    for (const task of this.tasks()) {
      if (task.state !== "running") continue;
      if (this.#passInFlight.has(task.id) || this.#passing.has(task.id) || this.#stopping.has(task.id)) continue;
      if (this.#autoPasses.has(task.id)) continue;
      if ([...this.#drainPasses.values()].some((p) => p.taskId === task.id)) continue;
      const ex = exhaustion(task, machines, now, config, fleetQuota);
      const due = quotaDue(task, ex, now, config);
      if (ex === null || due === null) continue;
      const offered = passOffer(task, machines, true, true, true, true).ok;
      const auto = autonomyOf(task.spec) === "auto";
      // An auto task whose successor routing would not place now would strand it `ready`: it alerts like the rest.
      const target = offered && auto ? this.#successorTarget(task, ex.accountId, now) : null;
      if (target !== null) {
        const keys = this.#slotKeys(target, task.spec.agent);
        // Another pass is out for the same slot: judged again next tick, once routing counts its successor.
        if (keys.some((key) => taken.has(key))) continue;
        for (const key of keys) taken.add(key);
        this.#autoTargets.set(task.id, keys);
        const run = this.#autoPass(task.id, ex, now, due === "retry")
          .catch(this.#onError)
          .finally(() => {
            this.#autoPasses.delete(task.id);
            this.#autoTargets.delete(task.id);
          });
        this.#autoPasses.set(task.id, run);
        continue;
      }
      // Alerted once already, waiting for room: looked at again next tick, never alerted twice.
      if (due === "recheck") continue;
      // A pass that cannot be offered is looked at again each tick, but a retry that comes due without a pass
      // to run is the window's last word: it alerts, or the task would sit exhausted unannounced.
      if (due === "retry" || offered) alerted.push({ task, ex, due });
    }
    await Promise.all(
      alerted.map(async ({ task, ex, due }) => {
        // Written before the alert, as `#alertInput` does, so a new leader reading the stamp never repeats it.
        // An auto task is stamped `waiting`: it is passed on a later tick once routing would place its successor.
        const waiting = autonomyOf(task.spec) === "auto";
        const next = await this.#update(task.id, (c) =>
          quotaDue(c, ex, now, config) === null ? null : stampQuota(c, ex, now, false, waiting),
        );
        if (next?.quotaExhausted?.at !== now) return;
        // The spill alert of a dispatch onto this very window already told the owner it is full and spending:
        // a second push for the one event would only suggest undoing the spill routing chose. A retry that
        // gave up is a new event: the automatic pass failed, which the spill alert did not say.
        if (due === "act" && spillAlerted(next, ex, now, config)) {
          this.#log(`quota exhausted: task=${quote(task.id)} window=${quote(ex.window)} outcome=spill_alerted`);
          return;
        }
        this.#alertQuota(task.id, ex);
      }),
    );
  }

  /**
   * The drain's outside pass (docs/drain.md §4 step B; DESIGN.md, "Closing a machine"): each machine whose
   * whose drain has started (`drainStart`) has the tasks placed on it passed to a successor, one at a time, once `drainWaitMs`
   * has gone by (`drainDue`). Not gated on placement: the successor waits `ready` when no machine can take
   * it, which is what routing's `closed` filter says. Detached (`#drainPasses`), like the quota trigger's
   * passes. Named so it never reads as `drain()`, the test quiescence helper.
   */
  async #triggerDrain(): Promise<void> {
    const now = this.#now();
    const config = this.#config;
    const running = this.tasks()
      .filter((t) => t.state === "running" || t.state === "needs-input")
      .toSorted((a, b) => a.createdAt - b.createdAt || codeUnitOrder(a.id, b.id));
    for (const machine of this.#fleet.machines()) {
      const cl = closedAt(machine);
      if (cl === null || drainStart(machine) === null || this.#drainPasses.has(machine.deviceId)) continue;
      const task = running.find(
        (t) =>
          drainDue(t, machine, now, config) &&
          !this.#passInFlight.has(t.id) &&
          !this.#passing.has(t.id) &&
          !this.#stopping.has(t.id) &&
          !this.#autoPasses.has(t.id),
      );
      if (task === undefined) continue;
      const { deviceId } = machine;
      const run = this.#drainPass(task.id, deviceId, cl)
        .catch(this.#onError)
        .finally(() => {
          if (this.#drainPasses.get(deviceId)?.taskId === task.id) this.#drainPasses.delete(deviceId);
        });
      this.#drainPasses.set(deviceId, { taskId: task.id, run });
    }
  }

  /**
   * One drain pass. Write-ahead: the stamp is written before `pass`, so a new term does not repeat the
   * attempt within `drainRetryMs`. A refusal the pass returns before it creates anything goes into the
   * stamp (what clients show as stuck) and is retried after `drainRetryMs` while the machine stays closed;
   * a `conflict` that follows the successor's create writes `held` and is never retried for this close, or a
   * second successor would follow. `unrecorded` (the term ended mid-commit) cannot write anything, so the next
   * term retries it after `drainRetryMs`: the first successor is an orphan, as for any pass cut off there.
   */
  async #drainPass(id: string, deviceId: string, cl: number): Promise<void> {
    const now = this.#now();
    const config = this.#config;
    const written = await this.#update(id, (c) => {
      const machine = this.#fleet.machines().find((m) => m.deviceId === deviceId);
      return machine === undefined ? null : stampDrain(c, machine, now, config);
    });
    if (written?.drained?.tried !== now) return;
    let result: PassResult;
    let joinedBySession = (): boolean => false;
    try {
      const pass = this.pass(id, "drain");
      // Set synchronously by `pass`; read once it ends, since a session's pass may join in between.
      const info = this.#passInfo.get(id);
      if (info !== undefined) joinedBySession = (): boolean => info.joinedBySession;
      result = await pass;
    } catch (err) {
      this.#onError(err);
      return;
    }
    if (result.ok) {
      // The successor waits on the old task's `superseded`, which the pass has written: place it now, not in 30 s.
      // The machine is free for its next task from here, so that tick may start it.
      if (this.#drainPasses.get(deviceId)?.taskId === id) this.#drainPasses.delete(deviceId);
      await this.tick();
      return;
    }
    this.#log(`audit pass refused task=${quote(id)} trigger=drain outcome=${result.code}`);
    // Per attempt, not per task: an orphan from an earlier cut-off pass must not make a pre-create conflict `held`.
    const created = this.#reachedCreate.delete(id);
    // A session's own pass joined and re-runs after a pre-create refusal: a refusal stamped now would show the
    // task stuck until it lands, and if that one fails too the write-ahead stamp brings the retry round. After the
    // create nothing re-runs, so `held` is written either way: a retry would make a second successor.
    if (!created && joinedBySession()) return;
    const outcome = drainOutcome(result.code, created);
    if (outcome === null) return;
    await this.#update(id, (c) => stampDrainRefusal(c, cl, outcome));
  }

  #alertQuota(taskId: string, ex: Exhaustion, reason?: QuotaAlertReason, outcome?: string): void {
    const why = reason === undefined ? "" : ` reason=${reason}`;
    const out = outcome === undefined ? "" : ` outcome=${outcome}`;
    this.#alert({
      kind: "quota-exhausted",
      taskId,
      window: ex.window,
      ...(reason === undefined ? {} : { reason }),
      message: `quota exhausted: task=${quote(taskId)} window=${quote(ex.window)} spending=${ex.spending ? 1 : 0}${why}${out}`,
    });
  }

  /**
   * One automatic pass. Write-ahead: the window is stamped before `pass` is called, so a takeover mid-pass
   * never attempts again in the same window, and every outcome consumes the retry but the first refusal that
   * can pass, which re-stamps once with `retry`. Dirty and mismatched branches are a person's to fix: alerted
   * with the reason, as is a refusal waiting cannot clear, at once. A `needs_input`, `not_running` or
   * `conflict` outcome clears the stamp while the task is still running with no successor, so it is looked at
   * again (a `conflict` is a task that moved mid-push: answered, and running again, it would otherwise sit
   * exhausted unannounced for the rest of the window); `finished` and `not_found` leave it. A pass that
   * throws (the create or the PR read rejecting) counts as a refusal that can pass.
   */
  async #autoPass(id: string, ex: Exhaustion, now: number, isRetry: boolean): Promise<void> {
    const config = this.#config;
    // A retry's reading is newer than the limit: the stamp keeps the first attempt's `since` (`stampQuota`).
    const first = isRetry ? this.task(id)?.quotaExhausted?.since : undefined;
    const since = first === undefined ? ex.since : Math.min(ex.since, first);
    const written = await this.#update(id, (c) =>
      quotaDue(c, ex, now, config) === null ? null : stampQuota(c, ex, now, false),
    );
    if (written?.quotaExhausted?.at !== now) return;
    let result: PassResult | undefined;
    try {
      result = await this.pass(id, "quota", undefined, since);
    } catch (err) {
      this.#onError(err);
    }
    if (result === undefined) {
      // A throw after the commit point (closing, settling) is reported to `onError` already: the task was passed.
      if (this.task(id)?.successor !== undefined) return;
      await this.#autoRefused(id, ex, now, isRetry, "error");
      return;
    }
    if (result.ok) {
      // The successor waits on the old task's `superseded`, which the pass has written: place it now, not in 30 s.
      await this.tick();
      return;
    }
    switch (result.code) {
      case "dirty_worktree":
        this.#alertQuota(id, ex, "dirty", result.code);
        break;
      case "branch_mismatch":
        this.#alertQuota(id, ex, "branch", result.code);
        break;
      case "finished":
      case "not_found":
        break;
      case "needs_input":
      case "not_running":
      case "conflict":
        // A conflict after the successor's create leaves an orphan that admission fails `pass_abandoned`: the
        // stamp stays, or the next attempt would create a second successor, and the owner is told it was not passed.
        if (this.tasks().some((t) => t.spec.succeeds?.task === id)) {
          this.#alertQuota(id, ex, undefined, result.code);
          return;
        }
        await this.#update(id, (c) => {
          if (c.quotaExhausted?.at !== now || FINISHED.includes(c.state) || c.successor !== undefined) return null;
          const { quotaExhausted: _stamp, ...rest } = c;
          return rest;
        });
        break;
      case "not_launched":
      case "detached_head":
      case "default_branch":
      case "push_rejected":
      case "pr_not_open":
      case "account_unknown":
      case "here":
        this.#log(`audit pass refused task=${quote(id)} trigger=quota outcome=${result.code}`);
        this.#alertQuota(id, ex, "refused", result.code);
        break;
      default:
        await this.#autoRefused(id, ex, now, isRetry, result.code);
    }
  }

  /** A refusal that may pass on a later try: re-stamped once with `retry`, alerted when that was the retry. */
  async #autoRefused(id: string, ex: Exhaustion, now: number, isRetry: boolean, outcome: string): Promise<void> {
    this.#log(`audit pass refused task=${quote(id)} trigger=quota outcome=${outcome}`);
    if (isRetry) {
      this.#alertQuota(id, ex, undefined, outcome);
      return;
    }
    await this.#update(id, (c) => (c.quotaExhausted?.at === now ? stampQuota(c, ex, this.#now(), true) : null));
  }

  /** An alert is a side channel: a host that throws must not strand a reservation or end a pass. */
  #alert(alert: SchedulerAlert): void {
    try {
      this.#onAlert(alert);
    } catch (err) {
      this.#onError(err);
    }
  }

  /** A decision and what was told of its task's held traits go together: a re-decided task tells again. */
  #forgetDecision(id: string): void {
    this.#decisions.delete(id);
    this.#traitHeld.delete(id);
  }

  /** Once per task and trait: the first pass whose decision shows the trait holding it (`traitsHolding`). */
  #tellTraitHeld(task: Task, decision: Decision): void {
    const requires = task.spec.requires ?? [];
    if (requires.length === 0) return;
    for (const { trait, why } of traitsHolding(decision, requires)) {
      const told = this.#traitHeld.get(task.id) ?? new Set<string>();
      if (told.has(trait)) continue;
      this.#traitHeld.set(task.id, told.add(trait));
      try {
        this.#onTraitHeld(task.id, trait, why);
      } catch (err) {
        this.#onError(err);
      }
    }
  }

  /**
   * An `awaiting-merge` task's `continuedBy` follows its chain (`continuedChange`): written here, before
   * `#alertInput`, so a continuation that just landed has cleared its stamp by the next poll's reading.
   */
  async #markContinued(): Promise<void> {
    const all = this.tasks();
    await Promise.all(
      all
        .filter((t) => continuedChange(t, all) !== null)
        .map((seen) => this.#update(seen.id, (current) => continuedChange(current, this.tasks()))),
    );
  }

  /**
   * A task waiting for input past `needsInputAlertMs` is marked `inputAlerted` —
   * one write per stay — and alerted once that write lands, so a new leader
   * reading the record never alerts it again. Before `#escalate`: a stay past
   * both is one alert, the escalation's.
   */
  async #alertInput(): Promise<void> {
    const now = this.#now();
    const { needsInputAlertMs: after, needsInputEscalateMs: escalateAfter } = this.#config;
    await Promise.all(
      this.tasks()
        .filter((t) => inputAlert(t, now, after, escalateAfter) !== null)
        .map(async (seen) => {
          const next = await this.#update(seen.id, (current) => inputAlert(current, now, after, escalateAfter));
          if (next?.inputAlerted !== true || next.needsInputSince === undefined) return;
          const minutes = Math.round((now - next.needsInputSince) / 60_000);
          this.#alert({
            kind: "needs-input",
            taskId: next.id,
            since: next.needsInputSince,
            escalated: false,
            message: `needs input: task=${quote(next.id)} waiting ${minutes} min`,
          });
        }),
    );
  }

  /**
   * A task waiting for input past `needsInputEscalateMs` is marked `escalated`
   * — one write per stay — and alerted once that write lands, so a new leader
   * reading the record never alerts it again.
   */
  async #escalate(): Promise<void> {
    const now = this.#now();
    const after = this.#config.needsInputEscalateMs;
    await Promise.all(
      this.tasks()
        .filter((t) => escalation(t, now, after) !== null)
        .map(async (seen) => {
          const next = await this.#update(seen.id, (current) => escalation(current, now, after));
          if (next?.escalated !== true || next.needsInputSince === undefined) return;
          const minutes = Math.round((now - next.needsInputSince) / 60_000);
          this.#alert({
            kind: "needs-input",
            taskId: next.id,
            since: next.needsInputSince,
            escalated: true,
            message: `needs input: task=${quote(next.id)} waiting ${minutes} min — escalated, its slot kept`,
          });
        }),
    );
  }

  /**
   * Gated, not unconditional: a create naming a finished task may be in flight
   * at any pass, and pruning only past `pruneAt` narrows that race (it does not
   * close it).
   */
  async #pruneDue(): Promise<void> {
    if (this.#held.size + this.#unreadable.size >= this.#config.pruneAt) await this.prune();
  }

  /**
   * Reserves a `ready` task where `decision` chose and sends its spawn: the
   * task as reserved, or null when it moved since it was routed (a cancel, or
   * another reservation) and keeps what it moved to. An `amend` landed since
   * (`routed` differs) declines too: the decision was made for the old spec
   * (a model, or a `/skill` in the prompt), and the next pass routes the new one.
   */
  async #reserve(
    id: string,
    routed: TaskSpec,
    chosen: NonNullable<Decision["chosen"]>,
    decision: Decision,
    now: number,
  ): Promise<Task | null> {
    const reservation: Reservation = { ...chosen, expiresAt: now + this.#config.reservationTtlMs };
    // Tags never route (DESIGN.md, "Tags and session identity"): a label set while the decision was in flight must not decline the reservation.
    const reserved = await this.#update(id, (current) =>
      current.state === "ready" && isDeepStrictEqual(withoutTaskTags(current.spec), withoutTaskTags(routed))
        ? advance(current, "reserved", { reservation, decision, reservedAt: now })
        : null,
    );
    if (reserved === null) return null;
    this.#forgetDecision(id);
    this.#launch(reserved, reservation, decision);
    return reserved;
  }

  /**
   * Admission (`admission`): each `queued` or `blocked` task to where its edges
   * put it. Computed over one snapshot, so a cascade lands whole; each write
   * re-checks that its task is still waiting where it was.
   */
  async #admit(): Promise<void> {
    const stalled = new Set<string>();
    const moves = admission(this.tasks(), new Set(this.#unreadable.keys()), this.#now(), (id) => {
      stalled.add(id);
      if (this.#stalled.has(id)) return;
      this.#stalled.add(id);
      this.#log(`dependency chain unreadable task=${quote(id)}`);
    });
    // Only a chain still unreadable stays noted: a pruned task leaves it, and a later stall is logged again.
    for (const id of this.#stalled) if (!stalled.has(id)) this.#stalled.delete(id);
    const byId = new Map(this.tasks().map((t) => [t.id, t]));
    await Promise.all(
      [...moves].map(([id, move]) =>
        this.#update(id, (current) => {
          if ((current.state !== "queued" && current.state !== "blocked") || current.state === move.state) return null;
          // The first write out of `queued` takes the predecessor's `owner.*`, but only for the record as the client
          // created it (store version 1): an amend while it waited (a label set and cleared leaves no key to show it)
          // is the owner's word, and a blocked task moving on takes none either.
          const untouched = this.#held.get(id)?.version === 1;
          const chained = current.state === "queued" && untouched ? chainOwnerTags(current, byId) : null;
          const from = chained === null ? current : { ...current, spec: chained };
          if (move.state === "failed") {
            if (move.failure.code === "repeat_limit") {
              this.#tellRepeat({ op: "refused", task: id, series: seriesOf(from), reason: "limit" });
            }
            return advance(from, move.state, { failure: move.failure });
          }
          // A successor whose predecessor merged while it waited: its work is done, and nothing was placed.
          if (move.state === "done") return advance(from, move.state, { doneBy: move.doneBy });
          return advance(from, move.state);
        }),
      ),
    );
  }

  #launch(task: Task, at: Reservation, decision: Decision): void {
    const run = this.#dispatch(task, at, decision)
      .catch(this.#onError)
      .finally(() => this.#dispatches.delete(task.id));
    this.#dispatches.set(task.id, run);
  }

  async #dispatch(task: Task, at: Reservation, decision: Decision): Promise<void> {
    const { spec } = task;
    // Read now, not at routing: a predecessor's merge or push in between changes the base, never the target,
    // since routing filtered every daemon that cannot stack by the spec alone (`base_unsupported`).
    const stack = stackOf(task, new Map(this.tasks().map((t) => [t.id, t])));
    // Only to a daemon that reads it: an older one ignores the field anyway, and a tag is display text.
    const ref = this.#fleet
      .machines()
      .find((m) => m.deviceId === at.deviceId)
      ?.capabilities?.includes(CAPABILITIES.taskTags)
      ? taskRef(spec.tags)
      : undefined;
    const reply = await this.#fleet.spawn(at.deviceId, {
      repo: at.clone,
      mode: spec.mode,
      ...(spec.prompt === undefined ? {} : { prompt: spec.prompt }),
      ...(spec.title === undefined ? {} : { title: spec.title }),
      ...(spec.model === undefined ? {} : { model: spec.model }),
      ...(spec.effort === undefined ? {} : { effort: spec.effort }),
      ...(spec.plan === undefined ? {} : { plan: spec.plan }),
      ...(spec.autonomy === undefined ? {} : { autonomy: spec.autonomy }),
      ...(spec.continues === undefined ? {} : { continues: spec.continues.task }),
      ...(spec.attachments === undefined ? {} : { attachments: spec.attachments }),
      ...(stack.on === "branch" ? { baseBranch: stack.branch } : {}),
      ...(stack.on === "nothing" ? { noBase: true } : {}),
      // A successor holds its predecessor's PR (`#runPass`); its daemon notes it so the session may hand it off.
      // Never under `until: "reported"`: a hand-off leaves no session to report, so the task would sit
      // awaiting-merge until `merge_expired`; withholding it keeps the daemon's `prless` refusal.
      ...(spec.succeeds === undefined || task.prUrl === undefined || spec.until === "reported"
        ? {}
        : { inheritedPr: task.prUrl }),
      ...(ref === undefined ? {} : { ref }),
      // Routing placed it only on a machine advertising `codex` (`agent_unsupported`): an older daemon would start Claude.
      ...(spec.agent === undefined ? {} : { agent: spec.agent }),
      ...(spec.agent === "codex" && spec.until === "reported" ? { requireReportTool: true } : {}),
      client: SCHEDULER_CLIENT,
      // This leader routes a `machine_closed` refusal again; an older one would fail the task.
      routesClosed: true,
      taskId: task.id,
    });
    // Only a confirmed spawn spent anything: a refused one must not alert or burn the window's one alert.
    // Before the awaits: `on` remembers the window at once, so two dispatches of one pass cannot both alert.
    const spill = reply.ok
      ? this.#spills.on(task.id, decision, this.#fleet.machines(), this.#now(), this.#fleetQuota(), spec.agent)
      : null;
    // An event may have resolved it while the spawn was out; a verdict answers only its own reservation.
    await this.#update(task.id, (current) =>
      holds(current, at) ? verdict(current, at, reply, stackRecord(stack)) : null,
    );
    if (reply.ok && spec.continues !== undefined) await this.#continued(spec.continues.task, at.deviceId);
    if (spill === null) return;
    // Its own write, not part of the verdict: that one declines when a session event moved the task
    // first, which is the usual order (the reply waits for the pane's title, a hook need not).
    // A stamp lost to a refused write costs at most one repeat under a later leader.
    await this.#update(task.id, (current) => stamped(current, at, spill.stamp));
    this.#alert(spill.alert);
  }

  /**
   * A continuation of `id` started on `deviceId`: the daemon runs one only once no pane carries `id`
   * (`continueLocked`), so a predecessor still read as placed there — one its machine stopped listing
   * without saying how it ended, or a lost one — is gone, and settles as `ended` does with that cause.
   */
  async #continued(id: string, deviceId: string): Promise<void> {
    await this.#update(id, (current) =>
      PLACED.includes(current.state) && current.assignment?.deviceId === deviceId
        ? settledEnd(current, undefined, {}, GONE_CONTINUED)
        : null,
    );
  }

  /**
   * A placed task on a machine that stops answering is never routed again: its
   * session may be alive on a machine that only sleeps, and a second dispatch
   * would be its twin. Absent past `lostAfterMs` it is `lost`, so the record
   * says so instead of reading `running` forever; once its machine is
   * connected again, that machine's `sessions` settles it (`#due`).
   */
  async #markAbsent(): Promise<void> {
    const now = this.#now();
    const connected = this.#connectedIds();
    const placed = this.tasks().filter((t) => PLACED.includes(t.state) && t.assignment !== undefined);
    const devices = new Set(
      this.tasks()
        .filter((t) => PLACED.includes(t.state) || t.state === "awaiting-merge")
        .flatMap((t) => t.assignment?.deviceId ?? []),
    );
    for (const deviceId of [...this.#absentSince.keys()]) {
      if (devices.has(deviceId) && connected.has(deviceId)) this.#returned.add(deviceId);
      if (!devices.has(deviceId) || connected.has(deviceId)) this.#absentSince.delete(deviceId);
    }
    for (const deviceId of devices) {
      if (!connected.has(deviceId) && !this.#absentSince.has(deviceId)) this.#absentSince.set(deviceId, now);
    }
    await Promise.all(
      placed.map(async (task) => {
        const deviceId = task.assignment?.deviceId ?? "";
        const since = this.#absentSince.get(deviceId);
        if (task.state === "lost" || since === undefined || now - since < this.#config.lostAfterMs) return;
        // Its session ended, and only its exit was awaited: `lost` would fail dependents at `lost_expired` for a session that is over.
        const settling = this.#ending.has(task.id);
        // Before the write, so a settle held for a cancel (`#yieldToCancel`) notes it again.
        if (settling) this.#clearEnding(task.id);
        await this.#update(task.id, (current) => {
          if (current.state === "lost" || !PLACED.includes(current.state)) return null;
          if (current.assignment?.deviceId !== deviceId) return null;
          if (!settling) return advance(current, "lost", { absentSince: since });
          return this.#yieldToCancel(current, settledEnd(current, undefined));
        });
      }),
    );
  }

  /**
   * A task whose `ended` waited on its exit past `endingTimeoutMs` settles as
   * the event would have without one (`ended`): a claude still alive after its
   * SessionEnd hook is no failure to read, and must not hold its slot for good.
   */
  async #settleEndings(): Promise<void> {
    const now = this.#now();
    const due = [...this.#ending].filter(
      ([id, at]) => now - at >= this.#config.endingTimeoutMs && !this.#awaited(id, at),
    );
    await Promise.all(
      due.map(async ([id]) => {
        this.#clearEnding(id);
        await this.#update(id, (current) =>
          PLACED.includes(current.state) ? this.#yieldToCancel(current, settledEnd(current, undefined)) : null,
        );
      }),
    );
  }

  /**
   * Whether a deadline-past `#ending` task still waits for its machine: a
   * check out may carry the exit (a late answer would be dropped once the
   * task settled), and so may the next one, until a read begun after the
   * deadline has listed the session. A disconnected machine answers nothing
   * (`#due` skips it), so the deadline alone settles its task.
   */
  #awaited(id: string, deferredAt: number): boolean {
    const task = this.#held.get(id)?.task;
    const deviceId = task === undefined ? undefined : deviceOf(task);
    if (deviceId === undefined || !this.#connected(deviceId)) return false;
    if (this.#checks.has(deviceId)) return true;
    return (this.#listedAt.get(deviceId) ?? -Infinity) < deferredAt + this.#config.endingTimeoutMs;
  }

  /**
   * What this pass checks against `sessions`: a reservation past its TTL whose
   * spawn is no longer out (one still out may yet land, and its verdict is
   * the better answer); a `lost` task whose machine is back; every placed or
   * `awaiting-merge` task on a machine back from an absence, whose
   * `branch-state`s went nowhere meanwhile; and, once per `sweepIntervalMs`,
   * every running or `awaiting-merge` task on a connected machine — the only
   * way a task whose `ended` or `merged` event was lost ever finishes; and
   * every pass, a task whose `ended` waits on its exit (`#ending`). None on
   * a machine whose check is still out, or that went unanswered since the last
   * sweep (`#quiet`); a machine skipped keeps its return for the pass that asks it.
   */
  #due(): readonly Task[] {
    const now = this.#now();
    const connected = this.#connectedIds();
    const sweep = now - this.#sweptAt >= this.#config.sweepIntervalMs;
    if (sweep) {
      this.#sweptAt = now;
      this.#quiet.clear();
    }
    // Dropped the moment it differs, so a machine that leaves and comes back between two checks is asked.
    for (const [deviceId, was] of this.#quiet) if (was !== connected.has(deviceId)) this.#quiet.delete(deviceId);
    const skipped = (deviceId: string): boolean => this.#checks.has(deviceId) || this.#quiet.has(deviceId);
    const returned = this.#returned;
    this.#returned = new Set([...returned].filter(skipped));
    for (const id of this.#ending.keys()) {
      const task = this.#held.get(id)?.task;
      if (task === undefined || !PLACED.includes(task.state)) this.#clearEnding(id);
    }
    for (const id of this.#unlistedSince.keys()) {
      const state = this.#held.get(id)?.task.state;
      if (state === undefined || !PLACED.includes(state)) this.#unlistedSince.delete(id);
    }
    return this.tasks().filter((t) => {
      const deviceId = deviceOf(t);
      if (!answerable(t) || deviceId === undefined || skipped(deviceId)) return false;
      if (t.state === "reserved") {
        return t.reservation !== undefined && t.reservation.expiresAt <= now && !this.#dispatches.has(t.id);
      }
      if (!connected.has(deviceId)) return false;
      return t.state === "lost" || sweep || returned.has(deviceId) || this.#ending.has(t.id);
    });
  }

  /** Every machine's check at once, awaited: takeover's, before the term's first pass. */
  async #check(tasks: readonly Task[]): Promise<void> {
    await Promise.all([...byDevice(tasks)].map(([deviceId, mine]) => this.#checkDevice(deviceId, mine)));
  }

  /**
   * A pass's checks, not awaited: one slow `sessions` must not hold every
   * admission and dispatch behind it. Each ticks again once its answer is
   * settled, while still counted out, so that tick asks the machine nothing.
   */
  #checkOut(tasks: readonly Task[]): void {
    for (const [deviceId, mine] of byDevice(tasks)) {
      const run = this.#checkDevice(deviceId, mine)
        .then(() => this.tick())
        .catch(this.#onError)
        .finally(() => this.#checks.delete(deviceId));
      this.#checks.set(deviceId, run);
    }
  }

  /**
   * One `sessions` to a machine, then each of its tasks settled from the answer
   * (`settle`) — unless it moved while the call was out, since an answer read
   * before an event landed could undo it.
   */
  async #checkDevice(deviceId: string, tasks: readonly Task[]): Promise<void> {
    const asked = this.#now();
    const reply = await this.#fleet.sessions(deviceId);
    if (reply.ok) this.#listedAt.set(deviceId, asked);
    this.#heard(deviceId, reply);
    await Promise.all(
      tasks.map((seen) => {
        const unlistedSince = this.#unlisted(seen, reply, asked);
        return this.#update(seen.id, (current) =>
          asSeen(current, seen)
            ? this.#yieldToCancel(
                current,
                settle(current, reply, {
                  now: this.#now(),
                  connected: this.#connected(deviceId),
                  unansweredSince: this.#unansweredSince.get(deviceId),
                  reservationTtlMs: this.#config.reservationTtlMs,
                  lostAfterMs: this.#config.lostAfterMs,
                  unlistedSince,
                  unknownEndGraceMs: this.#config.unknownEndGraceMs,
                }),
              )
            : null,
        );
      }),
    );
  }

  /** Since when `task` has gone unlisted by its machine's answered checks (`#unlistedSince`), updated from `reply`. */
  #unlisted(task: Task, reply: TaskSessionsReply, asked: number): number | undefined {
    if (!reply.ok) return this.#unlistedSince.get(task.id);
    if (!PLACED.includes(task.state) || reply.sessions.some((s) => s.taskId === task.id)) {
      this.#unlistedSince.delete(task.id);
      return undefined;
    }
    const since = this.#unlistedSince.get(task.id) ?? asked;
    this.#unlistedSince.set(task.id, since);
    return since;
  }

  /** What a `sessions` answer says of its machine: since when it has failed (`#unansweredSince`), and whether to stop asking (`#quiet`). */
  #heard(deviceId: string, reply: TaskSessionsReply): void {
    if (reply.ok) {
      this.#unansweredSince.delete(deviceId);
      this.#quiet.delete(deviceId);
      return;
    }
    if (!this.#unansweredSince.has(deviceId)) this.#unansweredSince.set(deviceId, this.#now());
    if (reply.code === UNREACHABLE) this.#quiet.set(deviceId, this.#connected(deviceId));
  }

  #connectedIds(): ReadonlySet<string> {
    return new Set(
      this.#fleet
        .machines()
        .filter((m) => m.connected)
        .map((m) => m.deviceId),
    );
  }

  /** Runs `step` after every earlier step for the same task has finished, failed or not. */
  #serial<T>(id: string, step: () => Promise<T>): Promise<T> {
    const turn = (this.#chains.get(id) ?? Promise.resolve()).then(step);
    const tail = turn.then(
      () => undefined,
      () => undefined,
    );
    this.#chains.set(id, tail);
    void tail.then(() => {
      if (this.#chains.get(id) === tail) this.#chains.delete(id);
    });
    return turn;
  }

  /**
   * The one way a held task is written. Serialized per task, with `change`
   * computed from the copy held when its turn comes, so two writers never race
   * one version: an `ended` event landing while a verdict's write is out
   * applies after it, to what it wrote. A version conflict is a write this
   * process did not make — a term that ended without hearing it had, or a
   * create racing its own — so the held copy is refreshed from the store and
   * `change` applied again to what it finds. A lost reply (`indeterminate`) is
   * read the same way, except that the one version after ours is ours. A record
   * past the store's bound is written again with its decision cut to the
   * winner, never the task cut. An idle clock (`#idleSince`) ends on any write
   * into or out of `running`, and its release stamp with it (`idleBound`). The needs-input clock (`inputClock`) rides
   * whatever state a write lands, so no path can enter or leave `needs-input`
   * without it, and the merge clock (`endClock`) rides entering `awaiting-merge` the same way.
   * A forge reading (`pr`) is dropped when the write moves `prUrl` (`prBound`).
   * A finished task is kept lean on the same write (`lean`), so none reaches
   * the store with a prompt or the losers of its decision. Null when `change` declines (it returns null
   * for a task no longer in the state it acts on), the task is gone or
   * unreadable, the store refused the write, or the conflicts outlast
   * `WRITE_ATTEMPTS`. `StoreRevoked` is not caught: the term is over.
   */
  #update(
    id: string,
    change: (task: Task) => Task | null,
    onRefused?: (code: StoreWriteFailure) => void,
  ): Promise<Task | null> {
    return this.#serial(id, async () => {
      let trim = false;
      for (let attempt = 0; attempt < WRITE_ATTEMPTS; attempt += 1) {
        const held = this.#held.get(id);
        if (held === undefined) return null;
        const asked = change(held.task);
        if (asked === null) return null;
        const now = this.#now();
        // Before `lean`: a run stamped for its next run keeps its prompt until the link (`forgetPrompt`).
        const proposed = repeatStamp(held.task, asked, now);
        const changed = lean(
          endClock(held.task, inputClock(idleBound(held.task, prBound(held.task, proposed)), now), now),
        );
        const next = trim ? trimmed(changed) : changed;
        // oxlint-disable-next-line no-await-in-loop -- each attempt follows the refresh before it
        const write = await this.#store.put(id, held.version, next);
        if (write.ok) {
          this.#held.set(id, { version: write.version, task: next });
          // A stay at the prompt ends with `running`: one back from `lost` starts its grace over. Its stamp went in `idleBound`.
          if (held.task.state !== "running" || next.state !== "running") this.#idleSince.delete(id);
          this.#noteSuccessor(held.task, next);
          this.#noteRepeatEnd(held.task, next);
          return next;
        }
        // Only a cut that changes the record is worth the second write: the same bytes would be refused again.
        if (write.code === "too_large" && !trim && trimmed(changed) !== changed) {
          trim = true;
          continue;
        }
        if (write.code !== "version_conflict" && write.code !== "indeterminate") {
          this.#refused(id, "put", write);
          onRefused?.(write.code);
          return null;
        }
        // oxlint-disable-next-line no-await-in-loop -- as above
        const fresh = await this.#store.get(id);
        this.#held.delete(id);
        if (fresh === null) return null;
        // Every overwrite of a task is the leader's, so the one version after ours, after a
        // lost reply, is our write — adopted as written, or the change would decline itself.
        if (write.code === "indeterminate" && fresh.body !== undefined && fresh.version === held.version + 1) {
          this.#held.set(id, { version: fresh.version, task: next });
          if (held.task.state !== "running" || next.state !== "running") this.#idleSince.delete(id);
          this.#noteSuccessor(held.task, next);
          this.#noteRepeatEnd(held.task, next);
          return next;
        }
        this.#keep(fresh);
        if (fresh.body === undefined) return null;
      }
      return null;
    });
  }

  /**
   * The two measures a successor gives (DESIGN.md, "Passing to a successor"): how long it waited for a
   * session of its own, and how it ended. Ids and states only.
   */
  #noteSuccessor(before: Task, after: Task): void {
    if (after.spec.succeeds === undefined) return;
    // A successor may land straight in `needs-input`: its first event is that one.
    if (before.state === "reserved" && (after.state === "running" || after.state === "needs-input")) {
      // A quota pass counts from the reading that said the account was out; any other from the successor's creation.
      const since = after.spec.succeeds.since;
      const from = since === undefined ? "created" : "since";
      this.#log(
        `successor placed task=${quote(after.id)} after=${Math.max(0, this.#now() - (since ?? after.createdAt))} from=${from}`,
      );
      return;
    }
    if (FINISHED.includes(before.state) || !FINISHED.includes(after.state)) return;
    const by = after.doneBy === undefined ? "" : ` doneBy=${after.doneBy}`;
    const why = after.failure === undefined ? "" : ` failure=${quote(after.failure.code)}`;
    this.#log(`successor settled task=${quote(after.id)} state=${after.state}${by}${why}`);
  }

  /** A series' end, audited once: on the write that set `repeatEnd`. */
  #noteRepeatEnd(before: Task, after: Task): void {
    if (after.repeatEnd === undefined || before.repeatEnd === after.repeatEnd) return;
    this.#tellRepeat({ op: "ended", task: after.id, series: seriesOf(after), reason: after.repeatEnd });
  }

  #tellRepeat(event: RepeatEvent): void {
    try {
      this.#onRepeat(event);
    } catch (err) {
      this.#onError(err);
    }
  }

  /**
   * The mint's create and link (DESIGN.md, Scheduler, "Repeating tasks"), for every finished run stamped
   * `repeatNext` with no `task` yet: the stamp's own write, a takeover's resume and a create a pass left unsure all
   * meet here, under the same id, so a second create meets the first. A record found at the id that is not this
   * series' next run (`isSeriesRun`), or one unreadable, ends the series `collision` and is never overwritten; a
   * create refused, or unanswered and not seen on a read-back, is tried again next pass. The link is written only
   * after the run is held, as `successor` is.
   */
  async #mintRepeats(): Promise<void> {
    const create = this.#create;
    if (create === undefined) return;
    const due = this.tasks().filter(
      (t) => t.repeatNext !== undefined && t.repeatNext.task === undefined && !this.#minting.has(t.id),
    );
    for (const run of due) {
      this.#minting.add(run.id);
      try {
        // oxlint-disable-next-line no-await-in-loop -- one create at a time: each is a relay round trip
        await this.#mint(create, run);
      } finally {
        this.#minting.delete(run.id);
      }
    }
  }

  async #mint(create: (task: Task) => Promise<TaskCreateResult>, run: Task): Promise<void> {
    const slot = run.repeatNext?.slot;
    if (slot === undefined) return;
    const id = repeatRunIdOf(run, slot);
    const series = seriesOf(run);
    if (this.task(id) === undefined && !this.#unreadable.has(id)) {
      const made = await create(queuedTask(repeatRunSpec(run, slot, SCHEDULER_CLIENT), this.#now(), id));
      try {
        // Held now, not at the store's nudge, and read back after an unanswered create: only a record seen counts.
        await this.refresh(id);
      } catch (err) {
        if (err instanceof StoreRevoked) throw err;
        return;
      }
      if (!made.ok && this.task(id) === undefined && !this.#unreadable.has(id)) {
        if (made.unconfirmed !== true && !this.#mintRefused.has(id)) {
          this.#mintRefused.add(id);
          this.#tellRepeat({ op: "refused", task: id, series, reason: "create_failed" });
        }
        return;
      }
      // An `ok` the read did not see (a store that answered before it held it) waits for the next pass's look.
      if (this.task(id) === undefined && !this.#unreadable.has(id)) return;
    }
    const found = this.task(id);
    const ours = found !== undefined && isSeriesRun(found, run);
    const linked = await this.#update(run.id, (current) => {
      if (current.repeatNext?.slot !== slot || current.repeatNext.task !== undefined) return null;
      if (ours) return { ...current, repeatNext: { slot, task: id } };
      const { repeatNext: _next, ...rest } = current;
      return { ...rest, repeatEnd: "collision" };
    });
    this.#mintRefused.delete(id);
    if (linked !== null && ours) this.#tellRepeat({ op: "minted", task: id, series });
  }

  /** A record as read: held when it opened, set aside with its reason when it did not. */
  #keep(entry: StoreEntry): void {
    if (entry.body === undefined) {
      this.#unreadable.set(entry.id, entry);
      this.#forgetDecision(entry.id);
      return;
    }
    this.#unreadable.delete(entry.id);
    this.#held.set(entry.id, { version: entry.version, task: entry.body });
  }

  /** A write the store refused outright: no race to retry, so it is a fault for the host to see. */
  #refused(id: string, op: string, write: Extract<StoreWrite, { readonly ok: false }>): void {
    this.#onError(new Error(`store refused ${op} of task ${id}: ${write.code}`));
  }
}

/**
 * The amended task with its series' mark: clearing `repeat` stamps `repeatEnd: "cleared"` on the task (B1: the run
 * goes on, nothing follows it); a new rule takes back an earlier clear.
 */
function withRepeatAmend(task: Task, repeat: AmendRequest["repeat"]): Task {
  if (repeat === undefined) return task;
  const { repeatEnd: _end, ...rest } = task;
  return repeat === null ? { ...rest, repeatEnd: "cleared" } : rest;
}

/**
 * `task` carrying the spill stamp of the dispatch `at` made, while it is still that dispatch's: still
 * reserved under it, or placed on its machine (a session event got there before the reply). Null for a
 * task that has moved on (cancelled, re-dispatched elsewhere), for one already stamped, and for a stamp
 * the record's reader would refuse (an over-long account id or label): that would void the whole task, so
 * the window goes unstamped, which costs a later term one repeat.
 */
function stamped(task: Task, at: Reservation, stamp: SpillStamp): Task | null {
  if (parseSpillStamp(stamp) === null) return null;
  const mine = holds(task, at) || (PLACED.includes(task.state) && task.assignment?.deviceId === at.deviceId);
  const held = task.spillAlert;
  const same =
    held?.accountId === stamp.accountId &&
    held.window === stamp.window &&
    held.reset === stamp.reset &&
    held.spending === stamp.spending;
  if (!mine || same) return null;
  return { ...task, spillAlert: stamp };
}

/** A passed task whose session is still to close: it carries `successor` and has not settled `superseded`. */
function passCarried(task: Task): boolean {
  return (
    task.successor !== undefined && (task.state === "running" || task.state === "needs-input" || task.state === "lost")
  );
}

/**
 * A `push-branch` that did not push, as a pass's refusal. Anything the leader did not ask for or
 * cannot act on (`no_upstream` is the session's own path's alone; `invalid_request` and the transport
 * codes mean the daemon did not take the request) is `push_failed`: the machine may or may not have pushed.
 */
function passPushFailure(code: string): PassFailure {
  switch (code) {
    case "not_launched":
    case "detached_head":
    case "default_branch":
    case "dirty_worktree":
    case "branch_mismatch":
    case "push_rejected":
    case "repo_unknown":
    case "branch_ambiguous":
    case "too_many_branches":
      return { ok: false, code };
    default:
      return { ok: false, code: "push_failed" };
  }
}

/** Whether an idle clock started on `deviceId` still speaks for `task`: running there, as it was. */
function idleHere(task: Task, deviceId: string): boolean {
  return task.state === "running" && task.assignment?.deviceId === deviceId;
}

/**
 * Whether a session event ends `task`'s idle stay: any state but `idle` from its own machine, or
 * any from a sender naming none. Another machine's event touches nothing, or any machine could
 * hold a slot by resetting the clock. The one rule for the clock (`#idleClock`) and its stamp.
 */
function stopsIdle(task: Task, state: SessionState, from: SessionSource | undefined): boolean {
  if (from !== undefined && task.assignment?.deviceId !== from.deviceId) return false;
  return state !== "idle" || from === undefined || task.state !== "running";
}

/** An event's change without the release stamp its event ended: a write of its own when the event moves nothing. */
function idleEnded(task: Task, change: Task | null, state: SessionState, from: SessionSource | undefined): Task | null {
  if (task.idleRelease === undefined || !stopsIdle(task, state, from)) return change;
  const { idleRelease: _stamp, ...rest } = change ?? task;
  return rest;
}

/** A write into or out of `running` ends the idle stay, so it drops the stay's release stamp. */
function idleBound(before: Task, after: Task): Task {
  if (after.idleRelease === undefined || (before.state === "running" && after.state === "running")) return after;
  const { idleRelease: _stamp, ...rest } = after;
  return rest;
}

/** At most `DECISION_MAX_CANDIDATES`, cut from the end — the rejected trail — and counted in `trimmed`. */
function capped(decision: Decision): Decision {
  const over = decision.candidates.length - DECISION_MAX_CANDIDATES;
  if (over <= 0) return decision;
  return {
    ...decision,
    candidates: decision.candidates.slice(0, DECISION_MAX_CANDIDATES),
    trimmed: (decision.trimmed ?? 0) + over,
  };
}

/**
 * A finished task as it is kept: no prompt (`forgetPrompt`), and its decision
 * cut to the winner (`trimmed`) — nothing re-routes it, and the losers of a
 * large fleet's decision would otherwise ride every listing and re-seal until
 * it is pruned. Returns `task` itself when there is nothing to drop.
 */
function lean(task: Task): Task {
  if (!FINISHED.includes(task.state)) return task;
  return trimmed(forgetPrompt(task));
}

/**
 * A task whose record would not fit: its decision cut to the candidate it chose,
 * the rest counted in `trimmed`. Everything else a record holds is bounded, so
 * this is the one cut that can make it fit (`STORE_MAX_CT_LENGTH`).
 */
function trimmed(task: Task): Task {
  const { decision } = task;
  if (decision === undefined) return task;
  const cut = winnerOnly(decision);
  return cut === decision ? task : { ...task, decision: cut };
}

/**
 * The winner's candidate alone, the rest added to `trimmed`: still where and
 * why, without the losers that make a record grow with the fleet. Unchanged
 * when there is nothing to cut.
 */
export function winnerOnly(decision: Decision): Decision {
  const { chosen } = decision;
  const kept = decision.candidates.filter(
    (c) => chosen !== null && c.deviceId === chosen.deviceId && c.exclave === chosen.exclave,
  );
  const cut = decision.candidates.length - kept.length;
  if (cut === 0) return decision;
  return { ...decision, candidates: kept, trimmed: (decision.trimmed ?? 0) + cut };
}

/** Tasks grouped by the machine they are reserved or placed on; one with neither is left out. */
function byDevice(tasks: readonly Task[]): ReadonlyMap<string, readonly Task[]> {
  const out = new Map<string, Task[]>();
  for (const task of tasks) {
    const deviceId = deviceOf(task);
    if (deviceId !== undefined) out.set(deviceId, [...(out.get(deviceId) ?? []), task]);
  }
  return out;
}
