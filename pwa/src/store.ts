import type {
  ArchiveMetricsStep,
  AttachmentRef,
  AutonomyLevel,
  DepAfter,
  MetricName,
  MetricsErrorCode,
  MetricsReply,
  MetricsRequest,
  AvailabilityResponse,
  CustodianRequest,
  CustodianResponse,
  DespawnRequest,
  DespawnResponse,
  Machine,
  OwnerReplyRequest,
  OwnerReplyResponse,
  RescanResponse,
  SessionsResponse,
  SessionTagErrorCode,
  SessionTagResponse,
  SessionDigestRequest,
  SessionDigestResponse,
  SessionViewEvent,
  SessionViewOp,
  SessionViewRequest,
  SessionViewResponse,
  SpawnClient,
  StoreRefusal,
  Task,
  TaskCreated,
  TaskSpec,
  TaskUntil,
} from "@seance/shared";
import {
  ATTACHMENT_LIMITS,
  REPEAT_LIMITS,
  TASK_PHASES,
  utf8Length,
  closedAt,
  DEFAULT_AUTONOMY,
  failureReasonText,
  METRICS_STEPS,
  parseAvailabilityResponse,
  parseCustodianResponse,
  parseOwnerReplyResponse,
  parseSessionTagResponse,
  parseSessionDigestResponse,
  parseSessionViewResponse,
  CAPABILITIES,
  codexNeedsCheckpointLeader,
  codexNeedsSteerLeader,
  codexRefusalText,
  codexSpecRefusal,
  isCodexFamily,
  queuedTask,
  RequestFailure,
  sentence,
  storeErrorText,
  storeFullUnreadableText,
  TASK_REQUEST_LIMITS,
  TASK_SPEC_LIMITS,
  taskRequest,
  unknownTraits,
  unknownTraitsText,
  unreachableTraits,
  unreachableTraitsText,
  withAutonomy,
  withReportInstruction,
  type RelayClient,
} from "@seance/shared";
import {
  archiveCharts,
  CLOSED_OLDER,
  AUTONOMY_LABELS,
  DEFAULT_FORM,
  DEFAULT_HISTORY_RANGE,
  EMPTY_REF,
  HELD_MAX,
  heldOrder,
  heldStale,
  isArchiveRange,
  RANGE_SPANS,
  AVAILABILITY_IDLE,
  CUSTODIAN_CONTROL_IDLE,
  RESCAN_IDLE,
  TARGET_METRICS,
  withWorktree,
  worktreeFor,
  type Effort,
  type NotBeforeChoice,
  resolveNotBeforeChoice,
  type HeldTask,
  type HistoryRange,
  type HistoryResult,
  type HistoryTarget,
  type HistoryView,
  type DeviceAvailability,
  type DeviceCustodian,
  type ModelPick,
  NO_STARS,
  type PersistedForm,
  type OlderPick,
  type OlderSheet,
  type SheetKind,
  type Verdict,
} from "./state.ts";
import { AccountStore } from "./account-store.ts";
import { StarredReposStore } from "./starred-repos-store.ts";
import { ARCHIVE_NO_ANSWER, ARCHIVE_UNDELIVERED, ARCHIVE_UNREADABLE, ArchiveStore } from "./archivist-store.ts";
import { OlderStore } from "./older-store.ts";
import {
  admitFiles,
  manifestOf,
  notAttachedText,
  notRestoredText,
  sameFiles,
  uploadRefusalText,
  type PickedFile,
} from "./attachments.ts";
import type { RestoredAttachments } from "./persist.ts";
import type { ReceivedShare } from "./share-inbox.ts";
import { accountSeries } from "./chart.ts";
import { SchedulerStore, STORE_UNREADABLE } from "./scheduler-store.ts";
import { UploadQueue } from "./upload-queue.ts";
import { taskTitle } from "./task-title.ts";
import type { AppState, CloseKind } from "./view.ts";
import type { RepeatDraft } from "./repeat-form.ts";
import type { SessionDigestTarget } from "./work-view.ts";
import { carryingTask, replyOutcome, replyUnanswered, type ReplyOutcome, type ReplyTarget } from "./reply-view.ts";
import {
  attachmentsRefusal,
  canDrainNow,
  canHold,
  canSoftClose,
  deriveAttachmentsAvailability,
  deriveAutoAvailability,
  deriveCloseAvailability,
  deriveDrainAvailability,
  derivePinAccountAvailability,
  derivePinProblem,
  effortForPick,
  pinsAfterMachinePick,
  deriveReportedAvailability,
  deriveTaskTagsAvailability,
  deriveCodexAttachmentsAvailability,
  deriveCodexAvailability,
  deriveCodexCheckpointAvailability,
  deriveCodexSteerAvailability,
  deriveCodexProblem,
  deriveCodexFamiliesAvailability,
  CODEX_FAMILIES_UNAVAILABLE,
  deriveTraitsAvailability,
  heldNeedsLeader,
  deriveFormRepeat,
  deriveRepeatProblem,
  formDeferred,
  leaderVerified,
  resolveRepo,
  scopedRepos,
  refTagsOf,
  settlesOnReport,
  TASK_TAGS_UNAVAILABLE,
  CODEX_ATTACHMENTS_UNAVAILABLE,
  CODEX_CHECKPOINT_UNAVAILABLE,
  CODEX_STEER_UNAVAILABLE,
  CODEX_UNAVAILABLE,
  TRAITS_UNAVAILABLE,
} from "./view.ts";

/**
 * Owns the screen's state and the orchestration the transport deliberately
 * doesn't: which machines to ask for sessions, when to refresh, and what a
 * spawn outcome means.
 *
 * It also pushes history entries when a layer opens, so Android back closes the
 * sheet, leaves settings, or leaves the verdict instead of exiting the app.
 * Keeping that here rather than in a component is what keeps push and pop
 * symmetrical.
 */
/**
 * History outlives the layers it was pushed for: a reload (the service worker's
 * update, saving credentials) or Android restoring a discarded PWA brings the
 * app back on a layer entry with nothing open. Back from there lands on another
 * entry the app has nothing to close for, so it neither exits nor visibly does
 * anything. So each entry names the document that pushed it, and how many
 * layers were open while it was current: one this document didn't push is
 * stale by definition, and its depth is how far back its own base lies. Entries
 * pushed before either was recorded read as depth one, so a run of them is
 * still skipped, one per popstate.
 */
type LayerEntry = { readonly owner: unknown; readonly depth: number };

function layerEntry(state: unknown): LayerEntry | null {
  if (typeof state !== "object" || state === null || !("seance" in state) || state.seance !== "layer") return null;
  const depth = "depth" in state ? state.depth : undefined;
  return {
    owner: "owner" in state ? state.owner : undefined,
    depth: typeof depth === "number" && Number.isInteger(depth) && depth > 0 ? depth : 1,
  };
}

/** Every open layer holds one history entry, so this is also how deep the current entry should be. */
function openLayers(state: AppState): number {
  const { sheet, settings, fleet, work, verdict, accounts, older } = state;
  return (
    (sheet === null ? 0 : 1) +
    (older.sheet === null ? 0 : 1) +
    (settings ? 1 : 0) +
    (fleet ? 1 : 0) +
    (work ? 1 : 0) +
    (verdict === null ? 0 : 1) +
    (accounts.renaming === null ? 0 : 1) +
    (state.labelling === null ? 0 : 1)
  );
}

/** The patch closing the top layer, null with none open. Closing the Queue also closes Older's list (the caller's). */
function closeTop(state: AppState): Partial<AppState> | null {
  // Opened from the Fleet screen, over it, so it closes first. The notice goes with it.
  if (state.accounts.renaming !== null) return { accounts: { ...state.accounts, renaming: null, notice: null } };
  // Opened over the Work screen, so it closes before it.
  if (state.labelling !== null) return { labelling: null };
  const { sheet } = state;
  if (sheet !== null) {
    // Cleared on the way out, not on the next open: a failure that landed while
    // another layer was up would otherwise be reset before it was ever shown.
    const rescan = sheet === "repo" && state.rescan.kind === "failed" ? RESCAN_IDLE : state.rescan;
    return { sheet: null, rescan };
  }
  // Opened over the Work screen, so it closes first.
  if (state.older.sheet !== null) return { older: { ...state.older, sheet: null } };
  // The modal over every screen (a link opens a screen beneath it), so it closes before any of them.
  if (state.settings) return { settings: false };
  // The phone's drawer, over the Fleet screen or a verdict, never under one, so it closes before either.
  // A notification's focus never listed (the task was pruned) must not scroll some later visit.
  if (state.work) return { work: false, workNotice: null, focusedTask: null };
  if (state.fleet) return { fleet: false, history: null };
  if (state.verdict !== null) return { verdict: null };
  return null;
}

/**
 * One patch closing every layer over the `base` layers that stay, except `keep`. `keep` is the
 * lowest of the rest, so closing from the top never reaches it while another remains.
 */
function closedOver(state: AppState, base: number, keep: "work" | "fleet"): Partial<AppState> {
  if (openLayers(state) - base <= (state[keep] ? 1 : 0)) return {};
  const step = closeTop(state);
  if (step === null) return {};
  return { ...step, ...closedOver({ ...state, ...step }, base, keep) };
}

const HISTORY_UNREADABLE = "Couldn't read the machine's answer. Update seanced and the app to matching versions.";

const HISTORY_ERRORS: Record<MetricsErrorCode, string> = {
  too_large: "Too much history for one answer. 24h asks for the fewest points.",
  invalid_request: "The machine refused the request. Update seanced and the app to matching versions.",
  internal_error: "The machine couldn't read its history store.",
};

const ARCHIVE_ERRORS: Record<MetricsErrorCode, string> = {
  too_large: "Too much history for one answer. A shorter range asks for fewer points.",
  invalid_request: "The archivist refused the request. Update the archivist and the app to matching versions.",
  internal_error: "The archivist couldn't read its history store.",
};

/** A chart's window and series, before the side that answers shapes them into its request. */
type HistoryWindow = {
  readonly from: number;
  readonly to: number;
  readonly step: ArchiveMetricsStep;
  readonly names: readonly MetricName[];
};

/**
 * Why a create's answer never came, without the shared line's "may have
 * landed anyway" (the verdict says that once, in its own words) and without
 * the store frame a timeout's message names.
 */
function enqueueFailureText(failure: RequestFailure): string {
  if (failure.reason === "timeout") return "The relay did not answer in time.";
  if (failure.reason === "dropped") return "Lost the relay connection after the task was sent.";
  return sentence(failureReasonText(failure));
}

const REPORTED_UNAVAILABLE = "The scheduler's leader doesn't take tasks that settle on a done report yet.";

const SESSION_TAG_TEXTS: Readonly<Record<SessionTagErrorCode, string>> = {
  invalid_request: "That name is too long or can't be used",
  refused: "This machine refused the rename",
  unsupported: "This machine can't rename sessions yet",
  tasked: "This session now runs a task, which names it",
  moved: "This pane now holds another conversation",
  unverified: "This machine can't confirm the session's conversation right now",
  ambiguous: "More than one session claims this conversation",
  ended: "This session has ended",
  internal_error: "This machine couldn't save the name",
  too_large: "That name is too long",
};

/** Refusals that say the list the rename was offered from is out of date. */
const SESSION_GONE_CODES: ReadonlySet<SessionTagErrorCode> = new Set(["ended", "moved", "tasked"]);

/** A rename refusal as the dialog says it: fixed text per code, never the daemon's message; unparsed reads as not reached. */
export function sessionTagRefusalText(reply: SessionTagResponse | null, name: string): string {
  if (reply === null) return `Couldn't reach ${name}`;
  return reply.ok ? "" : SESSION_TAG_TEXTS[reply.code];
}

const CUSTODIAN_ACT_WORDS = {
  round: "ask for a round on",
  pause: "pause the custodian on",
  resume: "resume the custodian on",
} as const;

/**
 * A custodian refusal as the card says it: fixed text per code, never the daemon's message. A reply that did not parse,
 * or a transport failure, reads as not reached.
 */
export function custodianRefusalText(reply: CustodianResponse | null, name: string, request: CustodianRequest): string {
  if (reply === null) return `Couldn't ${CUSTODIAN_ACT_WORDS[request.act]} ${name}`;
  if (reply.ok) return "";
  switch (reply.code) {
    case "held":
      return `Rounds are held on ${name} for now`;
    case "unconfigured":
      return `${name} has no custodian configured`;
    case "host_failed":
      return `${name}'s custodian can't run a round: the machine's checks failed`;
    case "running":
      return "A round is already running";
    case "too_soon":
      return reply.after === undefined
        ? "A round ran recently: ask again later"
        : `A round ran recently: ask again after ${new Date(reply.after).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
    default:
      return `Couldn't ${CUSTODIAN_ACT_WORDS[request.act]} ${name}`;
  }
}

/** How long a close or reopen's asked state is held for the machine's status to catch up (the relay's floor is ~10 s). */
const AVAILABILITY_HOLD_MS = 20_000;
/**
 * Spacing of the session re-reads a signal rather than a person asks for: the closed machines' on a queue nudge, and
 * each machine's on its status's `sg` (or `sess`) while the Work screen shows (docs/work.md, "Reads").
 */
const SESSIONS_READ_SPACING_MS = 10_000;

/**
 * What a change of means a machine's sessions moved: `sg` where the Work screen shows and the machine sends one
 * (compared for inequality only: it is seeded with boot time), else its per-exclave session counts. `sg` is absent
 * for a tick whose own session read failed: that tick keeps the `sg` key last seen, so a daemon whose listing fails
 * now and then does not alternate keys and read each time.
 */
function sessionsKey(machine: Machine, workShown: boolean, seen?: string): string {
  if (workShown && machine.capabilities?.includes(CAPABILITIES.sessionLive) === true) {
    const sg = machine.status?.sg;
    if (sg !== undefined) return `sg:${sg}`;
    if (seen?.startsWith("sg:") === true) return seen;
  }
  return `sess:${JSON.stringify(machine.status?.sess ?? null)}`;
}

/** How long a cleared prompt stays recoverable. Undo instead of a confirm dialog. */
export const UNDO_WINDOW_MS = 6000;

const unqueued = (message: string): Verdict => ({ kind: "unqueued", message, mayHaveLanded: false });

const LOCKED_NOTICE = "Files can't be added once Queue is pressed.";

/** A held task's file whose bytes this phone didn't keep (storage full, or cleared): the task can't go as queued. */
export const HELD_FILE_UNREAD =
  "A file of this task couldn't be read back from this phone. Discard it and queue it again with the file attached.";

const HELD_ATTACHMENTS_UNAVAILABLE =
  "The scheduler's leader doesn't take attachments yet. Update seanced on its machine and try again, or discard it.";

const HELD_CODEX_ATTACHMENTS_UNAVAILABLE =
  "The scheduler's leader can't give Codex tasks files yet. Update seanced on its machine and try again, or discard it.";

const NOTHING_RESTORED: RestoredAttachments = { files: [], dropped: 0 };

export class Store {
  readonly #client: RelayClient;
  readonly #listeners = new Set<() => void>();
  #state: AppState;
  #undoTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * deviceId -> lastSeen when its sessions were last requested. Keyed on
   * lastSeen (advanced only by a register at the relay) rather than the
   * connected flag, so a proven-offline mark clearing does not read as a wake —
   * blaming a slow machine, re-polling it, and timing out again is a loop.
   * Entries survive a machine going offline for the same reason. Emptied
   * whenever the socket isn't open, which keeps every re-dial a full refresh;
   * a resume that finds the socket live keeps it, since the registry pushes
   * kept coming on that socket.
   */
  #wokenAt = new Map<string, number>();
  /**
   * deviceId -> its `sessionsKey` as last seen while watched (closed under a drain leader, or any while the Queue
   * screen shows), so a change re-reads its sessions (`#readMovedSessions`).
   */
  #sessKey = new Map<string, string>();
  /** Whether the last `#readMovedSessions` saw the screen shown: its closing re-keys without reading. */
  #sessShown = false;
  /** deviceId -> when the Work screen last read its sessions: its re-reads are spaced per machine. */
  #sessReadAt = new Map<string, number>();
  /** deviceId -> the one trailing read for changes dropped inside its spacing, so the last is never lost. */
  #sessTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** When a queue nudge last re-read the closed machines' sessions: a machine parked closed for days must not cost a read per nudge. */
  #nudgeReadAt = 0;
  /** The one trailing read for nudges dropped inside the spacing, so the last of a burst is never lost. */
  #nudgeTimer: ReturnType<typeof setTimeout> | null = null;
  /** The last range picked, so opening another chart keeps it; a reload starts on a day again. */
  #historyRange: HistoryRange = DEFAULT_HISTORY_RANGE;
  /** Tells this document's history entries from ones a previous load left behind. */
  readonly #owner = crypto.randomUUID();
  /**
   * The entry a retried verdict leaves behind, kept for whatever layer opens next.
   * Retry can't go back instead: the back is delivered later, and a verdict that
   * lands first (a rescan with no socket fails at once) would be the one it closes.
   */
  #held = false;
  /** Whether the socket was open at the last relay change, so a re-dial reads as one. */
  #wasOpen = false;
  /**
   * Held tasks go out once per socket, when its registry settles (the leader's
   * capabilities are read from it), never on every relay change: a send that
   * timed out would otherwise go again on each status beat.
   */
  #sentOnSettle = false;
  #sendingHeld = false;
  /** Taps made while a re-dial settles, each waiting to learn whether it reconnected (`#submit`). */
  #settleWaiters: (() => void)[] = [];
  /** Whether the leader was verified at the last relay change: held tasks needing one go when it is. */
  #leaderWasVerified = false;
  /** Held task ids sent on this socket; a retry takes its own back out. */
  #triedOnSocket = new Set<string>();
  readonly #queue: SchedulerStore;
  readonly #accounts: AccountStore;
  readonly #stars: StarredReposStore;
  readonly #archive: ArchiveStore;
  readonly #older: OlderStore;
  readonly #uploads: UploadQueue;
  /** Files from before the reload that didn't come back, for the one notice that counts them all. */
  #restoredDropped: number;
  /** A held file's kept bytes, for an upload in a tab that doesn't hold them (`formBytesReader`). */
  readonly #readBytes: (key: string) => Promise<Blob | null>;

  constructor(
    client: RelayClient,
    form: PersistedForm = DEFAULT_FORM,
    held: readonly HeldTask[] = [],
    restored: RestoredAttachments = NOTHING_RESTORED,
    readBytes: (key: string) => Promise<Blob | null> = async () => null,
  ) {
    this.#client = client;
    this.#restoredDropped = restored.dropped;
    this.#readBytes = readBytes;
    this.#queue = new SchedulerStore(
      client,
      () => this.#state,
      (next) => this.#patch(next),
    );
    this.#accounts = new AccountStore(
      client,
      () => this.#state,
      (next) => this.#patch(next),
    );
    this.#stars = new StarredReposStore(
      client,
      () => this.#state,
      (next) => this.#patch(next),
    );
    this.#archive = new ArchiveStore(
      client,
      () => this.#state,
      (next) => this.#patch(next),
    );
    this.#older = new OlderStore(
      client,
      () => this.#state,
      (next) => this.#patch(next),
    );
    this.#uploads = new UploadQueue(
      client,
      () => this.#state,
      (next) => this.#patch(next),
    );
    this.#state = {
      relay: client.getState(),
      form,
      autonomy: DEFAULT_AUTONOMY,
      notBefore: null,
      repeat: null,
      ref: EMPTY_REF,
      labelling: null,
      promptUndo: null,
      sheet: null,
      settings: false,
      fleet: false,
      history: null,
      spawning: false,
      rescan: RESCAN_IDLE,
      availability: AVAILABILITY_IDLE,
      custodian: CUSTODIAN_CONTROL_IDLE,
      verdict: null,
      held,
      preview: null,
      sessions: {},
      work: false,
      workColumn: true,
      wide: false,
      queueView: null,
      focusedTask: null,
      taskAction: null,
      workNotice: null,
      startNowRefusal: null,
      pausing: false,
      accountOpen: null,
      limiting: false,
      discarding: false,
      accounts: { aliases: {}, nameable: client.accountsNamed, saving: null, renaming: null, notice: null },
      stars: NO_STARS,
      archiveStatus: null,
      older: CLOSED_OLDER,
      attachments: restored.files,
      attachNotice: notRestoredText(restored.dropped),
      heldDropped: [],
      awaitingUploads: false,
    };
  }

  getState = (): AppState => this.#state;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  /** Wires up relay and lifecycle listeners; returns a disposer. */
  attach(): () => void {
    // Here, not in the constructor: the persistence wiring subscribes in between, so the drop reaches storage.
    this.#dropStaleHeld();
    const unsubscribe = this.#client.subscribe(() => this.#onRelay());
    let hiddenAt: number | null = null;
    let attached = true;
    const onVisibility = (): void => {
      if (document.visibilityState !== "visible") {
        hiddenAt = Date.now();
        return;
      }
      // An installed PWA is suspended constantly and the socket dies silently,
      // so a resume can't trust it: the client probes it, or re-dials outright
      // after a long hide. Wall-clock time, since a suspended page's timers and
      // monotonic clocks may not have moved; unknown counts as long.
      const hiddenMs = hiddenAt === null ? Infinity : Date.now() - hiddenAt;
      hiddenAt = null;
      void this.#client.reconnectIfStale(hiddenMs).then((outcome) => {
        // A re-dial's reopen (`#onRelay`) reads everything again by itself, and a
        // tab hidden again before the pong keeps what it missed for the next show.
        if (outcome !== "live" || !attached || document.visibilityState !== "visible") return;
        const relay = this.#client.getState();
        if (relay.status !== "open") return;
        this.#queue.onShown(relay);
        if (this.#workShown()) this.#readQueueSessions();
        this.#accounts.onShown();
        this.#stars.onShown();
        this.#archive.sync();
        this.#older.sync();
      });
    };
    document.addEventListener("visibilitychange", onVisibility);
    const unsubscribeQueue = this.#client.onQueueChanged((change) => {
      this.#queue.onQueueChanged(change);
      const wait = SESSIONS_READ_SPACING_MS - (Date.now() - this.#nudgeReadAt);
      if (wait <= 0) {
        this.#readOnNudge();
        return;
      }
      this.#nudgeTimer ??= setTimeout(() => {
        this.#nudgeTimer = null;
        this.#readOnNudge();
      }, wait);
    });
    const unsubscribeStoreChanged = this.#client.onStoreChanged((key, version) => {
      this.#accounts.onStoreChanged(key, version);
      this.#stars.onStoreChanged(key, version);
    });
    this.#skipStaleEntries();
    this.#onRelay();
    return () => {
      unsubscribe();
      unsubscribeQueue();
      unsubscribeStoreChanged();
      attached = false;
      document.removeEventListener("visibilitychange", onVisibility);
      this.#disarmUndo();
      this.#clearNudgeTimer();
      this.#clearSessTimers();
      this.#queue.dispose();
      this.#accounts.dispose();
      this.#stars.dispose();
      this.#archive.dispose();
      this.#older.dispose();
      this.#uploads.dispose();
    };
  }

  /** Same object back when nothing moved: `useState` bails out on reference equality. */
  #patch(next: Partial<AppState>): void {
    const keys = Object.keys(next) as readonly (keyof AppState)[];
    if (keys.every((key) => Object.is(this.#state[key], next[key]))) return;
    this.#state = { ...this.#state, ...next };
    for (const listener of this.#listeners) listener();
    // Whether the card's counts are wanted turns on these three alone, however each one moved (the Fleet
    // layer opening or closing by any path, the desktop layout, the registry's archivist).
    if (keys.some((key) => key === "fleet" || key === "wide" || key === "relay")) this.#archive.sync();
    // Older reads only while the Work screen shows it and an archivist is connected.
    if (keys.some((key) => key === "work" || key === "wide" || key === "relay")) this.#older.sync();
  }

  #onRelay(): void {
    const relay = this.#client.getState();
    const socketBack = relay.status === "open" && this.#state.relay.status !== "open";
    // Pruned in the same patch as the registry that justifies it: patched apart,
    // subscribers get one render where the machine is gone but the selection
    // still names it.
    // Only an authoritative registry may prune — while it is unsettled an empty
    // `machines` means "no push yet", not "every machine vanished".
    this.#patch({
      relay,
      ...(relay.registrySettled ? this.#pruneGone(relay.machines) : {}),
      ...this.#dropStaleFailures(this.#state.relay.machines, relay.machines),
    });
    this.#fallBackHistory();
    // Older is gone with the archivist (A36g): a filter sheet over it goes the way every layer does, through history.
    if (relay.archivist?.connected !== true) this.closeOlderSheet();
    this.#uploads.onRelay(socketBack);
    const decided = relay.status === "open" ? relay.registrySettled : !relay.settling;
    if (decided && this.#settleWaiters.length > 0) {
      const waiters = this.#settleWaiters;
      this.#settleWaiters = [];
      for (const resolve of waiters) resolve();
    }
    if (relay.status !== "open") {
      // Forgotten rather than kept: the re-dial's registry names the same
      // machines, so leaving the map in place means nothing ever counts as
      // woken again and the session lists stay at whatever the very first
      // connect saw.
      this.#wokenAt = new Map();
      this.#sessKey = new Map();
      this.#sessShown = false;
      this.#sessReadAt = new Map();
      this.#clearSessTimers();
      this.#nudgeReadAt = 0;
      this.#clearNudgeTimer();
      this.#queue.onDrop();
      this.#wasOpen = false;
      this.#sentOnSettle = false;
      this.#leaderWasVerified = false;
      this.#triedOnSocket = new Set();
      return;
    }
    const verified = leaderVerified(relay);
    const leaderArrived = verified && !this.#leaderWasVerified;
    this.#leaderWasVerified = verified;
    if (relay.registrySettled && (!this.#sentOnSettle || leaderArrived)) {
      this.#sentOnSettle = true;
      void this.#sendHeld();
    }
    const reopened = !this.#wasOpen;
    this.#wasOpen = true;

    const connected = relay.machines.filter((machine) => machine.connected);
    const woken = connected.filter((machine) => this.#wokenAt.get(machine.deviceId) !== machine.lastSeen);
    for (const machine of connected) this.#wokenAt.set(machine.deviceId, machine.lastSeen);
    if (woken.length > 0) void this.#fetchSessions(woken.map((machine) => machine.deviceId));
    this.#readMovedSessions(woken);
    this.#queue.onOpen(relay, reopened);
    this.#accounts.onOpen(reopened);
    this.#stars.onOpen(reopened);
  }

  /**
   * Drops everything keyed by a deviceId the registry no longer lists — the
   * machine pick, the session list and the wake mark. Nothing brings that id
   * back: a reinstall mints a new one, so all of it is dead state. The account
   * pick stays: an account is no machine's, and one signed in nowhere shows as
   * that rather than silently turning to auto.
   * Doing it here rather than at the bin is what makes a refused or undelivered
   * forget leave the app untouched.
   */
  #pruneGone(machines: readonly { readonly deviceId: string }[]): Partial<AppState> {
    const live = new Set(machines.map((machine) => machine.deviceId));
    for (const deviceId of [...this.#wokenAt.keys()]) if (!live.has(deviceId)) this.#wokenAt.delete(deviceId);
    for (const deviceId of [...this.#sessKey.keys()]) if (!live.has(deviceId)) this.#sessKey.delete(deviceId);
    for (const deviceId of [...this.#sessReadAt.keys()]) if (!live.has(deviceId)) this.#sessReadAt.delete(deviceId);
    for (const [deviceId, timer] of [...this.#sessTimers]) {
      if (live.has(deviceId)) continue;
      clearTimeout(timer);
      this.#sessTimers.delete(deviceId);
    }

    const { form, sessions } = this.#state;
    const kept = Object.fromEntries(Object.entries(sessions).filter(([id]) => live.has(id)));
    // Same objects back when nothing was dropped: #patch bails on identity.
    return {
      form: form.machine !== null && !live.has(form.machine) ? { ...form, machine: null } : form,
      sessions: Object.keys(kept).length === Object.keys(sessions).length ? sessions : kept,
    };
  }

  /**
   * A machine's failed close or custodian act is a note about one attempt; most fail because it was offline, and once
   * it is back the note only misleads (a reload was the only way to clear it). Dropped when the machine reconnects.
   */
  #dropStaleFailures(
    before: readonly Machine[],
    after: readonly Machine[],
  ): Partial<Pick<AppState, "availability" | "custodian">> {
    const wasConnected = new Set(before.filter((m) => m.connected).map((m) => m.deviceId));
    const back = new Set(after.filter((m) => m.connected && !wasConnected.has(m.deviceId)).map((m) => m.deviceId));
    if (back.size === 0) return {};
    const { availability, custodian } = this.#state;
    const keep = ([id, entry]: [string, { readonly kind: string }]): boolean =>
      !back.has(id) || entry.kind !== "failed";
    const keptAvailability = Object.entries(availability).filter(keep);
    const keptCustodian = Object.entries(custodian).filter(keep);
    // Same objects back when nothing was dropped: #patch bails on identity.
    return {
      availability:
        keptAvailability.length === Object.keys(availability).length
          ? availability
          : Object.fromEntries(keptAvailability),
      custodian: keptCustodian.length === Object.keys(custodian).length ? custodian : Object.fromEntries(keptCustodian),
    };
  }

  /**
   * A closed machine's sessions are what its drain row counts, and they change without its register
   * (a pass closes a pane): re-read them when the queue changes and when its status's per-exclave
   * session counts do, never on a poll; a queue nudge at most once per `SESSIONS_READ_SPACING_MS`
   * (one dropped inside it is read when the spacing ends; a status change carries on from there). Only under a `drainPass` leader, and not for a machine
   * `woken` already read this call.
   */
  #refreshClosedSessions(skip: readonly { readonly deviceId: string }[] = []): boolean {
    const { relay } = this.#state;
    if (relay.status !== "open" || !deriveDrainAvailability(relay)) return false;
    const skipped = new Set(skip.map((machine) => machine.deviceId));
    const due = relay.machines
      .filter((machine) => machine.connected && closedAt(machine) !== null && !skipped.has(machine.deviceId))
      .map((machine) => machine.deviceId);
    if (due.length === 0) return false;
    void this.#fetchSessions(due);
    return true;
  }

  /** The spacing opens only on a read actually issued: a nudge that found nothing closed spends none of it. */
  #readOnNudge(): void {
    if (this.#refreshClosedSessions()) this.#nudgeReadAt = Date.now();
  }

  #clearNudgeTimer(): void {
    if (this.#nudgeTimer === null) return;
    clearTimeout(this.#nudgeTimer);
    this.#nudgeTimer = null;
  }

  /** A hidden document shows nothing: its socket may stay live, and no read is made for a screen nobody sees. */
  #workShown(): boolean {
    return (this.#state.work || this.#state.wide) && document.visibilityState === "visible";
  }

  /**
   * On a relay change: the watched machines whose `sessionsKey` moved since last seen. A closed machine under a drain
   * leader is read at once while the Work screen is hidden (its drain row counts the sessions); while the screen
   * shows, every connected machine is watched and read through the per-machine spacing. An asleep machine is not
   * read and keeps its last read.
   */
  #readMovedSessions(woken: readonly { readonly deviceId: string }[]): void {
    const { relay } = this.#state;
    const drains = deriveDrainAvailability(relay);
    const shown = this.#workShown();
    const flippedHidden = this.#sessShown && !shown;
    this.#sessShown = shown;
    const justRead = new Set(woken.map((machine) => machine.deviceId));
    const due: string[] = [];
    for (const machine of relay.machines) {
      const { deviceId } = machine;
      if (!machine.connected || !(shown || (drains && closedAt(machine) !== null))) {
        this.#sessKey.delete(deviceId);
        continue;
      }
      const seen = this.#sessKey.get(deviceId);
      const key = sessionsKey(machine, shown, seen);
      this.#sessKey.set(deviceId, key);
      // The screen just closed: the key's kind changed with it, not the sessions.
      if (flippedHidden && seen?.startsWith("sg:") === true && key.startsWith("sess:")) continue;
      if (justRead.has(deviceId)) {
        if (shown) this.#sessReadAt.set(deviceId, Date.now());
        continue;
      }
      if (seen === key) continue;
      if (shown) this.#readSpaced(deviceId);
      else due.push(deviceId);
    }
    if (due.length > 0) void this.#fetchSessions(due);
  }

  /** At most once per `SESSIONS_READ_SPACING_MS` per machine; one dropped inside it is read when the spacing ends. */
  #readSpaced(deviceId: string): void {
    const wait = SESSIONS_READ_SPACING_MS - (Date.now() - (this.#sessReadAt.get(deviceId) ?? 0));
    if (wait <= 0) {
      this.#sessReadAt.set(deviceId, Date.now());
      void this.#fetchSessions([deviceId]);
      return;
    }
    if (this.#sessTimers.has(deviceId)) return;
    this.#sessTimers.set(
      deviceId,
      setTimeout(() => {
        this.#sessTimers.delete(deviceId);
        const machine = this.#state.relay.machines.find((m) => m.deviceId === deviceId);
        // Asleep or gone since: it keeps its last read, and its wake reads it again.
        if (this.#state.relay.status !== "open" || machine?.connected !== true || !this.#workShown()) return;
        this.#sessReadAt.set(deviceId, Date.now());
        void this.#fetchSessions([deviceId]);
      }, wait),
    );
  }

  #clearSessTimers(): void {
    for (const timer of this.#sessTimers.values()) clearTimeout(timer);
    this.#sessTimers = new Map();
  }

  /**
   * The Work screen opening (or the wide layout showing it) reads every connected machine's sessions at once, and
   * notes each one's key, so the status that follows does not read it a second time.
   */
  #readQueueSessions(): void {
    const { relay } = this.#state;
    if (relay.status !== "open") return;
    const due = relay.machines.filter((machine) => machine.connected);
    const now = Date.now();
    this.#sessShown = true;
    for (const machine of due) {
      this.#sessKey.set(machine.deviceId, sessionsKey(machine, true));
      this.#sessReadAt.set(machine.deviceId, now);
      const timer = this.#sessTimers.get(machine.deviceId);
      if (timer !== undefined) clearTimeout(timer);
      this.#sessTimers.delete(machine.deviceId);
    }
    if (due.length > 0) void this.#fetchSessions(due.map((machine) => machine.deviceId));
  }

  /** The close sheet and the Fleet screen read a machine's sessions and the queue afresh. */
  readDrain(deviceId: string): void {
    if (!deriveDrainAvailability(this.#state.relay)) return;
    void this.refreshQueue();
    void this.#fetchSessions([deviceId]);
  }

  async #fetchSessions(deviceIds: readonly string[]): Promise<void> {
    await Promise.all(
      deviceIds.map(async (deviceId) => {
        try {
          const reply = await this.#client.request<SessionsResponse>(deviceId, "sessions", {});
          // A daemon refusal (`internal_error`, `too_large`) arrives as a reply,
          // not a throw: unchecked, `sessions` lands in state as undefined.
          if ("ok" in reply) throw new Error(reply.code);
          this.#patch({
            sessions: { ...this.#state.sessions, [deviceId]: { sessions: reply.sessions, at: reply.at } },
          });
        } catch {
          // "unknown" rather than zero: an unanswered machine is not an idle one.
          // Skipped once it already reads that, or a machine that keeps timing
          // out re-renders the app on every attempt to say the same thing.
          if (this.#state.sessions[deviceId] === "unknown") return;
          this.#patch({ sessions: { ...this.#state.sessions, [deviceId]: "unknown" } });
        }
      }),
    );
  }

  /** Typing retires the offer: the stashed text is no longer what the field lost. */
  setPrompt(prompt: string): void {
    this.#disarmUndo();
    this.#patch({ form: { ...this.#state.form, prompt }, promptUndo: null });
  }

  /**
   * Empties the field at once and stashes what it held — no confirm dialog for
   * an action this cheap to take back.
   */
  clearPrompt(): void {
    const cleared = this.#state.form.prompt;
    if (cleared === "") return;
    this.#disarmUndo();
    this.#undoTimer = setTimeout(() => {
      this.#undoTimer = null;
      this.#patch({ promptUndo: null });
    }, UNDO_WINDOW_MS);
    this.#patch({ form: { ...this.#state.form, prompt: "" }, promptUndo: cleared });
  }

  undoClear(): void {
    const stashed = this.#state.promptUndo;
    if (stashed === null) return;
    this.#disarmUndo();
    this.#patch({ form: { ...this.#state.form, prompt: stashed }, promptUndo: null });
  }

  #disarmUndo(): void {
    if (this.#undoTimer === null) return;
    clearTimeout(this.#undoTimer);
    this.#undoTimer = null;
  }

  /**
   * Adds picked, pasted or dropped files as far as the limits allow, says why the
   * rest were left out, and starts uploading them. Ignored once Queue is pressed:
   * the list is what is being sent.
   */
  addFiles(files: readonly File[]): void {
    if (files.length === 0) return;
    if (this.#state.spawning) {
      this.#patch({ attachNotice: LOCKED_NOTICE });
      return;
    }
    this.#admit(files, [], []);
  }

  /**
   * A share from the OS share sheet, drained at boot (share-inbox.ts). Its text goes
   * after the prompt, never over it; its files meet the same limits as a pick, and the
   * notice adds the clauses the worker refused and whatever of the share didn't arrive.
   */
  receiveShare(share: ReceivedShare): void {
    if (share.text !== "") {
      const { prompt } = this.#state.form;
      this.setPrompt(prompt === "" ? share.text : `${prompt}\n\n${share.text}`);
    }
    this.#admit(share.files, share.refused, share.problems);
  }

  #admit(files: readonly File[], refusedBefore: readonly string[], problems: readonly string[]): void {
    const before = this.#state.attachments;
    const { files: next, refused } = admitFiles(before, files);
    const sentences = [notAttachedText([...new Set([...refusedBefore, ...refused])]), ...problems].filter(
      (s) => s !== null,
    );
    this.#patch({ attachments: next, attachNotice: sentences.length === 0 ? null : sentences.join(" ") });
    // route-preview filters on the flag; it changes only when the list empties or fills.
    if (before.length === 0 && next.length > 0) void this.refreshPreview();
    // A refused pick admits nothing, so it is no reason to try a halted upload again.
    if (next.length > before.length) this.#uploads.onAdded();
  }

  /**
   * The bytes of files restored after a reload, read back from this device (`restoreFormBytes`): each
   * found goes onto its file, so a stored one previews again and a waiting one can upload. A waiting
   * file whose bytes weren't kept leaves the form, counted in the notice with the boot's own drops.
   */
  restoreBytes(found: ReadonlyMap<string, Blob>): void {
    const lost = (f: PickedFile): boolean => f.file === null && f.upload.kind !== "stored" && !found.has(f.key);
    const before = this.#state.attachments;
    const dropped = before.filter(lost).length;
    const next = before.flatMap((f) => {
      if (lost(f)) return [];
      const file = f.file === null ? found.get(f.key) : undefined;
      return [file === undefined ? f : { ...f, file }];
    });
    if (next.every((f, i) => f === before[i]) && dropped === 0) return;
    this.#restoredDropped += dropped;
    this.#patch({
      attachments: next,
      ...(dropped === 0 ? {} : { attachNotice: notRestoredText(this.#restoredDropped) }),
    });
    if (before.length > 0 && next.length === 0) void this.refreshPreview();
    this.#uploads.onAdded();
  }

  /** Also mid-upload, which it aborts, and while Queue waits on uploads; never once the create is out. */
  removeFile(key: string): void {
    if (this.#state.spawning && !this.#state.awaitingUploads) return;
    const next = this.#state.attachments.filter((f) => f.key !== key);
    this.#patch({ attachments: next, attachNotice: null });
    this.#uploads.onRemoved(key);
    if (next.length === 0) void this.refreshPreview();
  }

  /**
   * Pins the machine (null is auto) and clears any verdict. The machine leads: an account pin it lacks goes back to
   * auto (`pinsAfterMachinePick`). The Machine · Account sheet stays open, so both halves can be picked in one visit.
   */
  pickMachine(machine: string | null): void {
    this.#pick(pinsAfterMachinePick(this.#state.relay.machines, this.#state.form, machine));
  }

  /** Pins the account (null is auto); see `pickMachine`. */
  pickAccount(account: string | null): void {
    this.#pick({ account });
  }

  #pick(pins: Partial<Pick<PersistedForm, "machine" | "account">>): void {
    const { form, relay, verdict } = this.#state;
    const next = { ...form, ...pins };
    // The repo stays unless the new pins leave it no clone: then the first in scope takes over.
    const inScope = next.repo === null || scopedRepos(relay.machines, next).some((repo) => repo.origin === next.repo);
    this.#patch({ form: inScope ? next : { ...next, repo: null }, verdict: null });
    // The cleared verdict's entry goes back; layers close by count, so the sheet open over it keeps the one left.
    if (verdict !== null) history.go(-1);
    // Clears the preview when either is pinned: route-preview drops a pin.
    void this.refreshPreview();
  }

  /**
   * Forgets an offline machine at the relay, for every app rather than this one.
   * The sheet stays open: clearing several retired machines in a row is the
   * normal case, and the list re-renders under it when the relay pushes back.
   *
   * Request only: the state keyed by this deviceId goes in `#pruneGone`, when a
   * registry push says the entry is actually gone. A forget the relay refuses
   * (the machine reconnected) or one that never left a closed socket therefore
   * keeps the row, its remembered repo and the selection, rather than clearing
   * them against a machine that is still listed.
   */
  removeMachine(machineId: string): void {
    this.#client.forget(machineId);
  }

  /** `repo` is an origin: the choice is the form's, not a machine's. */
  selectRepo(repo: string): void {
    this.#patch({ form: { ...this.#state.form, repo } });
    this.dismissLayer();
    void this.refreshPreview();
  }

  /** Stars or unstars a repo by origin for every device; display order only. */
  toggleStar(origin: string): void {
    this.#stars.toggle(origin);
  }

  /**
   * The agent comes with the model, never from its name; a change of agent routes differently, so it asks again.
   * `effort` picks both at once (a Model · Effort cell); without it the form's effort stays where the model's agent
   * offers it (`effortForPick`). One patch, one dismiss: the sheet is one layer.
   */
  setModel(pick: ModelPick, effort?: Effort): void {
    const { form } = this.#state;
    const next = effortForPick(pick, effort ?? form.effort);
    this.#patch({ form: { ...form, agent: pick.agent, model: pick.model, effort: next } });
    this.dismissLayer();
    if (pick.agent !== form.agent) void this.refreshPreview();
  }

  /**
   * A pick on the Autonomy sheet closes it; the form's chip clears with no sheet up, where a dismiss would close
   * whatever other layer is open (on a desk, the Fleet column's back stop).
   */
  setAutonomy(autonomy: AutonomyLevel): void {
    const before = this.#state.autonomy;
    this.#patch({ autonomy });
    if (this.#state.sheet === "autonomy") this.dismissLayer();
    // A Codex pick's preview carries its level (`refreshPreview`); a Claude pick's routing reads none.
    if (autonomy !== before && this.#state.form.agent !== "claude") void this.refreshPreview();
  }

  /** Remembered for the repo the form resolves to, so picking that repo again brings it back. */
  toggleWorktree(): void {
    const { relay, form } = this.#state;
    const origin = resolveRepo(scopedRepos(relay.machines, form), form)?.origin ?? null;
    this.#patch({ form: withWorktree(form, origin, !worktreeFor(form, origin)) });
  }

  /** A layer already showing is replaced in place: one entry per layer, never two. */
  openSheet(sheet: SheetKind): void {
    if (this.#state.sheet === null) this.#pushLayer();
    this.#patch({ sheet });
    // The picker lists what the leader holds now, not what the Work screen last read.
    if (sheet === "after") void this.refreshQueue();
    if (sheet === "repo") this.#stars.clearNotice();
  }

  /** Waits on `taskId` at `after`; an edge already held on it is replaced, never doubled. */
  addAfter(taskId: string, after: DepAfter): void {
    const { form } = this.#state;
    const others = form.after.filter((dep) => dep.task !== taskId);
    if (others.length >= TASK_SPEC_LIMITS.deps) return;
    this.#patch({ form: { ...form, after: [...others, { task: taskId, after }] } });
  }

  removeAfter(taskId: string): void {
    const { form } = this.#state;
    this.#patch({ form: { ...form, after: form.after.filter((dep) => dep.task !== taskId) } });
  }

  /** Sets or clears (`null`) the not-before choice. Re-previews: a deferred form asks for no preview, and a cleared one does. */
  setNotBefore(choice: NotBeforeChoice | null): void {
    this.#patch({ notBefore: choice });
    void this.refreshPreview();
  }

  /** Sets the Repeat draft as typed, or turns Repeat off with `null`. */
  setRepeat(draft: RepeatDraft | null): void {
    this.#patch({ repeat: draft });
  }

  /** Sets the next task's ref as typed; checked at the press, shown as it is typed on the Ref sheet. */
  setRef(ref: string, url: string): void {
    this.#patch({ ref: { ref, url } });
  }

  setUntil(until: TaskUntil): void {
    this.#patch({ form: { ...this.#state.form, until } });
  }

  /** Ticks or unticks a trait the task requires; a pick past the limit is ignored. Re-previews: the leader filters on it. */
  toggleRequires(trait: string): void {
    const { form } = this.#state;
    if (form.requires.includes(trait)) {
      this.#patch({ form: { ...form, requires: form.requires.filter((name) => name !== trait) } });
    } else if (form.requires.length < TASK_SPEC_LIMITS.requires) {
      this.#patch({ form: { ...form, requires: [...form.requires, trait] } });
    } else return;
    void this.refreshPreview();
  }

  /**
   * "Follow up" on a queue row: the form takes that task as its one dependency.
   * The queue (and a verdict under it) closes like a machine pick's sheet does,
   * so the form is what shows; in the desktop layout the queue is a column and stays.
   * Both pickers go back to auto: a follow-up is placed by the scheduler like a fresh
   * task, not inherited onto the pins of whatever the form held before.
   */
  followUp(taskId: string): void {
    const { form, relay, work, verdict, wide } = this.#state;
    if (!deriveAutoAvailability(relay).available) return;
    // The phone's drawer may stand over the Fleet screen, which closes with it; a desk's Fleet entry is no screen.
    const fleet = work && !wide && this.#state.fleet;
    const open = (work ? 1 : 0) + (fleet ? 1 : 0) + (verdict === null ? 0 : 1);
    this.#patch({
      form: { ...form, machine: null, account: null, after: [{ task: taskId, after: "opened" }] },
      ...(fleet ? { fleet: false, history: null } : {}),
      work: false,
      workNotice: null,
      focusedTask: null,
      verdict: null,
    });
    if (work) this.#older.close();
    if (open > 0) history.go(-open);
    void this.refreshPreview();
  }

  /** The settings screen is a layer like the sheets: one entry, popped by back. */
  openSettings(): void {
    if (!this.#state.settings) this.#pushLayer();
    this.#patch({ settings: true });
  }

  /**
   * Flips the desktop layout. Turning wide reads the queue at once — its column
   * appears without the `openWork` that would otherwise have asked.
   */
  setWide(wide: boolean): void {
    if (wide === this.#state.wide) return;
    // The dialog is drawn only by the Fleet screen, which the other layout may not show.
    this.closeAccountRename();
    // Likewise the label dialog: the Work screen draws it.
    this.closeLabel();
    // Likewise: only the Work screen draws it, and the narrow layout may not be showing that.
    this.closeOlderSheet();
    this.#patch({ wide });
    if (!wide) return;
    void this.refreshQueue();
    this.#readQueueSessions();
  }

  /** The phone's Fleet screen, from the header menu or a link (`#openScreen`). */
  openFleet(): void {
    // Already a column beside the form: a layer there is an invisible back stop, and closes nothing.
    if (this.#state.wide) {
      if (!this.#state.fleet) this.#pushLayer();
      this.#patch({ fleet: true });
    } else {
      this.#openScreen("fleet");
    }
    this.#refreshClosedSessions();
  }

  /**
   * Shows the Work screen, from its toggle, a verdict, a Fleet row or a link: the phone's drawer (`#openScreen`),
   * a desk's column.
   */
  openWork(): void {
    // A column beside the form: a layer there would be an invisible back stop.
    if (this.#state.wide) {
      this.setWorkColumn(true);
      void this.refreshQueue();
      this.#readQueueSessions();
      return;
    }
    this.#openScreen("work");
    void this.refreshQueue();
    this.#readQueueSessions();
  }

  /** The Work toggle: slides the phone's drawer in or out, shows or hides a desk's column. */
  toggleWork(): void {
    const { wide, work, workColumn } = this.#state;
    if (wide) {
      if (workColumn) this.setWorkColumn(false);
      else this.openWork();
    } else if (!work) this.openWork();
    // The drawer is the top layer but for what opened over it, and its toggle is under those.
    else if (closeTop(this.#state)?.work === false) this.dismissLayer();
  }

  /** A desk's Work column; main.tsx restores it at boot and keeps it per browser. */
  setWorkColumn(workColumn: boolean): void {
    if (workColumn !== this.#state.workColumn) this.#patch({ workColumn });
  }

  /**
   * Marks a row for the Work screen to bring into view: a task (a notification's link) or a session row by its
   * `sessionRowId` (a drain row's "Not a task" line); `clearFocus` ends it.
   */
  focusTask(taskId: string): void {
    this.#patch({ focusedTask: taskId });
  }

  clearFocus(): void {
    if (this.#state.focusedTask !== null) this.#patch({ focusedTask: null });
  }

  /** See `SchedulerStore.refreshPreview`. */
  refreshPreview(attempt = 0): Promise<void> {
    return this.#queue.refreshPreview(attempt);
  }

  /** See `SchedulerStore.previewLooked`. */
  previewLooked(): void {
    this.#queue.previewLooked();
  }

  /** See `SchedulerStore.refreshQueue`. */
  refreshQueue(tasks?: readonly string[], nudged = false): Promise<void> {
    return this.#queue.refreshQueue(tasks, nudged);
  }

  cancelTask(taskId: string): Promise<void> {
    return this.#queue.cancelTask(taskId);
  }

  markDone(taskId: string): Promise<void> {
    return this.#queue.markDone(taskId);
  }

  runNow(taskId: string): Promise<void> {
    return this.#queue.runNow(taskId);
  }

  stopRepeating(taskId: string): Promise<void> {
    return this.#queue.stopRepeating(taskId);
  }

  passTask(taskId: string): Promise<void> {
    return this.#queue.passTask(taskId);
  }

  continueTask(taskId: string): Promise<void> {
    return this.#queue.continueTask(taskId);
  }

  pauseQueue(): Promise<void> {
    return this.#queue.pauseQueue();
  }

  setSessionLimit(fleet: number | null): Promise<void> {
    return this.#queue.setSessionLimit(fleet);
  }

  resumeQueue(account?: string): Promise<void> {
    return this.#queue.resumeQueue(account);
  }

  /** See `SchedulerStore.setAccountOpen`. */
  setAccountOpen(accountId: string, open: boolean): Promise<void> {
    return this.#queue.setAccountOpen(accountId, open);
  }

  discardUnreadable(): Promise<void> {
    return this.#queue.discardUnreadable();
  }

  /** See `SchedulerStore.dismissNotice`. */
  dismissWorkNotice(): void {
    this.#queue.dismissNotice();
  }

  /**
   * One chart at a time: a new pick replaces whatever is open or still loading.
   * The window ends on the tier's newest bucket, so it never ends mid-bucket.
   */
  async showHistory(target: HistoryTarget, pick?: HistoryRange): Promise<void> {
    const wanted = pick ?? this.#historyRange;
    // Only the archive keeps a long range: remembered, or picked as the archivist left, it opens at a day (A36d).
    const range = isArchiveRange(wanted) && !this.#archiveServes(target) ? DEFAULT_HISTORY_RANGE : wanted;
    // The wanted range is what is remembered, so a chart the archive can't serve doesn't cost a later one its long range.
    this.#historyRange = wanted;
    const { span, step } = RANGE_SPANS[range];
    const to = Math.floor(Date.now() / 1000 / step) * step;
    const from = to - span + step;
    const asked: HistoryView = { target, range, from, to, step, result: { kind: "loading" } };
    this.#patch({ history: asked });
    const result = await this.#fetchHistory(target, { from, to, step, names: TARGET_METRICS[target.kind] });
    // A later pick or a closed screen has replaced the chart this answers.
    if (this.#state.history !== asked) return;
    this.#patch({ history: { ...asked, result } });
  }

  hideHistory(): void {
    this.#patch({ history: null });
  }

  #archiveServes(target: HistoryTarget): boolean {
    return archiveCharts(this.#state.relay.archivist, this.#state.accounts.nameable)[target.kind];
  }

  #isConnected(target: HistoryTarget): boolean {
    return this.#state.relay.machines.some((machine) => machine.deviceId === target.deviceId && machine.connected);
  }

  /**
   * An open chart the archivist stops serving: a long range falls back to a day (A36d). An asleep
   * machine's has no daemon to fall back to, so it closes, as its History is not offered without the
   * archive (A35); a re-ask would only fail with the machine's own offline.
   */
  #fallBackHistory(): void {
    const open = this.#state.history;
    if (open === null || this.#archiveServes(open.target)) return;
    if (open.target.kind === "machine" && !this.#isConnected(open.target)) {
      this.hideHistory();
      return;
    }
    if (!isArchiveRange(open.range)) return;
    void this.showHistory(open.target, DEFAULT_HISTORY_RANGE);
  }

  /**
   * Which side answers (DESIGN.md, Archivist, A32), read from the registry at ask
   * time: a connected machine's own daemon for the ranges it keeps; the archive
   * for an account (merged across machines), past 30 days, and for a machine
   * not connected. With no archivist, exactly as before it: a machine's daemon,
   * an account's machine.
   */
  async #fetchHistory(target: HistoryTarget, window: HistoryWindow): Promise<HistoryResult> {
    const daemonStep = METRICS_STEPS.find((step) => step === window.step);
    const connected = this.#isConnected(target);
    if (this.#archiveServes(target) && (target.kind === "account" || daemonStep === undefined || !connected)) {
      return this.#fetchArchived(target, window);
    }
    // No archive and no daemon step: an account chart opened with every machine asleep (`deviceId: null`) and
    // re-asked after the archivist left. A long range never reaches here, `showHistory` clamps it first.
    if (daemonStep === undefined || target.deviceId === null) return { kind: "failed", message: ARCHIVE_NO_ANSWER };
    const { from, to, names } = window;
    // Only this account's series cross the wire; a daemon that predates `labels`
    // sends every exclave's, which `#fetchFromDaemon` narrows all the same.
    const request: MetricsRequest =
      target.kind === "account"
        ? { from, to, step: daemonStep, names, labels: { account: target.accountId } }
        : { from, to, step: daemonStep, names };
    return this.#fetchFromDaemon(target, target.deviceId, request);
  }

  /** An account's series come back merged and labelled with its store key (A33), never the raw id. */
  async #fetchArchived(target: HistoryTarget, window: HistoryWindow): Promise<HistoryResult> {
    let reply: MetricsReply | null;
    let accountKey: string | null = null;
    try {
      if (target.kind === "account") {
        accountKey = await this.#client.accountStoreKey(target.accountId);
        reply = await this.#client.archiveMetrics({ ...window, account: accountKey });
      } else {
        reply = await this.#client.archiveMetrics({ ...window, machine: target.deviceId });
      }
    } catch (err) {
      if (!(err instanceof RequestFailure)) return { kind: "failed", message: "Couldn't load the history." };
      // `offline` is the client's refusal unsent: the registry shows no connected archivist.
      if (err.reason === "timeout" || err.reason === "offline") return { kind: "failed", message: ARCHIVE_NO_ANSWER };
      return { kind: "failed", message: ARCHIVE_UNDELIVERED };
    }
    if (reply === null) return { kind: "failed", message: ARCHIVE_UNREADABLE };
    if ("ok" in reply) return { kind: "failed", message: ARCHIVE_ERRORS[reply.code] };
    return { kind: "ok", series: accountKey === null ? reply.series : accountSeries(reply.series, accountKey) };
  }

  async #fetchFromDaemon(target: HistoryTarget, deviceId: string, request: MetricsRequest): Promise<HistoryResult> {
    let reply: MetricsReply | null;
    try {
      reply = await this.#client.metrics(deviceId, request);
    } catch (err) {
      // Caught whole: the caller is fire-and-forget, so a rethrow would strand the chart on "Loading…".
      if (!(err instanceof RequestFailure)) return { kind: "failed", message: "Couldn't load the history." };
      // A read has nothing to land, so the timeout line's "may have landed" would mislead.
      if (err.reason === "timeout") return { kind: "failed", message: "No answer — the machine may be asleep." };
      // The shared line is a clause meant to follow a prefix; the chart shows it alone.
      return { kind: "failed", message: sentence(failureReasonText(err)) };
    }
    if (reply === null) return { kind: "failed", message: HISTORY_UNREADABLE };
    if ("ok" in reply) return { kind: "failed", message: HISTORY_ERRORS[reply.code] };
    const series = target.kind === "account" ? accountSeries(reply.series, target.accountId) : reply.series;
    return { kind: "ok", series };
  }

  /** Always via history, so the entry pushed when the layer opened is consumed. */
  dismissLayer(): void {
    if (this.#openLayers() === 0) return;
    this.#back();
  }

  /**
   * Called from the popstate listener. Closes layers down to the depth of the
   * entry back landed on; every entry this document pushed sits above any it
   * didn't, so landing on a stale one closes them all and skips past it.
   */
  onPopState(): void {
    // Any traversal leaves the entry that was current, held or not.
    this.#held = false;
    this.#renameClosing = false;
    this.#labelClosing = false;
    this.#olderSheetClosing = false;
    // One delivered traversal, not all: a second back may still be in flight.
    this.#pendingBacks = Math.max(0, this.#pendingBacks - 1);
    const entry = layerEntry(history.state);
    const depth = entry !== null && entry.owner === this.#owner ? entry.depth : 0;
    while (this.#openLayers() > depth) this.#closeTopLayer();
    this.#skipStaleEntries();
  }

  #openLayers(): number {
    return openLayers(this.#state);
  }

  /**
   * Layers whose close was asked for by `#back` and not yet delivered: the state still counts them, and
   * their traversal pops their entry, so a `history.go` computed from the state must not pop it again.
   */
  #pendingBacks = 0;

  #back(): void {
    this.#pendingBacks += 1;
    history.back();
  }

  /** Before the patch that opens the layer, so the depth counts it. */
  #pushLayer(): void {
    const entry = { seance: "layer", owner: this.#owner, depth: this.#openLayers() + 1 };
    if (this.#held) history.replaceState(entry, "");
    else history.pushState(entry, "");
    this.#held = false;
  }

  /** A retry that ended without a verdict gives its entry back, as a dismissal would have. */
  #releaseHeld(): void {
    if (!this.#held) return;
    this.#held = false;
    // The held entry's layer is already closed in the state, so it is no pending close to net out of a go.
    history.back();
  }

  /**
   * An entry deeper than what is open is skipped back to its match: another
   * document's (its depth counts from its own base), or this one's reached by
   * Forward after its layer closed, which can't be reopened from the entry alone.
   */
  #skipStaleEntries(): void {
    const entry = layerEntry(history.state);
    if (entry === null) return;
    const stale = entry.owner === this.#owner ? entry.depth - this.#openLayers() : entry.depth;
    if (stale > 0) history.go(-stale);
  }

  #closeTopLayer(): void {
    const patch = closeTop(this.#state);
    if (patch === null) return;
    this.#patch(patch);
    if (patch.work === false) this.#older.close();
  }

  /**
   * Fleet is the phone's peer of the prompt screen: one entry over its flow (the verdict included).
   * Work is the drawer over either: one entry over the prompt flow, or over Fleet where that shows, so
   * back from it lands on the screen it slid over. Whatever else sits over the target — the drawer over
   * a Fleet being opened, a sheet, a dialog — closes in one patch, so the change is one screen change,
   * and the lowest of their entries is kept for the target. Settings is the exception: it stays up over
   * the new screen (unsaved credentials), and back from it lands on that screen first.
   */
  #openScreen(screen: "work" | "fleet"): void {
    const opened: Partial<AppState> = screen === "work" ? { work: true } : { fleet: true };
    const base = (this.#state.verdict === null ? 0 : 1) + (screen === "work" && this.#state.fleet ? 1 : 0);
    const before = this.#openLayers();
    // Settings holds unsaved credential edits and is the modal over every screen: the screen opens
    // beneath it rather than closing it (closedOver sees the state without it).
    const patch = { ...closedOver({ ...this.#state, settings: false }, base, screen), ...opened };
    const after = openLayers({ ...this.#state, ...patch });
    const workClosed = this.#state.work && screen !== "work";
    // Counted against the entries left once the backs in flight land: the drawer opening over Fleet as a
    // dialog's close is still pending needs its own, though no more layers are open than before.
    if (after > before - this.#pendingBacks) this.#pushLayer();
    this.#patch(patch);
    if (workClosed) this.#older.close();
    const surplus = before - after - this.#pendingBacks;
    if (surplus > 0) history.go(-surplus);
  }

  /** The menu's Prompt: everything over the form closes, a verdict too, so it lands where "Back to prompt" does. */
  showPrompt(): void {
    const open = this.#openLayers() - this.#pendingBacks;
    if (open > 0) history.go(-open);
  }

  /** Toggles the Work screen's Older section; opening it reads the archive's first page. */
  toggleOlder(): void {
    this.#older.toggle();
  }

  /** The Older section's title search: shown as typed, asked for once typing pauses. */
  searchOlder(title: string): void {
    this.#older.search(title);
  }

  /** One of Older's filter sheets: a layer like the form's, so back closes it. */
  openOlderSheet(sheet: OlderSheet): void {
    if (this.#state.older.sheet === null) this.#pushLayer();
    this.#patch({ older: { ...this.#state.older, sheet } });
  }

  /** A pick on a filter sheet: Older reads again from its first page, and the sheet closes. */
  pickOlder(pick: OlderPick): void {
    this.#older.pick(pick);
    this.closeOlderSheet();
  }

  clearOlderFilters(): void {
    this.#older.clear();
  }

  loadOlder(): void {
    this.#older.loadMore();
  }

  /** Set from asking for the filter sheet's back until the traversal lands, as `#renameClosing` is. */
  #olderSheetClosing = false;

  /** The one way the app closes a filter sheet; a no-op while none is up or one is already closing. */
  closeOlderSheet(): void {
    if (this.#state.older.sheet === null || this.#olderSheetClosing) return;
    this.#olderSheetClosing = true;
    this.#back();
  }

  /** Set from asking for the rename layer's back until the traversal lands, so a second ask pops nothing more. */
  #renameClosing = false;

  /** The one way the app closes the rename dialog; a no-op while closed or already closing. */
  closeAccountRename(): void {
    if (this.#state.accounts.renaming === null || this.#renameClosing) return;
    this.#renameClosing = true;
    this.#back();
  }

  /** The rename dialog for an account: a layer like the sheets, so back closes it. */
  openAccountRename(accountId: string): void {
    const { accounts } = this.#state;
    if (accounts.renaming === null) this.#pushLayer();
    this.#patch({ accounts: { ...accounts, renaming: accountId, notice: null } });
  }

  /** Set from asking for the label layer's back until the traversal lands, as `#renameClosing` is. */
  #labelClosing = false;

  /** The one way the app closes the label dialog; a no-op while closed or already closing. */
  closeLabel(): void {
    if (this.#state.labelling === null || this.#labelClosing) return;
    this.#labelClosing = true;
    this.#back();
  }

  /** The label dialog for a task: a layer like the sheets, so back closes it. */
  openLabel(taskId: string): void {
    const { labelling } = this.#state;
    if (labelling === null) this.#pushLayer();
    this.#patch({ labelling: { taskId, saving: false, notice: null } });
  }

  /** Labels a task (blank clears it) through `amend`; true when it landed, which closes the dialog. */
  async labelTask(taskId: string, label: string): Promise<boolean> {
    const landed = await this.#queue.labelTask(taskId, label);
    if (landed && this.#state.labelling?.taskId === taskId) this.closeLabel();
    return landed;
  }

  /** Names a Claude account (blank clears it); every client shows it. True when the name landed, which closes its dialog. */
  async renameAccount(accountId: string, text: string): Promise<boolean> {
    const landed = await this.#accounts.rename(accountId, text);
    if (landed && this.#state.accounts.renaming === accountId) this.closeAccountRename();
    return landed;
  }

  #showVerdict(verdict: Verdict): void {
    if (this.#state.verdict === null) this.#pushLayer();
    this.#patch({ verdict });
  }

  /**
   * The Repo sheet's `rescan`, asked of every connected machine at once; an offline one can't
   * answer. Each machine leaves `scanning` as its own reply lands, so a slow one doesn't hold
   * the others' rows.
   */
  async rescan(): Promise<void> {
    if (this.#state.rescan.kind === "scanning") return;
    const asked = this.#state.relay.machines.filter((m) => m.connected).map((m) => m.deviceId);
    if (asked.length === 0) return;
    let pending = asked;
    const failed: string[] = [];
    this.#patch({ rescan: { kind: "scanning", deviceIds: pending } });
    await Promise.all(
      asked.map(async (deviceId) => {
        try {
          await this.#rescan(deviceId);
        } catch {
          // Its previous list stays in place — the truth we had — with the failure said inline.
          failed.push(deviceId);
        }
        pending = pending.filter((id) => id !== deviceId);
        if (pending.length > 0) this.#patch({ rescan: { kind: "scanning", deviceIds: pending } });
      }),
    );
    this.#patch({ rescan: failed.length === 0 ? RESCAN_IDLE : { kind: "failed", deviceIds: failed } });
  }

  /**
   * Closes or reopens one machine to new scheduled work (`availability`). Nothing else to apply on
   * success: the machine's next `status` carries `cl`, so the asked state is held (`sent`) meanwhile.
   * Machines are independent: only a second toggle of the same machine mid-request is dropped.
   */
  async setMachineOpen(deviceId: string, open: boolean, close: CloseKind = "drain"): Promise<void> {
    if (this.#state.availability[deviceId]?.kind === "sending") return;
    const machine = this.#state.relay.machines.find((m) => m.deviceId === deviceId);
    if (machine === undefined) {
      this.#setAvailability(deviceId, { kind: "failed", text: "This machine isn't listed right now" });
      return;
    }
    // A close is offered only to a verified drain-capable leader (an older one would fail the tasks it sends); checked again at send.
    if (!open && !deriveCloseAvailability(this.#state.relay, machine)) {
      this.#setAvailability(deviceId, {
        kind: "failed",
        text: "The scheduler can't route around a closed machine yet",
      });
      return;
    }
    // `now` is the drain's no-wait: only a daemon that asks its sessions honours it, so it is never sent to another.
    const drainNow = close === "now" && !open;
    if (drainNow && !canDrainNow(machine)) {
      this.#setAvailability(deviceId, { kind: "failed", text: "This machine can't drain now yet" });
      return;
    }
    // A daemon or leader without `softClose` would drain anyway: never sent where the sheet would not offer it.
    const soft = close === "soft" && !open;
    if (soft && !canSoftClose(this.#state.relay, machine)) {
      this.#setAvailability(deviceId, { kind: "failed", text: "This machine can't close without draining yet" });
      return;
    }
    this.#setAvailability(deviceId, { kind: "sending", open });
    try {
      const reply = await this.#client.request<AvailabilityResponse>(deviceId, "availability", {
        open,
        ...(drainNow ? { now: true } : {}),
        ...(soft ? { soft: true } : {}),
      });
      const parsed = parseAvailabilityResponse(reply);
      if (parsed === null) throw new Error("unreadable reply");
      if (!parsed.ok) throw new Error(parsed.message);
      this.#setAvailability(deviceId, { kind: "sent", open });
      const timer = setTimeout(() => {
        if (this.#state.availability[deviceId]?.kind === "sent") this.#setAvailability(deviceId, null);
      }, AVAILABILITY_HOLD_MS);
      // Bun's timer is an object that would hold a test run open; a browser's is a number.
      if (typeof timer === "object") timer.unref();
    } catch (err) {
      this.#setAvailability(deviceId, {
        kind: "failed",
        text: `Couldn't ${open ? "reopen" : closedAt(machine) === null ? "close" : "drain"} ${machine.name}: ${err instanceof Error ? err.message : String(err)}`,
      });
    }
  }

  /**
   * Reads a session's digest (`session-digest`) for its Work row's Progress block, once per opening of the block: never
   * polled, and the reply goes back to the block alone, never into app state (docs/session-view.md D1). Sent only to a
   * connected machine advertising `sessionDigest`, checked again here; null for no reply or one the parser refused.
   */
  async readSessionDigest(target: SessionDigestTarget): Promise<SessionDigestResponse | null> {
    const machine = this.#state.relay.machines.find((m) => m.deviceId === target.deviceId);
    if (
      machine === undefined ||
      !machine.connected ||
      machine.capabilities?.includes(CAPABILITIES.sessionDigest) !== true
    ) {
      return null;
    }
    try {
      const request: SessionDigestRequest = { pane: target.pane };
      return parseSessionDigestResponse(
        await this.#client.request<SessionDigestResponse>(target.deviceId, "session-digest", request),
      );
    } catch {
      return null;
    }
  }

  /**
   * One act on a live view's lease (`session-view`, docs/session-view.md D4): `open` answers the pane's `seq` and digest,
   * `renew` keeps it, `close` lets it go. Sent only to a connected machine advertising `sessionView`, checked again
   * here; null for no reply or one the parser refused. What it answers goes back to the panel alone, never into app
   * state.
   */
  async sessionView(
    target: SessionDigestTarget,
    op: SessionViewOp,
    lease: string,
  ): Promise<SessionViewResponse | null> {
    const machine = this.#state.relay.machines.find((m) => m.deviceId === target.deviceId);
    if (
      machine === undefined ||
      !machine.connected ||
      machine.capabilities?.includes(CAPABILITIES.sessionView) !== true
    ) {
      return null;
    }
    try {
      const request: SessionViewRequest = { pane: target.pane, op, lease };
      return parseSessionViewResponse(
        await this.#client.request<SessionViewResponse>(target.deviceId, "session-view", request),
      );
    } catch {
      return null;
    }
  }

  /**
   * A live view's batches for one lease, from the machine it was opened on: every app socket hears every machine's,
   * and this keeps only the panel's own. Returns the unsubscribe.
   */
  onSessionView(target: SessionDigestTarget, lease: string, listener: (event: SessionViewEvent) => void): () => void {
    return this.#client.onSessionViewEvent((event, from) => {
      if (from === target.deviceId && event.lease === lease && event.pane === target.pane) listener(event);
    });
  }

  /**
   * Names (blank clears) an untasked session's conversation on its machine (`session-tag`), from the session's Rename.
   * Offered only for a connected machine advertising `sessionTag`, checked again here. On success the machine's
   * sessions are read again, which is where the name shows; the reply is null then, else the refusal as fixed text.
   */
  async renameSession(deviceId: string, pane: string, session: string, text: string): Promise<string | null> {
    const machine = this.#state.relay.machines.find((m) => m.deviceId === deviceId);
    if (
      machine === undefined ||
      !machine.connected ||
      machine.capabilities?.includes(CAPABILITIES.sessionTag) !== true
    ) {
      return "This machine can't rename sessions right now";
    }
    let parsed: SessionTagResponse | null;
    try {
      const payload = { pane, session, key: "label", value: text.trim() };
      parsed = parseSessionTagResponse(
        await this.#client.request<SessionTagResponse>(deviceId, "session-tag", payload),
      );
    } catch {
      parsed = null;
    }
    if (parsed !== null && parsed.ok) {
      await this.#fetchSessions([deviceId]);
      return null;
    }
    // The row is stale: its session ended, moved on or now runs a task. Read again so the card stops offering the rename.
    if (parsed !== null && SESSION_GONE_CODES.has(parsed.code)) await this.#fetchSessions([deviceId]);
    return sessionTagRefusalText(parsed, machine.name);
  }

  /**
   * The owner's reply (`owner-reply`, docs/pwa-reply.md) from a Reply sheet, sent straight to the session's machine,
   * never through the leader. Sent only while the relay is open and the machine is connected and advertises
   * `ownerReply`, checked again here. `id` is the sheet's, minted per press and kept for a resend after no answer, so
   * the daemon de-duplicates a replay. A session that has ended has its machine's sessions and the queue read again, and
   * the task now carrying its work is named for the sheet to offer; nothing is forwarded on its own.
   */
  async ownerReply(target: ReplyTarget, id: string, text: string): Promise<ReplyOutcome> {
    const machine = this.#state.relay.machines.find((m) => m.deviceId === target.deviceId);
    if (
      this.#state.relay.status !== "open" ||
      machine === undefined ||
      !machine.connected ||
      machine.capabilities?.includes(CAPABILITIES.ownerReply) !== true
    ) {
      return replyUnanswered(false, target.machine);
    }
    let reply: OwnerReplyResponse | null;
    try {
      const request: OwnerReplyRequest = { id, target: target.target, text };
      reply = parseOwnerReplyResponse(
        await this.#client.request<OwnerReplyResponse>(target.deviceId, "owner-reply", request),
      );
    } catch (err) {
      // An error that is no `RequestFailure` says nothing about whether it went out, so it may have.
      const landed = !(err instanceof RequestFailure) || err.reason === "timeout" || err.reason === "dropped";
      return replyUnanswered(landed, machine.name);
    }
    // An answer this build cannot read came from the machine, which may have acted on the request.
    if (reply === null) return replyUnanswered(true, machine.name);
    if (!reply.ok && reply.code === "starting" && "task" in target.target) {
      // The daemon reads a task with no pane inside its launch grace as starting; the leader's record knows a session
      // that ended in it (a cancel, a pass), and that is no moment to wait for.
      await this.refreshQueue();
      const taskId = target.target.task;
      const queue = this.#state.queueView;
      const record = queue?.kind === "ok" ? queue.tasks.find((t) => t.id === taskId) : undefined;
      const phase = record === undefined ? null : TASK_PHASES[record.state];
      if (phase === "ended" || phase === "finished") reply = { ok: false, code: "ended", message: reply.message };
    }
    const outcome = replyOutcome(reply, target);
    if (reply.ok || (!outcome.ended && reply.code !== "moved" && reply.code !== "tasked")) return outcome;
    // The row is stale: read again so the card stops offering it.
    await this.#fetchSessions([target.deviceId]);
    if (!outcome.ended || !("task" in target.target)) return outcome;
    await this.refreshQueue();
    const queue = this.#state.queueView;
    const carrying = queue?.kind === "ok" ? carryingTask(queue.tasks, target.target.task) : null;
    if (carrying === null) return outcome;
    const at = carrying.assignment?.deviceId;
    if (at !== undefined && at !== target.deviceId) await this.#fetchSessions([at]);
    return { ...outcome, carrying: { taskId: carrying.id, name: taskTitle(carrying) } };
  }

  /**
   * Closes a session from its Queue row (docs/work.md, "Untasked row"): the graceful `despawn` the daemon takes for any
   * registered pane, the owner's existing act. The machine's sessions are read again either way; a refusal is the
   * queue's notice, as fixed text.
   */
  async closeSession(deviceId: string, pane: string): Promise<void> {
    const machine = this.#state.relay.machines.find((m) => m.deviceId === deviceId);
    if (machine === undefined || !machine.connected) {
      this.#patch({ workNotice: "That session's machine isn't connected" });
      return;
    }
    let reply: DespawnResponse | null;
    try {
      const request: DespawnRequest = { id: pane, client: "pwa" satisfies SpawnClient };
      const answered = await this.#client.request<DespawnResponse>(deviceId, "despawn", request);
      reply = "ok" in answered && typeof answered.ok === "boolean" ? answered : null;
    } catch {
      reply = null;
    }
    await this.#fetchSessions([deviceId]);
    if (reply?.ok === true) return;
    const text =
      reply?.code === "session_not_found"
        ? "That session had already ended"
        : reply?.code === "invalid_target"
          ? "That session can't be closed from here"
          : `Couldn't close the session on ${machine.name}`;
    this.#patch({ workNotice: text });
  }

  /**
   * Round now, pause or resume one machine's custodian seat (`custodian`), from its card's menu. Offered only for a
   * machine advertising `custodian`, checked again here. A pause or resume is held as asked (`sent`) until the seat's
   * `cu` says so; a refusal is shown as fixed text by its code.
   */
  async custodianControl(deviceId: string, request: CustodianRequest): Promise<void> {
    if (this.#state.custodian[deviceId]?.kind === "sending") return;
    const machine = this.#state.relay.machines.find((m) => m.deviceId === deviceId);
    if (machine?.capabilities?.includes(CAPABILITIES.custodian) !== true) {
      this.#setCustodian(deviceId, { kind: "failed", text: "This machine has no custodian" });
      return;
    }
    this.#setCustodian(deviceId, { kind: "sending", act: request.act });
    let parsed: CustodianResponse | null;
    try {
      parsed = parseCustodianResponse(await this.#client.request<CustodianResponse>(deviceId, "custodian", request));
    } catch {
      parsed = null;
    }
    if (parsed === null || !parsed.ok) {
      this.#setCustodian(deviceId, { kind: "failed", text: custodianRefusalText(parsed, machine.name, request) });
      return;
    }
    const held: DeviceCustodian = { kind: "sent", act: request.act, paused: parsed.pause !== null };
    this.#setCustodian(deviceId, held);
    // Only this act's own hold: a later act's must not be cut short by this timer.
    const timer = setTimeout(() => {
      if (this.#state.custodian[deviceId] === held) this.#setCustodian(deviceId, null);
    }, AVAILABILITY_HOLD_MS);
    // Bun's timer is an object that would hold a test run open; a browser's is a number.
    if (typeof timer === "object") timer.unref();
  }

  #setCustodian(deviceId: string, entry: DeviceCustodian | null): void {
    const rest = Object.fromEntries(Object.entries(this.#state.custodian).filter(([id]) => id !== deviceId));
    this.#patch({ custodian: entry === null ? rest : { ...rest, [deviceId]: entry } });
  }

  #setAvailability(deviceId: string, entry: DeviceAvailability | null): void {
    const rest = Object.fromEntries(Object.entries(this.#state.availability).filter(([id]) => id !== deviceId));
    this.#patch({ availability: entry === null ? rest : { ...rest, [deviceId]: entry } });
  }

  /**
   * The reply is the only report of a scan that changed nothing: the daemon
   * re-registers just when the repo set moved, so waiting for a registry push
   * would leave the row asserting the previous scan's time.
   */
  async #rescan(deviceId: string): Promise<void> {
    const reply = await this.#client.request<RescanResponse>(deviceId, "rescan", {});
    if ("ok" in reply) throw new Error(reply.code);
    // A reply this build can't read is a failed rescan, not a shorter list.
    if (this.#client.applyScan(deviceId, reply) === null) throw new Error("unreadable rescan reply");
  }

  /**
   * Every spawn is a task written to the relay's store (`createTask`), which
   * answers for itself: no leader need be up, and whichever one leads next reads
   * it. A picked machine or account is a pin on it, never a direct spawn.
   * `runNow`: a Start now, the same task with a `run-now` once it is `ready`.
   * With the socket down the task is held instead (`canHold`), and a Start now is a plain queue:
   * a `run-now` sent whenever the app next reconnects would skip the caps at a moment nobody chose.
   */
  async #submit(runNow: boolean): Promise<void> {
    const { relay } = this.#state;
    // The form hides the split while a time is set, so this is unreachable from it.
    if (runNow && formDeferred(this.#state, Date.now())) {
      this.#showVerdict(
        unqueued(
          this.#state.notBefore === null
            ? "Start now and a schedule's first time contradict each other."
            : "Start now and a not-before time contradict each other.",
        ),
      );
      return;
    }
    const holding = canHold(relay);
    if ((!holding && !deriveAutoAvailability(relay).available) || this.#state.spawning) return;
    // A resume's re-dial reconnects within a second or two (both settle windows are 1.5 s), so a tap
    // in it waits as "Queuing…" for the outcome rather than holding: holding would announce "not
    // connected" a moment before sending anyway.
    if (holding && relay.settling) {
      this.#patch({ spawning: true });
      await new Promise<void>((resolve) => {
        this.#settleWaiters.push(resolve);
      });
      this.#patch({ spawning: false });
      await this.#submit(runNow);
      return;
    }
    const first = this.#prepare();
    if (first.kind !== "ready") {
      if (first.kind === "refused") this.#showVerdict(unqueued(first.message));
      return;
    }
    let prepared = first;
    let attachments: readonly AttachmentRef[] | undefined;
    // A held task's files upload when it is sent, under the leader verified then.
    if (first.attaching && !first.holding) {
      const waited = await this.#awaitUploads();
      if (waited === null) return;
      // The wait can be long and the form stays live: whatever changed in it (prompt, pins, deps) or in the
      // relay (leader, socket) is what the task is built from, under the same checks as at the press.
      const again = this.#prepare();
      if (again.kind !== "ready" || !again.attaching) {
        this.#patch({ spawning: false });
        // A silent stop is possible here that wasn't at the press (the repo left scope during the wait).
        this.#showVerdict(
          unqueued(
            again.kind === "refused"
              ? again.message
              : "The form changed while the files uploaded and no repo is in scope now. Nothing was queued.",
          ),
        );
        return;
      }
      prepared = again;
      // A socket that dropped once the uploads were done holds the task: its stored files go with it, no manifest.
      attachments = again.holding ? undefined : waited;
    }
    const task = queuedTask(prepared.spec(attachments), Date.now());
    if (prepared.holding) {
      this.#patch({ spawning: false });
      this.#hold(task, prepared.attaching ? this.#state.attachments : []);
    } else await this.#enqueue(task, runNow);
  }

  /**
   * The checks a Queue press makes, and the spec they allow, from the form and relay as they stand now:
   * run at the press and again once uploads settle. `silent` is a stop with no verdict (no repo in scope).
   */
  #prepare():
    | { readonly kind: "refused"; readonly message: string }
    | { readonly kind: "silent" }
    | {
        readonly kind: "ready";
        readonly holding: boolean;
        readonly attaching: boolean;
        readonly spec: (attachments: readonly AttachmentRef[] | undefined) => TaskSpec;
      } {
    const { relay, form } = this.#state;
    const holding = canHold(relay);
    if (!holding && !deriveAutoAvailability(relay).available) return { kind: "silent" };
    const refused = (message: string) => ({ kind: "refused", message }) as const;
    // The leader bounds what it reads; past the bound it would skip the task, and the store's refusal blames versions.
    // The button blocks these too; a form that changed since it rendered is stopped here. Before the repo
    // check: a pin nothing satisfies leaves no repo in scope, and that silence would hide the reason.
    const problem = derivePinProblem(relay, form, this.#state.accounts.aliases);
    if (problem !== null) return refused(`${problem.text}.`);
    const repo = resolveRepo(scopedRepos(relay.machines, form), form);
    if (repo === null) return { kind: "silent" };
    const reported = form.until === "reported";
    // An older leader would drop `until` and hold a `done` edge unreadable, so neither is written to one.
    // A held task is checked when it is sent: no relay, no leader to ask.
    if (
      !holding &&
      (reported || form.after.some((dep) => dep.after === "done")) &&
      !deriveReportedAvailability(relay)
    ) {
      return refused(`${REPORTED_UNAVAILABLE} Update seanced on its machine, or pick another setting.`);
    }
    if (reported && form.prompt.trim() === "") {
      return refused("A task that settles on its done report needs a prompt: the session is told in it to report.");
    }
    // Before the attachments' own check, which speaks for files while the leader is unverified or takes none.
    const codex = deriveCodexProblem(this.#state);
    if (codex !== null) return refused(`${codex.text}.`);
    const attaching = this.#state.attachments.length > 0;
    // A held task's files are checked when it is sent (`#sendOne`), like `requires`.
    if (attaching && !holding && !deriveAttachmentsAvailability(relay)) {
      return refused(`${attachmentsRefusal(relay)}.`);
    }
    // A held task is checked when it is sent (`#sendOne`): no leader to ask now, and the registry may be stale.
    if (form.requires.length > 0 && !holding) {
      const traitsProblem = this.#requiresProblem(form.requires, relay, form.machine, form.account);
      if (traitsProblem !== null) return refused(`${traitsProblem}.`);
    }
    // A held task is checked when it is sent (`#sendOne`), like `requires`: no leader to ask now.
    const refTagsEntry = refTagsOf(this.#state.ref);
    if ("problem" in refTagsEntry) return refused(`${refTagsEntry.problem}.`);
    const tags = Object.keys(refTagsEntry.tags).length === 0 ? undefined : refTagsEntry.tags;
    if (tags !== undefined && !holding && !deriveTaskTagsAvailability(relay)) {
      return refused(`${TASK_TAGS_UNAVAILABLE}, or clear the ref.`);
    }
    const { autonomy, notBefore } = this.#state;
    const pressed = Date.now();
    // Resolved at the press, so "in 2 h" means 2 h from now however long the form sat open.
    const notBeforeAt = notBefore === null ? null : resolveNotBeforeChoice(notBefore, pressed);
    if (notBefore?.kind === "at" && notBeforeAt !== null && notBeforeAt <= pressed) {
      return refused("That time has already passed.");
    }
    // Converted at the press too, and held to the same checks the form shows (files, connection, the leader's flag).
    const repeatProblem = deriveRepeatProblem(this.#state, pressed);
    if (repeatProblem !== null) return refused(`${repeatProblem.text}.`);
    const repeated = deriveFormRepeat(this.#state, pressed);
    const repeat = repeated?.ok === true ? repeated.repeat : null;
    // A schedule's first run is its first slot from Not before on (or Not before itself, for every N hours).
    const startAt = repeated?.ok === true ? repeated.firstRun : notBeforeAt;
    const level = withAutonomy<Pick<TaskSpec, "autonomy" | "plan">>(autonomy === DEFAULT_AUTONOMY ? {} : { autonomy });
    // The form has no `plan` of its own, so the level can't contradict it; refused rather than dropped if it ever does.
    if (level === null) return refused(`${AUTONOMY_LABELS[autonomy]} can't be sent with this task's plan mode.`);
    const request = taskRequest({ ...form, worktree: worktreeFor(form, repo.origin) }, repo.origin, true);
    // The form's checks above name each refusal in its words; this is the leader's own rule, should they ever differ.
    const unsupported = codexSpecRefusal({ ...request, ...level });
    if (unsupported !== null) return refused(sentence(codexRefusalText(unsupported)));
    // Appended here so the length below is the one the leader reads; it never rewrites a prompt.
    const prompt = reported && request.prompt !== undefined ? withReportInstruction(request.prompt) : request.prompt;
    const length = prompt?.length ?? 0;
    // A task carrying files or a schedule takes a shorter prompt: either shares the record's create cap.
    const bound = attaching
      ? ATTACHMENT_LIMITS.prompt
      : repeat !== null
        ? REPEAT_LIMITS.prompt
        : TASK_REQUEST_LIMITS.prompt;
    const instruction = reported ? " (with the instruction to report, which is added)" : "";
    if (length > bound) {
      const beside = attaching ? " beside attached files" : repeat !== null ? " on a repeating task" : "";
      return refused(
        `The prompt is ${length} characters${instruction}; the scheduler takes at most ${bound}${beside}. Shorten it, or use \`seance spawn --now\` on the machine.`,
      );
    }
    // The series' prompt rides beside a pass's on a repeating successor, so its bytes are bounded too.
    if (repeat !== null && prompt !== undefined && utf8Length(prompt) > REPEAT_LIMITS.promptBytes) {
      return refused(
        `The prompt is ${utf8Length(prompt)} bytes${instruction}; a repeating task takes at most ${REPEAT_LIMITS.promptBytes}, which non-ASCII characters use up faster. Shorten it.`,
      );
    }
    // Only ids: an alias or email is display text and never goes in a record.
    const pin = {
      ...(form.machine === null ? {} : { deviceId: form.machine }),
      ...(form.account === null ? {} : { account: form.account }),
    };
    return {
      kind: "ready",
      holding,
      attaching,
      spec: (attachments) => ({
        ...request,
        // Only off the default: a `checkpoint` task's record stays what it was before levels existed.
        ...level,
        ...(prompt === undefined ? {} : { prompt }),
        ...(form.machine === null && form.account === null ? {} : { pin }),
        ...(form.requires.length === 0 ? {} : { requires: form.requires }),
        ...(tags === undefined ? {} : { tags }),
        client: "pwa" satisfies SpawnClient,
        ...(form.after.length === 0 ? {} : { deps: form.after }),
        ...(reported ? { until: form.until } : {}),
        ...(attachments === undefined ? {} : { attachments }),
        ...(startAt === null ? {} : { notBefore: startAt }),
        ...(repeat === null ? {} : { repeat }),
      }),
    };
  }

  /**
   * Why `requires` can't be written now, as a clause: the leader can't route on traits, a name no machine declares
   * (a typo, or a trait since removed), or a combination nothing the pins leave could carry. Null when it can.
   */
  #requiresProblem(
    requires: readonly string[],
    relay: AppState["relay"],
    machine: string | null,
    account: string | null,
  ): string | null {
    if (!deriveTraitsAvailability(relay)) return TRAITS_UNAVAILABLE;
    const unknown = unknownTraits(requires, relay.machines);
    if (unknown.length > 0) return unknownTraitsText(unknown, relay.machines);
    const pin = {
      ...(machine === null ? {} : { deviceId: machine }),
      ...(account === null ? {} : { account }),
    };
    const spec = { requires, ...(machine === null && account === null ? {} : { pin }) };
    return unreachableTraits(spec, relay.machines).reachable ? null : unreachableTraitsText(spec, relay.machines);
  }

  /**
   * Keeps `task` on this phone, clearing the form as a stored one does; it is sent when a registry next
   * settles. `files` leave the form with it, as they stand: a stored one stays stored, the rest wait
   * (an upload in flight is cut off, and goes again at the send).
   */
  #hold(task: Task, files: readonly PickedFile[]): void {
    const { held } = this.#state;
    if (held.length >= HELD_MAX) {
      this.#showVerdict({
        kind: "unqueued",
        message: `${HELD_MAX} tasks are held on this phone already. Discard one, or wait for the relay.`,
        mayHaveLanded: false,
      });
      return;
    }
    this.#queue.stopFollowing();
    const taken = files.map((f) =>
      f.upload.kind === "stored" || f.upload.kind === "waiting" ? f : { ...f, upload: { kind: "waiting" as const } },
    );
    this.#patch({ held: [...held, { task, files: taken, failure: null, sending: false }] });
    this.#clearFormFor(task);
    if (taken.length > 0) {
      this.#patch({ attachments: [] });
      for (const { key } of taken) this.#uploads.onRemoved(key);
      void this.refreshPreview();
    }
    this.#showVerdict({ kind: "held", task });
  }

  /** The form after `task` was stored or held: deps and `until` belong to that task. */
  #clearFormFor(task: Task): void {
    this.#disarmUndo();
    const { form } = this.#state;
    // Only the files this task carries leave the form: a retry's task names the ones it was built with.
    const sent = new Set(task.spec.attachments?.map((ref) => ref.id));
    // `refreshPreview` patched the card away while a time was set, so nothing else asks again.
    const hadNotBefore = this.#state.notBefore !== null;
    this.#patch({
      form: {
        ...form,
        prompt: "",
        after: [],
        until: "merged",
        requires: [],
      },
      autonomy: DEFAULT_AUTONOMY,
      notBefore: null,
      repeat: null,
      ref: EMPTY_REF,
      promptUndo: null,
      attachments: this.#state.attachments.filter((f) => f.upload.kind !== "stored" || !sent.has(f.upload.id)),
      attachNotice: null,
    });
    if (hadNotBefore) void this.refreshPreview();
  }

  /** Why the store refused a create, as the verdict and a held row say it. */
  #refusalText(code: StoreRefusal["code"]): string {
    const unreadable = code === "store_full" ? this.#queue.unreadableCount() : 0;
    return unreadable > 0
      ? `${sentence(storeFullUnreadableText(unreadable))} Clear them on the Work screen, then try again.`
      : sentence(storeErrorText(code));
  }

  /**
   * Sends every held task that has not failed, oldest first, one at a time. Single-flight; a task
   * retried mid-pass is picked up by the same pass. A send whose answer never came stays held
   * without a failure, and is not sent again on this socket: its resend on the next answers
   * `landedEarlier` if it had landed. One needing a verified leader (`heldNeedsLeader`) is passed
   * over until there is one, never failed on a leader that is only asleep or unverified; one past
   * `HELD_MAX_AGE_MS` is dropped unsent.
   */
  async #sendHeld(): Promise<void> {
    if (this.#sendingHeld) return;
    this.#sendingHeld = true;
    try {
      for (;;) {
        const { relay } = this.#state;
        if (relay.status !== "open" || !relay.registrySettled) return;
        // Read each turn: a socket that settled while a send was out swapped the set, and this pass serves it too.
        const tried = this.#triedOnSocket;
        this.#dropStaleHeld();
        const verified = leaderVerified(relay);
        const next = this.#state.held.find(
          (entry) =>
            entry.failure === null &&
            !entry.sending &&
            !tried.has(entry.task.id) &&
            (verified || !heldNeedsLeader(entry)),
        );
        if (next === undefined) return;
        tried.add(next.task.id);
        // oxlint-disable-next-line no-await-in-loop -- sequential on purpose: batch order, one create at a time
        await this.#sendOne(next);
      }
    } finally {
      this.#sendingHeld = false;
    }
  }

  async #sendOne(entry: HeldTask): Promise<void> {
    const { task } = entry;
    if (settlesOnReport(task) && !deriveReportedAvailability(this.#state.relay)) {
      this.#heldFailed(task, `${REPORTED_UNAVAILABLE} Try again once it does, or discard it.`);
      return;
    }
    // Held without a leader to ask, like a done report; the sealer's exclave guard still covers an older leader.
    if (task.spec.pin?.account !== undefined && derivePinAccountAvailability(this.#state.relay) !== "available") {
      this.#heldFailed(
        task,
        "The scheduler's leader doesn't take account pins yet. Update seanced on its machine, or discard it.",
      );
      return;
    }
    // An older leader holds a tagged record unreadable; checked here as the form could not (no leader to ask when held).
    if (task.spec.tags !== undefined && !deriveTaskTagsAvailability(this.#state.relay)) {
      this.#heldFailed(task, `${TASK_TAGS_UNAVAILABLE}. Try again once it does, or discard it.`);
      return;
    }
    // An older leader holds a Codex record unreadable; checked here as the form could not (no leader to ask when held).
    if (task.spec.agent !== undefined && !deriveCodexAvailability(this.#state.relay)) {
      this.#heldFailed(task, `${CODEX_UNAVAILABLE}. Try again once it does, or discard it.`);
      return;
    }
    if (
      task.spec.agent === "codex" &&
      isCodexFamily(task.spec.model) &&
      !deriveCodexFamiliesAvailability(this.#state.relay)
    ) {
      this.#heldFailed(task, CODEX_FAMILIES_UNAVAILABLE);
      return;
    }
    if (codexNeedsCheckpointLeader(task.spec) && !deriveCodexCheckpointAvailability(this.#state.relay)) {
      this.#heldFailed(task, `${CODEX_CHECKPOINT_UNAVAILABLE}. Try again once it does, or discard it.`);
      return;
    }
    if (codexNeedsSteerLeader(task.spec) && !deriveCodexSteerAvailability(this.#state.relay)) {
      this.#heldFailed(task, `${CODEX_STEER_UNAVAILABLE}. Try again once it does, or discard it.`);
      return;
    }
    // The same checks the form made, against the registry as it stands when the task is sent.
    if (task.spec.requires !== undefined) {
      const { deviceId, account } = task.spec.pin ?? {};
      const problem = this.#requiresProblem(task.spec.requires, this.#state.relay, deviceId ?? null, account ?? null);
      if (problem !== null) {
        this.#heldFailed(task, `${problem}. Edit what it requires on a new task, or discard it.`);
        return;
      }
    }
    let sent = task;
    if (entry.files.length > 0) {
      const manifest = await this.#uploadHeld(entry);
      if (manifest === null) return;
      sent = { ...task, spec: { ...task.spec, attachments: manifest } };
    } else this.#patchHeld(task.id, { sending: true });
    let reply: TaskCreated | StoreRefusal | null;
    try {
      reply = await this.#client.createTask(sent);
    } catch {
      // Timed out or dropped: it may have landed, and the resend on the next socket says which.
      this.#patchHeld(task.id, { sending: false });
      return;
    }
    if (reply === null) this.#heldFailed(task, STORE_UNREADABLE);
    else if (!reply.ok) this.#heldFailed(task, this.#refusalText(reply.code));
    else this.#heldLanded(sent);
  }

  /**
   * A held task's files, uploaded one at a time where not yet stored, each `201` kept on the held
   * entry (and so across a reload): the manifest once every file is stored and a verified leader still
   * advertises `attachments`, else null with the task failed, or left as it was to go on a later socket
   * (no answer, or a leader no longer verified). A file whose bytes this phone didn't keep fails the
   * task: it can't be sent as queued.
   */
  async #uploadHeld(entry: HeldTask): Promise<readonly AttachmentRef[] | null> {
    const { task } = entry;
    const { relay } = this.#state;
    // Checked here as the form could not: no leader to ask when the task was held.
    if (!deriveAttachmentsAvailability(relay)) {
      // Reached only under a verified leader (`heldNeedsLeader`), so this one positively takes no files.
      this.#heldFailed(task, HELD_ATTACHMENTS_UNAVAILABLE);
      return null;
    }
    if (task.spec.agent !== undefined && !deriveCodexAttachmentsAvailability(relay)) {
      this.#heldFailed(task, HELD_CODEX_ATTACHMENTS_UNAVAILABLE);
      return null;
    }
    this.#patchHeld(task.id, { sending: true });
    for (const file of entry.files) {
      if (file.upload.kind === "stored") continue;
      // oxlint-disable-next-line no-await-in-loop -- one upload at a time, as the form's
      const bytes = file.file ?? (await this.#readBytes(file.key));
      let data: Uint8Array<ArrayBuffer> | null = null;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one upload at a time, as the form's
        if (bytes !== null) data = new Uint8Array(await bytes.arrayBuffer());
      } catch {
        data = null;
      }
      if (data === null) {
        this.#heldFailed(task, HELD_FILE_UNREAD);
        return null;
      }
      // oxlint-disable-next-line no-await-in-loop -- one upload at a time, as the form's
      const reply = await this.#client.uploadAttachment(data);
      if (!reply.ok) {
        // No answer: the network that failed it is likely the socket's too, and the next socket sends it again.
        if (reply.code === "unreachable" || reply.code === "aborted") this.#patchHeld(task.id, { sending: false });
        else this.#heldFailed(task, uploadRefusalText(reply));
        return null;
      }
      const stored = { kind: "stored" as const, id: reply.id, hash: reply.hash, at: Date.now() };
      this.#patchHeldFile(task.id, file.key, stored);
    }
    const files = this.#state.held.find((held) => held.task.id === task.id)?.files ?? [];
    const manifest = manifestOf(files);
    // The uploads take time: the create goes only while a verified leader still takes files.
    if (manifest === null || manifest.length === 0 || !deriveAttachmentsAvailability(this.#state.relay)) {
      this.#patchHeld(task.id, { sending: false });
      return null;
    }
    return manifest;
  }

  #patchHeldFile(taskId: string, key: string, upload: PickedFile["upload"]): void {
    const held = this.#state.held.map((entry) =>
      entry.task.id === taskId
        ? { ...entry, files: entry.files.map((f) => (f.key === key ? { ...f, upload } : f)) }
        : entry,
    );
    this.#patch({ held });
  }

  /** Drops held tasks past the age limit, failed or waiting, and names them in `heldDropped`. */
  #dropStaleHeld(): void {
    const now = Date.now();
    const stale = this.#state.held.filter((entry) => !entry.sending && heldStale(entry.task, now));
    if (stale.length === 0) return;
    const gone = new Set(stale.map((entry) => entry.task.id));
    this.#setHeld(
      this.#state.held.filter((entry) => !gone.has(entry.task.id)),
      [...this.#state.heldDropped, ...stale.map((entry) => taskTitle(entry.task))],
    );
  }

  dismissHeldDropped(): void {
    if (this.#state.heldDropped.length > 0) this.#patch({ heldDropped: [] });
  }

  /**
   * Sets the held list when tasks may have left it without landing here (discarded, dropped, or gone
   * from another tab's write). A held verdict for one that left is closed: this tab can't tell which
   * of those it was, so it claims nothing. Closed only as the top layer, the only place it opens.
   */
  #setHeld(held: readonly HeldTask[], heldDropped: readonly string[] = this.#state.heldDropped): void {
    this.#patch({ held, heldDropped });
    const { verdict } = this.#state;
    if (verdict?.kind !== "held" || held.some((entry) => entry.task.id === verdict.task.id)) return;
    if (this.#openLayers() === 1) this.dismissLayer();
  }

  /**
   * Takes the list another tab wrote (`trackHeld`). A task this tab is sending stays, flagged, until
   * its answer: dropping it would not stop it landing. Sends what came in when this tab's relay is
   * up: the writer may have held it on a dead socket, and nothing else here would send it before
   * this tab's own reconnect. A task both send answers `landedEarlier` the second time.
   */
  adoptHeld(incoming: readonly HeldTask[]): void {
    const current = this.#state.held;
    const sending = new Set(current.filter((entry) => entry.sending).map((entry) => entry.task.id));
    const ids = new Set(incoming.map((entry) => entry.task.id));
    // The bytes this tab holds for a file stay with it: what was read from storage has none.
    const blobs = new Map(
      current.flatMap((entry) => entry.files.flatMap((f) => (f.file === null ? [] : [[f.key, f.file] as const]))),
    );
    const withBlobs = (entry: HeldTask): HeldTask =>
      entry.files.some((f) => f.file === null && blobs.has(f.key))
        ? { ...entry, files: entry.files.map((f) => ({ ...f, file: f.file ?? blobs.get(f.key) ?? null })) }
        : entry;
    const held = [
      ...incoming.map((entry) => withBlobs(sending.has(entry.task.id) ? { ...entry, sending: true } : entry)),
      ...current.filter((entry) => entry.sending && !ids.has(entry.task.id)),
    ].toSorted(heldOrder);
    const same =
      held.length === current.length &&
      held.every((entry, i) => {
        const was = current[i];
        return (
          was !== undefined &&
          was.task.id === entry.task.id &&
          was.failure === entry.failure &&
          sameFiles(was.files, entry.files)
        );
      });
    if (!same) this.#setHeld(held);
    void this.#sendHeld();
  }

  #patchHeld(taskId: string, next: Partial<Pick<HeldTask, "failure" | "sending">>): void {
    const held = this.#state.held.map((entry) => (entry.task.id === taskId ? { ...entry, ...next } : entry));
    this.#patch({ held });
  }

  #heldFailed(task: Task, failure: string): void {
    this.#patchHeld(task.id, { failure, sending: false });
    const { verdict } = this.#state;
    if (verdict?.kind !== "held" || verdict.task.id !== task.id) return;
    this.#patch({
      verdict: {
        kind: "unqueued",
        message: `${failure} It's kept on this phone: retry or discard it on the form.`,
        mayHaveLanded: false,
      },
    });
  }

  /** Stored: off the phone, and a held verdict still up for it follows it as a queued one. */
  #heldLanded(task: Task): void {
    this.#patch({ held: this.#state.held.filter((entry) => entry.task.id !== task.id) });
    const { verdict } = this.#state;
    if (verdict?.kind !== "held" || verdict.task.id !== task.id) return;
    this.#queue.stopFollowing();
    this.#patch({ verdict: { kind: "queued", task } });
    this.#queue.startFollowing(task, false);
  }

  /** Clears a held task's failure and sends it if the relay is up; otherwise it waits like any held task. */
  retryHeld(taskId: string): void {
    const entry = this.#state.held.find((candidate) => candidate.task.id === taskId);
    if (entry === undefined || entry.sending) return;
    this.#patchHeld(taskId, { failure: null });
    this.#triedOnSocket.delete(taskId);
    void this.#sendHeld();
  }

  /** Never one being sent: its create is already out, and dropping it here would not stop it landing. */
  discardHeld(taskId: string): void {
    const held = this.#state.held.filter((entry) => entry.task.id !== taskId || entry.sending);
    if (held.length !== this.#state.held.length) this.#setHeld(held);
  }

  /**
   * A Queue press with files: failed ones go again under fresh ids, and the press
   * waits until the uploads settle (`UploadQueue.settle`). Answers the manifest once
   * every file still on the form is stored, or null when nothing is to be queued (also
   * when every file was removed meanwhile), the verdict already saying why.
   */
  async #awaitUploads(): Promise<readonly AttachmentRef[] | null> {
    this.#patch({ spawning: true, awaitingUploads: true, verdict: null });
    await this.#uploads.settle();
    const { attachments: files, relay } = this.#state;
    const manifest = manifestOf(files);
    // Still spawning on success: the create follows at once, and the button must not offer a second submit between.
    if (manifest !== null && manifest.length === 0) {
      // Every file was removed during the wait: the press asked for a task with files, so it ends here.
      this.#patch({ awaitingUploads: false, spawning: false, attachNotice: "No files left. Nothing was queued." });
      return null;
    }
    if (manifest !== null) {
      this.#patch({ awaitingUploads: false });
      return manifest;
    }
    const failed = files.map((f) => f.upload).find((upload) => upload.kind === "failed");
    // Files still waiting: attaching stopped being offered mid-wait (a leader without it, or a re-dial that outlasted the wait).
    const waiting = deriveAttachmentsAvailability(relay) ? "Not every file uploaded" : attachmentsRefusal(relay);
    this.#patch({ awaitingUploads: false, spawning: false });
    this.#showVerdict(
      unqueued(
        failed?.kind === "failed"
          ? failed.message
          : `${waiting}. Nothing was queued; files already uploaded aren't sent again.`,
      ),
    );
    return null;
  }

  /**
   * Puts `task` in the store. A retry re-sends the same task: its id is the
   * key, so a put that had landed answers `landedEarlier` and cannot queue it
   * twice.
   */
  async #enqueue(task: Task, runNow: boolean): Promise<void> {
    this.#queue.stopFollowing();
    const again = runNow ? { runNow: true as const } : {};
    this.#patch({ spawning: true, verdict: null });
    try {
      const reply = await this.#client.createTask(task);
      if (reply === null) {
        this.#showVerdict({ kind: "unqueued", message: STORE_UNREADABLE, mayHaveLanded: true, retry: task, ...again });
      } else if (!reply.ok) {
        // A refusal says nothing was stored. Only a full store or a busy minute is worth asking again.
        const retryable = reply.code === "rate_limited" || reply.code === "store_full";
        this.#showVerdict({
          kind: "unqueued",
          message: this.#refusalText(reply.code),
          mayHaveLanded: false,
          ...(retryable ? { retry: task, ...again } : {}),
        });
      } else {
        this.#clearFormFor(task);
        this.#showVerdict({ kind: "queued", task });
        this.#queue.startFollowing(task, runNow);
      }
    } catch (err) {
      // An error that is no `RequestFailure` says nothing about whether it went out, so it may have.
      const failure = err instanceof RequestFailure ? err : new RequestFailure("dropped", String(err));
      // A timeout or a socket closing after the send may have come after the relay stored it.
      const mayHaveLanded = failure.reason === "timeout" || failure.reason === "dropped";
      this.#showVerdict({
        kind: "unqueued",
        message: enqueueFailureText(failure),
        mayHaveLanded,
        retry: task,
        ...again,
      });
    } finally {
      this.#patch({ spawning: false });
    }
  }

  async spawn(): Promise<void> {
    await this.#submit(false);
    this.#dropLockNotice();
  }

  /** Queues the form as `spawn` does, then asks the leader to skip the queue for it (`run-now`). */
  async startNow(): Promise<void> {
    await this.#submit(true);
    this.#dropLockNotice();
  }

  /**
   * The lock notice is true only while a press is out; one that ended must not leave it up.
   * Nothing while still spawning: a second press returns at once, the first one's lock standing.
   */
  #dropLockNotice(): void {
    if (!this.#state.spawning && this.#state.attachNotice === LOCKED_NOTICE) this.#patch({ attachNotice: null });
  }

  /** Clears the prompt and returns to the form. */
  startAnother(): void {
    this.setPrompt("");
    this.dismissLayer();
  }

  /**
   * Puts an unqueued verdict's task again. Takes the rendered verdict rather
   * than reading state: the rendered one outlives `state.verdict` by the frame a
   * view transition waits for its capture (app.tsx). The entry the verdict's
   * layer holds is kept for whatever layer the retry opens next, and given back
   * when it ends without one.
   */
  retrySpawn(verdict: Verdict): void {
    if (verdict.kind !== "unqueued") return;
    if (this.#state.verdict !== null) {
      this.#held = true;
      this.#patch({ verdict: null });
    }
    void this.retryEnqueue(verdict).finally(() => this.#releaseHeld());
  }

  /** Puts an unqueued verdict's task again; nothing to put leaves the form as the retry found it. */
  async retryEnqueue(verdict: Extract<Verdict, { kind: "unqueued" }>): Promise<void> {
    const { retry } = verdict;
    if (retry === undefined) return;
    // The leader may have changed since the first try: files go only to a verified leader that takes them.
    if (retry.spec.attachments !== undefined && !deriveAttachmentsAvailability(this.#state.relay)) {
      this.#showVerdict({ ...verdict, message: `${attachmentsRefusal(this.#state.relay)}.` });
      return;
    }
    if (
      retry.spec.attachments !== undefined &&
      retry.spec.agent !== undefined &&
      !deriveCodexAttachmentsAvailability(this.#state.relay)
    ) {
      this.#showVerdict({ ...verdict, message: `${CODEX_ATTACHMENTS_UNAVAILABLE}.` });
      return;
    }
    await this.#enqueue(retry, verdict.runNow === true);
    this.#dropLockNotice();
  }

  reconnect(): void {
    this.#client.reconnect();
  }
}
