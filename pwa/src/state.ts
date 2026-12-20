import {
  AGENT_NAMES,
  CODEX_MODELS,
  DEFAULT_EFFORT,
  DEFAULT_MODEL,
  type AgentLoginKind,
  EFFORTS,
  isEffort,
  nextClockTime,
  type Effort,
  type ArchiveMetricsStep,
  type ArchiveTaskOutcome,
  type ArchiveTasksCursor,
  type ArchivedMachine,
  type ArchivedTask,
  type ArchivistEntry,
  type AutonomyLevel,
  type CustodianAct,
  METRIC_NAMES,
  type MetricName,
  type MetricsSeries,
  type PauseHold,
  type Decision,
  type SessionEntry,
  type Task,
  type TaskDep,
  type TaskUntil,
  type IdleTaskRef,
  type UnreadableTaskRef,
} from "@seance/shared";
import type { PickedFile } from "./attachments.ts";

/** Offered models. The wire keeps `model` a free string so this can change without a daemon deploy. */
export const MODELS = ["fable", "opus", "sonnet", "haiku"] as const;
export type Model = (typeof MODELS)[number];

export { EFFORTS, isEffort, type Effort };

/**
 * Efforts the picker offers. `max` stays on the wire, so MCP and the CLI still send it and a task carrying it still
 * shows its label, but the owner never picks it here (2026-11-24).
 */
export const OFFERED_EFFORTS = ["low", "medium", "high", "xhigh"] as const satisfies readonly Effort[];
export type OfferedEffort = (typeof OFFERED_EFFORTS)[number];

export function isOfferedEffort(value: unknown): value is OfferedEffort {
  return OFFERED_EFFORTS.some((effort) => effort === value);
}

/** `xhigh` capitalises badly; this matches what Claude Code on web shows. */
export const EFFORT_LABELS: Record<Effort, string> = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra",
  max: "Max",
};

export const MODEL_LABELS: Record<Model, string> = {
  fable: "Fable",
  opus: "Opus",
  sonnet: "Sonnet",
  haiku: "Haiku",
};

/** What runs a task the form writes: Claude Code, the default a record leaves out, or an agent a login names. */
export type FormAgent = "claude" | AgentLoginKind;

export type CodexModel = (typeof CODEX_MODELS)[number];

/**
 * A model with the agent that runs it, as the model sheet offers them: picking one sets both, so the agent is always
 * chosen, never read off a model's name (docs/codex.md, "The task").
 */
export type ModelPick =
  | { readonly agent: "claude"; readonly model: Model }
  | { readonly agent: "codex"; readonly model: CodexModel };

/** The model sheet's groups, one per agent, in order: Claude's first, the default. */
export const MODEL_GROUPS: readonly { readonly agent: FormAgent; readonly picks: readonly ModelPick[] }[] = [
  { agent: "claude", picks: MODELS.map((model) => ({ agent: "claude", model })) },
  { agent: "codex", picks: CODEX_MODELS.map((model) => ({ agent: "codex", model })) },
];

export const AGENT_LABELS: Record<FormAgent, string> = { claude: "Claude", ...AGENT_NAMES };

/**
 * A tile names a Codex model by its family alone: `CODEX_MODELS` holds one version per family, and the version is
 * noise on a phone. A `Record`, so a model added to the list cannot ship without a name.
 */
const CODEX_MODEL_LABELS: Record<CodexModel, string> = {
  "gpt-6.2-astra": "Astra",
  "gpt-6.2-sol": "Sol",
  "gpt-6.1-terra": "Terra",
  "gpt-6-luna": "Luna",
};

export function modelLabel(pick: ModelPick): string {
  return pick.agent === "claude" ? MODEL_LABELS[pick.model] : CODEX_MODEL_LABELS[pick.model];
}

/**
 * The pick a form's `agent` and `model` make, or null when they disagree (a saved form edited by hand, a model since
 * dropped from its agent's list): the agent decides which list the model is looked up in, never the reverse.
 */
export function modelPickOf(agent: unknown, model: unknown): ModelPick | null {
  if (agent === undefined || agent === "claude") return isModel(model) ? { agent: "claude", model } : null;
  if (agent !== "codex") return null;
  const codex = CODEX_MODELS.find((m) => m === model);
  return codex === undefined ? null : { agent, model: codex };
}

/**
 * Efforts offered per agent. Both are `OFFERED_EFFORTS` today: the picker offers no `max` to anyone (owner, 2026-12-20:
 * a Codex task takes `max` on the wire only, as a Claude one does), and where a Codex model does not take it
 * (`codexSpecRefusal`) it must never be offered.
 */
export const OFFERED_EFFORTS_BY_AGENT: Record<FormAgent, readonly OfferedEffort[]> = {
  claude: OFFERED_EFFORTS,
  codex: OFFERED_EFFORTS,
};

/** Short enough for a tile and the Work card's chip. */
export const AUTONOMY_LABELS: Record<AutonomyLevel, string> = {
  steer: "Plan",
  checkpoint: "Checkpoint",
  auto: "Auto",
};

/** The sheet's one line per level, in DESIGN.md's words ("Autonomy level"). */
export const AUTONOMY_HINTS: Record<AutonomyLevel, string> = {
  steer: "Plans first and waits for your approval",
  checkpoint: "Gets on with it, and stops only on a real choice",
  auto: "Also makes reversible choices itself, and notes each one",
};

/** `machineAccount` and `modelEffort` are one sheet per pair: the owner picks each pair together. */
export type SheetKind =
  | "machineAccount"
  | "repo"
  | "modelEffort"
  | "autonomy"
  | "after"
  | "requires"
  | "ref"
  | "notBefore"
  | "repeat"
  | "more";

/**
 * The options kept off the form's grid, in the More options sheet's order: each opens its own sheet, from a row of
 * that sheet or from its chip under the prompt card.
 */
export const OPTION_SHEETS = ["autonomy", "after", "notBefore", "repeat", "requires", "ref"] as const;

export type OptionSheet = (typeof OPTION_SHEETS)[number];

/**
 * The Not before choice, kept as what was picked and resolved at submit (`resolveNotBefore`): an "in 2 h"
 * picked and left open stays honest. Transient, like the autonomy level: a deferral is usually a one-off.
 */
export type NotBeforeChoice =
  | { readonly kind: "in"; readonly ms: number }
  /** The next `hh:mm` on the phone's clock: "Tonight". */
  | { readonly kind: "clock"; readonly hh: number; readonly mm: number }
  /** The next calendar day at `hh:mm`, even when picked at 02:00: "Tomorrow morning". */
  | { readonly kind: "tomorrow"; readonly hh: number; readonly mm: number }
  /** A date-time from the picker, as the phone's local clock read it. */
  | { readonly kind: "at"; readonly at: number };

/** The instant `choice` means at `now`; `at` is taken as picked, and refused later when it has passed. */
export function resolveNotBeforeChoice(choice: NotBeforeChoice, now: number): number {
  switch (choice.kind) {
    case "in":
      return now + choice.ms;
    case "clock":
      return nextClockTime(choice.hh, choice.mm, now);
    case "tomorrow": {
      const day = new Date(now);
      day.setDate(day.getDate() + 1);
      day.setHours(choice.hh, choice.mm, 0, 0);
      return day.getTime();
    }
    case "at":
      return choice.at;
  }
}

/**
 * The Repo sheet's rescan, asked of every connected machine at once. `deviceIds` are the
 * machines still scanning, or, once all have answered, the ones that failed: their rows on
 * the Machine sheet say so, and the Repo sheet names them.
 */
export type RescanState =
  | { readonly kind: "idle" }
  | { readonly kind: "scanning" | "failed"; readonly deviceIds: readonly string[] };

/** One shared object, so `#patch`'s identity check sees an idle rescan as unchanged. */
export const RESCAN_IDLE: RescanState = { kind: "idle" };

/**
 * The Fleet screen's "Open for work" switch, per machine: inline state on the row it was flipped
 * on, so only that row shows it. `open` is what the person asked for. A `sent` entry holds the asked
 * state until the machine's own status catches up (the relay's floor on status pushes is ~10 s), so
 * the switch and badge do not flip back meanwhile; the store drops it after a bounded time.
 */
export type DeviceAvailability =
  | { readonly kind: "sending"; readonly open: boolean }
  | { readonly kind: "sent"; readonly open: boolean }
  | { readonly kind: "failed"; readonly text: string };

export type AvailabilityState = Readonly<Record<string, DeviceAvailability>>;

/** One shared object, as `RESCAN_IDLE`. */
export const AVAILABILITY_IDLE: AvailabilityState = {};

/**
 * An account card's "Open for work" switch (an account `pause` or `resume` at the leader), inline on that card. No
 * `sent` stage as a machine's has: the reply carries the holds in force, which the queue view takes at once. Null when
 * nothing was asked, or the last ask landed.
 */
export type AccountOpenAsk =
  | { readonly kind: "sending"; readonly accountId: string; readonly open: boolean }
  | { readonly kind: "failed"; readonly accountId: string; readonly text: string }
  | null;

/**
 * The machine card's custodian controls (the `custodian` op), per machine, as `DeviceAvailability`: inline on the card
 * they were asked from. A `sent` pause or resume holds `paused` (what was asked) until the seat's `cu` agrees or the
 * store drops it, so the row and the menu do not flip back meanwhile; a `sent` round says it was requested. A refusal
 * is fixed text by its code, never the daemon's message.
 */
export type DeviceCustodian =
  | { readonly kind: "sending"; readonly act: CustodianAct }
  | { readonly kind: "sent"; readonly act: CustodianAct; readonly paused: boolean }
  | { readonly kind: "failed"; readonly text: string };

export type CustodianControlState = Readonly<Record<string, DeviceCustodian>>;

/** One shared object, as `RESCAN_IDLE`. */
export const CUSTODIAN_CONTROL_IDLE: CustodianControlState = {};

export type Verdict =
  /**
   * A spawn the relay's store took. `task` is the newest copy the
   * leader reported — refreshed from `queue` on `queue-changed` and a bounded
   * poll while the verdict is up — so the screen follows it from waiting to
   * placed, with its decision. Until a leader reads it, it is the app's own
   * copy.
   */
  | { readonly kind: "queued"; readonly task: Task; readonly follow?: FollowEnd }
  /**
   * The store refused the task, or its answer never came; `message` says which.
   * `retry` is the task to put again: the same id, so a retry cannot queue twice.
   * `runNow`: it was a Start now, and a retry is one too.
   */
  | {
      readonly kind: "unqueued";
      readonly message: string;
      readonly mayHaveLanded: boolean;
      readonly retry?: Task;
      readonly runNow?: true;
    }
  /** Queued with no relay to take it: kept on this phone (`HeldTask`) and sent when the app reconnects. */
  | { readonly kind: "held"; readonly task: Task };

/**
 * A task queued while the relay was unreachable, kept on this phone until it is
 * sent. The task is whole (its id minted at the tap), so a resend after a lost
 * reply answers `landedEarlier` and cannot queue it twice. `failure`: the send
 * was refused, as a sentence; it waits for a retry instead of being sent again
 * by itself. `sending` is never persisted.
 */
export interface HeldTask {
  readonly task: Task;
  /**
   * The form's files, taken at the tap (empty for none). `task` carries no manifest while held: the
   * send uploads each file not yet stored, keeping where it got, and only then creates the task with
   * the manifest, under a verified leader advertising `attachments`. Bytes stay in Cache Storage under
   * each key (`form-bytes.ts`), read back at the upload when this tab doesn't hold them.
   */
  readonly files: readonly PickedFile[];
  readonly failure: string | null;
  readonly sending: boolean;
}

/** Plaintext prompts at rest, like the draft: bounded so a dead relay can't grow it without limit. */
export const HELD_MAX = 10;

/**
 * Holding rides out a dropped connection, not a long trip offline: a task older than this is
 * dropped unsent, since whatever it was for has likely moved on (and past the leader's admission
 * age it would be refused anyway).
 */
export const HELD_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/** Oldest first, the order held tasks are listed and sent in; ties broken by id so every tab agrees. */
export function heldOrder(a: HeldTask, b: HeldTask): number {
  return a.task.createdAt - b.task.createdAt || (a.task.id < b.task.id ? -1 : 1);
}

export function heldStale(task: Task, now: number): boolean {
  return now - task.createdAt > HELD_MAX_AGE_MS;
}

/** Why a Start now's `run-now` left its task where it was, as a sentence, for the queued verdict of `taskId`. */
export interface StartNowRefusal {
  readonly taskId: string;
  readonly message: string;
}

/**
 * Why a queued verdict stopped following its task before it settled.
 * `refused`: the leader answered the read with a refusal (`message`).
 * `gone`: the leader answered without it and the store holds no such task.
 * `unanswered`: the polls ran out with the last one unanswered, so what shows
 * may be stale. `unlisted`: they ran out with the last answer leaving out a
 * task the store still holds. `stopped`: they ran out while the task still waited.
 */
export type FollowEnd =
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "gone" }
  | { readonly kind: "unanswered" }
  | { readonly kind: "unlisted" }
  | { readonly kind: "stopped" };

/** What survives a reload; transient fields are deliberately absent. */
export interface PersistedForm {
  /** The machine pick, by deviceId; null is `auto`: the scheduler chooses. Written to the task as `pin.deviceId`. */
  readonly machine: string | null;
  /** The account pick, by accountId; null is `auto`. Written as `pin.account`; the alias is display only. */
  readonly account: string | null;
  /** The repo to run, by `RepoEntry.origin` — the cross-machine key, since no clone is chosen. */
  readonly repo: string | null;
  readonly prompt: string;
  /** The last worktree choice made: what a repo with none remembered in `worktreeByRepo` starts with. */
  readonly worktree: boolean;
  /** The worktree choice last made per repo, by origin; read through `worktreeFor`. Newest last, at most `WORKTREE_REPOS_MAX`. */
  readonly worktreeByRepo: Readonly<Record<string, boolean>>;
  /** Written beside `model`, only through a `ModelPick` (`Store.setModel`), so the two always agree. */
  readonly agent: FormAgent;
  readonly model: Model | CodexModel;
  readonly effort: Effort;
  /** Per task: the tasks this one waits on. Cleared once a task is queued. */
  readonly after: readonly TaskDep[];
  /** Per task: what settles it. `reported` waits for its session's own done report. */
  readonly until: TaskUntil;
  /** Per task: the traits the machine must declare, sorted by the order they were ticked. Cleared once a task is queued. */
  readonly requires: readonly string[];
}

export interface SessionsView {
  readonly sessions: readonly SessionEntry[];
  readonly at: number;
}

/**
 * Pressure belongs to a machine, quota to an account: a machine's chart is its
 * own load, an account's is read from one machine hosting it (`deviceId`, null
 * when none online can serve it) and narrowed to that account's series — or,
 * while the archivist serves it, merged across machines from the archive. Which
 * side answers is the store's choice at ask time (`Store.showHistory`), never
 * part of the target.
 */
export type HistoryTarget =
  | { readonly kind: "machine"; readonly deviceId: string }
  | { readonly kind: "account"; readonly accountId: string; readonly deviceId: string | null };

/**
 * A chart asks for its own series only: every series of a multi-exclave machine
 * at a day's 5-min points overflows the relay's envelope (DESIGN.md, `metrics`).
 * All of them are whole percent, so one 0–100 axis serves either.
 */
export const TARGET_METRICS: Record<HistoryTarget["kind"], readonly MetricName[]> = {
  machine: [METRIC_NAMES.cpu, METRIC_NAMES.mem, METRIC_NAMES.disk],
  account: [METRIC_NAMES.h, METRIC_NAMES.d, METRIC_NAMES.w],
};

/** Ranges a daemon keeps. */
export const SHORT_HISTORY_RANGES = ["6h", "24h", "30d"] as const;
/** Ranges only the archive keeps (DESIGN.md, Archivist, A32), offered only while it serves the chart (A35, A36d). */
export const ARCHIVE_HISTORY_RANGES = ["90d", "1y"] as const;
export const HISTORY_RANGES = [...SHORT_HISTORY_RANGES, ...ARCHIVE_HISTORY_RANGES] as const;
export type HistoryRange = (typeof HISTORY_RANGES)[number];

/** Opens on a day: long enough to show a working pattern, on the tier that fits it. */
export const DEFAULT_HISTORY_RANGE: HistoryRange = "24h";

/**
 * Each range on the coarsest-needed tier, so none crosses `METRICS_MAX_POINTS`.
 * 90 days and a year take the archive's own steps (6 h, 1 d), which no daemon takes.
 */
export const RANGE_SPANS: Record<HistoryRange, { readonly span: number; readonly step: ArchiveMetricsStep }> = {
  "6h": { span: 6 * 3600, step: 30 },
  "24h": { span: 24 * 3600, step: 300 },
  "30d": { span: 30 * 24 * 3600, step: 3600 },
  "90d": { span: 90 * 24 * 3600, step: 21_600 },
  "1y": { span: 365 * 24 * 3600, step: 86_400 },
};

export function isArchiveRange(range: HistoryRange): boolean {
  return ARCHIVE_HISTORY_RANGES.some((long) => long === range);
}

export type ArchiveReach = Readonly<Record<HistoryTarget["kind"], boolean>>;

/**
 * Which charts the archivist can serve now: none while it is offline (A35). An
 * account's needs the account key too, since the archive files its series under
 * the `account:` store key, never the raw id. The store and the screen read this
 * one rule, so a chart is offered exactly when it can be asked for.
 */
export function archiveCharts(archivist: ArchivistEntry | null, nameable: boolean): ArchiveReach {
  const online = archivist?.connected === true;
  return { machine: online, account: online && nameable };
}

/** The range picker's options: the long ones only while the archive serves the chart (A36d). */
export function historyRanges(archived: boolean): readonly HistoryRange[] {
  return archived ? HISTORY_RANGES : SHORT_HISTORY_RANGES;
}

/** The task history's Dates presets (A36h): no custom range. */
export const OLDER_DATES = ["7d", "30d", "90d", "1y", "any"] as const;
export type OlderDates = (typeof OLDER_DATES)[number];

export const OLDER_DATE_LABELS: Record<OlderDates, string> = {
  "7d": "Last 7 days",
  "30d": "Last 30 days",
  "90d": "Last 90 days",
  "1y": "Last year",
  any: "Any time",
};

const DAY_MS = 24 * 3600 * 1000;

/** How far back each preset reaches, ms; `any` sends no bound. */
export const OLDER_DATE_SPANS: Record<Exclude<OlderDates, "any">, number> = {
  "7d": 7 * DAY_MS,
  "30d": 30 * DAY_MS,
  "90d": 90 * DAY_MS,
  "1y": 365 * DAY_MS,
};

/** The Older section's filter sheets, one per tile. */
export type OlderSheet = "repo" | "outcome" | "machine" | "account" | "dates";

/** A picked machine or account: the id the archivist filters on, and the name the tile shows. */
export interface OlderPicked {
  readonly id: string;
  readonly label: string;
}

/** What Older is narrowed to; they never touch the live sections (A36h). */
export interface OlderFilters {
  /** An origin, as `task.spec.repo` holds it. */
  readonly repo: string | null;
  readonly outcome: ArchiveTaskOutcome | null;
  /** By device id, retired machines included. */
  readonly machine: OlderPicked | null;
  /** By `account:` store key: the raw id never goes to the archivist. */
  readonly account: OlderPicked | null;
  readonly dates: OlderDates;
  /** The search field's text as typed; sent trimmed. */
  readonly title: string;
}

/** Any of the sheets' picks: everything but the search. */
export type OlderPick = Partial<Omit<OlderFilters, "title">>;

export const NO_OLDER_FILTERS: OlderFilters = {
  repo: null,
  outcome: null,
  machine: null,
  account: null,
  dates: "any",
  title: "",
};

/** What the archive answered for the current filters, pages appended in order. */
export type OlderList =
  // `machines` on loading/failed: the last listing, kept across a re-read so the Machine sheet stays whole.
  | { readonly kind: "loading"; readonly machines?: readonly ArchivedMachine[] }
  | { readonly kind: "failed"; readonly message: string; readonly machines?: readonly ArchivedMachine[] }
  | {
      readonly kind: "ok";
      readonly tasks: readonly ArchivedTask[];
      /** Every match, as the archive counts it (live duplicates included). */
      readonly total: number;
      readonly next: ArchiveTasksCursor | null;
      /** The machines the archive holds tasks for, from page one; null from an archivist too old to list them. */
      readonly machines: readonly ArchivedMachine[] | null;
      readonly loadingMore: boolean;
      /** Why the last Load older failed; the rows already read stay. */
      readonly moreError: string | null;
    };

/** The Work screen's Older section (A34, A36g–A36j). Memory only, like the Asleep toggle. */
export interface OlderState {
  readonly open: boolean;
  readonly filters: OlderFilters;
  /** The archivist the list was read from: a seat move drops it. */
  readonly deviceId: string | null;
  /** Null until opened, or after whatever dropped it. */
  readonly list: OlderList | null;
  /** The filter sheet showing, a layer like the form's sheets. */
  readonly sheet: OlderSheet | null;
  /** `account:` store key → account id, for the accounts this install knows: an archived row's account shows by its name here. */
  readonly accountKeys: Readonly<Record<string, string>>;
}

export const CLOSED_OLDER: OlderState = {
  open: false,
  filters: NO_OLDER_FILTERS,
  deviceId: null,
  list: null,
  sheet: null,
  accountKeys: {},
};

/** The form's `route-preview`: what the scheduler would decide now, for the repo it was asked about. */
export type PreviewState =
  /** `previous` is the decision a re-ask for the same repo replaces, shown until the answer lands. */
  | { readonly kind: "loading"; readonly repo: string; readonly previous?: Decision }
  | { readonly kind: "ok"; readonly repo: string; readonly decision: Decision }
  | { readonly kind: "failed"; readonly repo: string; readonly message: string };

/** The Work screen's read of the leader's `queue`: the tasks it keeps in view and what holds dispatch. */
export type QueueState =
  | { readonly kind: "loading" }
  | {
      readonly kind: "ok";
      readonly tasks: readonly Task[];
      readonly holds: readonly PauseHold[];
      /** Records the leader cannot read: they hold store slots no prune frees, until a person discards them. */
      readonly unreadable: readonly UnreadableTaskRef[];
      /** Running tasks the leader holds no slot for while they sit idle at their prompt (`QueueResponse.idle`). */
      readonly idle: readonly IdleTaskRef[];
      /** The session limit, the header's denominator; absent when none is set (an older leader always sends its cap). */
      readonly globalMax?: number;
      /** The leader cannot read its limits record, so it places nothing until one is set again. */
      readonly limitsUnreadable?: true;
      /** The leader's clock when it answered, ms. */
      readonly at: number;
      /**
       * The leader's clock minus this device's as the reply arrived (the trip
       * included), ms: what a leader-stamped time (`Task.pr.at`) needs added to
       * this device's `now` to be compared with it. Local; no frame carries it.
       */
      readonly skew: number;
    }
  | { readonly kind: "failed"; readonly message: string };

/** Account aliases: the names every client shows for a Claude account, read from the relay's `account:` records. */
export interface AccountsState {
  /** accountId to alias; only readable, non-cleared records. */
  readonly aliases: Readonly<Record<string, string>>;
  /** False on an install saved before account records: it has no account key until the PSK is re-entered. */
  readonly nameable: boolean;
  /** The accountId a rename is in flight for. */
  readonly saving: string | null;
  /** The account whose rename dialog is open: a layer, so back closes it. */
  readonly renaming: string | null;
  /** The last rename's refusal or failure, as a sentence; cleared by the next rename or a dismiss. */
  readonly notice: string | null;
}

/** Starred repos (`stars:repos`): the Repository picker's top, the same on every device. */
export interface StarsState {
  /** The relay answered a read of the record: false until then, and against a relay that predates it. */
  readonly offered: boolean;
  /** Origins as shown: the last set read or written, with toggles still out applied. */
  readonly repos: readonly string[];
  /** The record there can't be read here (another PSK, junk): shown as none; the next toggle replaces it. */
  readonly unreadable: boolean;
  /** The last failed toggle, as a sentence; cleared by the next toggle or by opening the picker. */
  readonly notice: string | null;
}

export const NO_STARS: StarsState = { offered: false, repos: [], unreadable: false, notice: null };

/**
 * The next task's ref as typed (`creator.ref` and its URL, DESIGN.md, "Task tags"). Transient like the autonomy level, so
 * never persisted: a ref names one task's work and must not ride along unnoticed on the next.
 */
export interface RefDraft {
  readonly ref: string;
  readonly url: string;
}

export const EMPTY_REF: RefDraft = { ref: "", url: "" };

/** The label dialog on the Work screen: a layer, so back closes it. */
export interface LabellingState {
  readonly taskId: string;
  /** The `amend` is in flight. */
  readonly saving: boolean;
  /** The last save's refusal or failure, as a sentence; cleared by the next save or a dismiss. */
  readonly notice: string | null;
}

/** A task's action on its way to the leader (a continue: to the store; a pass: the leader, which pushes first and answers last); the row shows it busy. */
export interface TaskAction {
  readonly taskId: string;
  readonly op: "cancel" | "mark-done" | "run-now" | "continue" | "pass" | "stop-repeating";
}

export type HistoryResult =
  | { readonly kind: "loading" }
  | { readonly kind: "ok"; readonly series: readonly MetricsSeries[] }
  | { readonly kind: "failed"; readonly message: string };

/** The one chart open on the Fleet screen; its window is fixed when asked, in unix seconds. */
export interface HistoryView {
  readonly target: HistoryTarget;
  readonly range: HistoryRange;
  readonly from: number;
  readonly to: number;
  readonly step: ArchiveMetricsStep;
  readonly result: HistoryResult;
}

/**
 * DEFAULT_MODEL / DEFAULT_EFFORT are plain strings on the wire; assigning them
 * here without a cast is deliberate, so dropping one from the offered list
 * fails the build instead of shipping an unselectable default.
 */
export const DEFAULT_FORM: PersistedForm = {
  machine: null,
  account: null,
  repo: null,
  prompt: "",
  worktree: true,
  worktreeByRepo: {},
  agent: "claude",
  model: DEFAULT_MODEL,
  effort: DEFAULT_EFFORT,
  after: [],
  until: "merged",
  requires: [],
};

/** Bounds a map that gains a key per repo ever toggled in; the oldest choice goes first. */
export const WORKTREE_REPOS_MAX = 100;

/** The worktree choice for `origin`: its own remembered one, else the last made anywhere. Null is no repo in scope. */
export function worktreeFor(form: Pick<PersistedForm, "worktree" | "worktreeByRepo">, origin: string | null): boolean {
  // Own keys only: an origin is wire data, and `constructor` would otherwise read Object's.
  if (origin === null || !Object.hasOwn(form.worktreeByRepo, origin)) return form.worktree;
  return form.worktreeByRepo[origin] === true;
}

/** `form` with `worktree` chosen for `origin`, which moves to the newest end of the map. */
export function withWorktree(form: PersistedForm, origin: string | null, worktree: boolean): PersistedForm {
  if (origin === null) return { ...form, worktree };
  const others = Object.entries(form.worktreeByRepo).filter(([key]) => key !== origin);
  const kept = others.slice(Math.max(0, others.length - (WORKTREE_REPOS_MAX - 1)));
  return { ...form, worktree, worktreeByRepo: Object.fromEntries([...kept, [origin, worktree]]) };
}

export function isModel(value: unknown): value is Model {
  return typeof value === "string" && (MODELS as readonly string[]).includes(value);
}
