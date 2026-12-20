import type {
  Machine,
  PauseHold,
  QueueChanged,
  RelayState,
  SchedulerAvailability,
  Task,
  TaskReply,
  TaskSpec,
} from "@seance/shared";
import {
  DEFAULT_AUTONOMY,
  offeredSpec,
  continueOffer,
  failureReasonText,
  isSettled,
  isTransportError,
  passOffer,
  QUEUE_MAX_TASKS,
  queuedTask,
  RequestFailure,
  schedulerErrorText,
  sentence,
  storeErrorText,
  TASK_PHASES,
  taskRequest,
  withAutonomy,
  type RelayClient,
} from "@seance/shared";
import { nextReveal } from "./input-debounce.ts";
import { worktreeFor, type FollowEnd, type PreviewState, type QueueState, type TaskAction } from "./state.ts";
import { taskTitle } from "./task-title.ts";
import type { AppState } from "./view.ts";
import {
  deriveAutoAvailability,
  deriveContinueAvailability,
  deriveContinueHandoffAvailability,
  deriveCodexCheckpointAvailability,
  deriveCodexContinueAvailability,
  deriveLimitsAvailability,
  derivePassAvailability,
  deriveCarriedPassAvailability,
  deriveCodexPassAvailability,
  deriveRunNowAvailability,
  deriveTaskTagsAvailability,
  deriveRepeatAvailability,
  REPEAT_UNAVAILABLE,
  deriveTraitsAvailability,
  deriveCodexAttachmentsAvailability,
  deriveCodexAvailability,
  TASK_TAGS_UNAVAILABLE,
  previewAsked,
  resolveRepo,
  scopedRepos,
  TRAITS_UNAVAILABLE,
  listedSessions,
} from "./view.ts";

/**
 * The app's side of the scheduler, apart from `Store`'s layers, form and
 * spawns: the Work screen's reads and actions, the queued verdict's follow,
 * and the `auto` preview. What these show lives in the `AppState` its `Store`
 * holds, read and patched through the constructor's two seams; the fields here
 * are only the bookkeeping behind them (timers, read sequences, what was last
 * asked). Enqueueing stays in `Store`: its verdict is a layer.
 */

export const STORE_UNREADABLE = "Couldn't read the relay's answer. Update the app and the relay to matching versions.";

const CONTINUE_UNAVAILABLE =
  "No verified scheduler that can continue a session is leading right now. Try again once one is.";

const LIMITS_UNSUPPORTED =
  "No verified scheduler that keeps a session limit is leading right now. Try again once one is.";

const PASS_UNAVAILABLE =
  "No verified scheduler that can pass a task to a successor is leading right now. Try again once one is.";

const SCHEDULER_UNREADABLE = "Couldn't read the scheduler's answer. Update seanced and the app to matching versions.";

/** Closes the notice of a queue action whose answer never came: the leader may have acted. */
const REFRESH_HINT = "Refresh to see whether it did.";
const MAY_HAVE_LANDED = `It may have landed anyway. ${REFRESH_HINT}`;

/** A task action's refusal, or its lost answer, as the Work screen's notice words it. */
function actionReplyText(reply: { readonly ok: false; readonly code: string } | null): string {
  if (reply === null) return `${SCHEDULER_UNREADABLE} ${MAY_HAVE_LANDED}`;
  const text = sentence(schedulerErrorText(reply.code));
  return isTransportError(reply.code) ? `${text} ${MAY_HAVE_LANDED}` : text;
}

/** A Start now's refusals worth one more ask on a later `ready` sighting: the leader was changing or busy. */
const RUN_NOW_RETRYABLE: ReadonlySet<string> = new Set(["conflict", "not_leader", "not_ready"]);

/** A Start now asks `run-now` at most this often, whatever answers it gets. */
const RUN_NOW_ASKS = 2;

const RUN_NOW_BUSY = "The scheduler was busy. Use Start now on the Work screen to start it.";
const RUN_NOW_UNSUPPORTED = "This leader can't start tasks past the queue; it stays queued.";

/** Refused unsent (`shared/src/app-client.ts`): no leader heard it, so it spends no poll and proves nothing sent. */
function isLeaderless(err: unknown): boolean {
  return err instanceof RequestFailure && (err.reason === "no_leader" || err.reason === "leader_unverified");
}

/**
 * A Start now waiting to send its `run-now`. `run-now` takes only a `ready`
 * task, and an app's create is not admitted yet, so it goes on a read that
 * shows the task `ready`. In memory only: a reload leaves the task queued, as
 * a lost `run-now` would.
 */
interface StartNowIntent {
  readonly taskId: string;
  /** As last read, for the notice that names it. */
  task: Task;
  /** Reads that reach a leader still to spend before the intent lapses. */
  left: number;
  asks: number;
  /** A refusal saying the leader was changing or busy has had its one more ask. */
  retried: boolean;
  /** A `run-now` is out: sightings meanwhile ask nothing, and its answer decides what follows. */
  asking: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  /** A read found no verified leader: the next waits for one (`#leaderVerified`) rather than polling. */
  parked: boolean;
}

/**
 * A scheduler read's failure, shown alone. A read has nothing to land, so the
 * shared line's "may have landed" for a timeout or a drop would mislead.
 */
function readFailureText(err: unknown, fallback: string): string {
  if (!(err instanceof RequestFailure)) return sentence(fallback);
  if (err.reason === "timeout") return "The scheduler did not answer in time.";
  if (err.reason === "dropped") return "Lost the relay connection before the answer came.";
  return sentence(failureReasonText(err));
}

/**
 * A queued task is followed while it is still on its way to a machine: the
 * leader's `queue-changed` nudge re-reads it at once, and the verdict also
 * re-reads `queue` this often, this many times, until the task is placed or
 * settled. The poll is the fallback for a nudge that never came (a leader that
 * sends none, or one lost while the socket was down), and bounded so a task no
 * machine can take does not keep the phone asking. A poll that finds no leader
 * is not counted: the task waits in the relay's queue, and so does the verdict,
 * without polling, until a verified leader shows up (`#awaitLeader`).
 */
export const QUEUE_POLL_MS = 2_000;
export const QUEUE_POLLS = 30;

/** A preview answered `not_ready` (takeover still running) is asked again this often, this many times. */
export const PREVIEW_RETRY_MS = 1_000;
const PREVIEW_RETRIES = 10;

/** The leader refuses a named read past `QUEUE_MAX_TASKS`: one that long is read whole instead. */
function capNamed(tasks: readonly string[]): readonly string[] | null {
  return tasks.length > QUEUE_MAX_TASKS ? null : tasks;
}

/**
 * One read of a followed task: the task itself, an end (a refusal, or the
 * store saying it is gone), `missed` (no answer), `unlisted` (answered without
 * it while the store still holds it) or `waiting` (no leader to ask).
 */
type FollowRead = { readonly task: Task } | FollowEnd | "missed" | "unlisted" | "waiting";

/** How a followed task's last poll ends the verdict's follow: an end as it was, else by what the poll heard. */
function followEnd(read: FollowRead): FollowEnd {
  if (typeof read === "object" && !("task" in read)) return read;
  if (read === "missed") return { kind: "unanswered" };
  return { kind: read === "unlisted" ? "unlisted" : "stopped" };
}

/**
 * What would answer a preview: a new leader, or the same one verified at last,
 * asks again. Never "", which is what a drop resets the last-asked key to.
 */
function schedulerKey(scheduler: SchedulerAvailability): string {
  return scheduler.kind === "none" ? "none" : `${scheduler.kind}:${scheduler.deviceId}:${scheduler.term}`;
}

/**
 * What a preview reads besides the leader: who is connected and which repos
 * each holds. A status beat moves neither, so it asks nothing.
 */
function fleetKey(machines: readonly Machine[]): string {
  return machines
    .map((m) => `${m.deviceId}:${m.connected ? 1 : 0}:${m.repos.map((r) => r.origin ?? "").join(",")}`)
    .join(";");
}

/** A hold decides a preview's answer as much as the fleet does. */
function holdsKey(holds: readonly PauseHold[]): string {
  return holds.map((h) => `${h.account ?? ""}:${h.until}:${h.resumeAt ?? ""}`).join(";");
}

/**
 * Which tasks hold a machine, and how far along: a task reserved, placed or leaving moves the scores a preview read
 * (queue pressure, account pressure). A running task's own beats (needs-input and back, a flag, `doing`) move neither.
 */
function placementKey(tasks: readonly Task[]): string {
  return tasks
    .flatMap((t) => {
      const phase = TASK_PHASES[t.state];
      return phase === "dispatching" || phase === "placed" ? [`${t.id}:${phase}`] : [];
    })
    .toSorted()
    .join(";");
}

/** A presence or repo change asks the preview again after this quiet, so a registry burst asks once. */
export const PREVIEW_DEBOUNCE_MS = 500;

export class SchedulerStore {
  readonly #client: RelayClient;
  readonly #getState: () => AppState;
  readonly #patch: (next: Partial<AppState>) => void;
  /** The leader `auto` last previewed against: a new one, or one verified at last, asks again. */
  #previewedLeader = "";
  /** The fleet `auto` last previewed against (`fleetKey`). */
  #previewedFleet = "";
  #followTimer: ReturnType<typeof setTimeout> | null = null;
  /**
   * The follow's poll chain while no verified leader leads: held rather than
   * polled, since every read would be refused unsent, and taken up again by the
   * first `onOpen` that shows one. `left` is what the next `#follow` would arm.
   */
  #parked: { readonly taskId: string; readonly left: number } | null = null;
  /**
   * The one Start now in hand. A new enqueue replaces it and `dispose` ends it;
   * the verdict's follow never does, so its own read chain carries it through a
   * dismissed verdict or a follow that stopped or ran out.
   */
  #intent: StartNowIntent | null = null;
  /** The leader the Work screen last read from: a new one asks again. */
  #queueLeader = "";
  /** The socket dropped since the last catch-up read: nudges sent meanwhile are lost, so the next verified leader is read whole. */
  #queueMissed = false;
  /** A `queue-changed` came while the tab was hidden; `followed` when it could name the followed task. Read on showing. */
  #missedHidden: { readonly followed: boolean } | null = null;
  /** A nudge or reopen wanted the followed task re-read, but no verified leader could be asked yet: kept until a read goes out. */
  #followPending = false;
  /**
   * Whether the notice up now is one a queue read set. Any read that lands
   * clears it, nudged or not: only an action's notice outlives a nudge's read.
   */
  #noticeFromRead = false;
  /**
   * Whether the notice up now is a Start now's, set with the Work screen
   * closed: it outlives reads until one asked with the screen open lands.
   */
  #noticeKept = false;
  /** The queue read loop while one is out: reads are single-flight, a later ask folds into `#queueTrailing`. */
  #queueRun: Promise<void> | null = null;
  /** What to read once the one in flight settles: the union of every ask meanwhile (null names the whole queue). */
  #queueTrailing: { readonly tasks: readonly string[] | null; readonly nudged: boolean } | null = null;
  /** The view a `loading` patch replaced, restored when the read fails with nobody looking. */
  #queuePrior: QueueState | null = null;
  /** Sequence of task reads: a poll answered after a newer read landed is stale. */
  #taskReadSeq = 0;
  #taskReadApplied = 0;
  #previewRetry: ReturnType<typeof setTimeout> | null = null;
  /**
   * Wakes subscribers when the first settling needs-input task crosses `NEEDS_INPUT_SCREEN_MS`:
   * the app has no periodic render, so without it the task would stay shown as running until
   * some other change.
   */
  #revealTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(client: RelayClient, getState: () => AppState, patch: (next: Partial<AppState>) => void) {
    this.#client = client;
    this.#getState = getState;
    // A read that sets the notice marks it as its own after patching, as a Start now's note marks it kept;
    // every other notice write unmarks both.
    this.#patch = (next) => {
      if ("workNotice" in next) {
        this.#noticeFromRead = false;
        this.#noticeKept = false;
      }
      patch(next);
      if ("queueView" in next) this.#armReveal();
    };
  }

  #armReveal(): void {
    if (this.#revealTimer !== null) clearTimeout(this.#revealTimer);
    this.#revealTimer = null;
    const view = this.#state.queueView;
    if (view?.kind !== "ok") return;
    const at = nextReveal(view.tasks, Date.now(), view.skew);
    if (at === null) return;
    // A little past, so a timer that fires early still finds the threshold crossed.
    this.#revealTimer = setTimeout(
      () => {
        this.#revealTimer = null;
        const now = this.#state.queueView;
        // A new object, so subscribers render; the task list itself is unchanged.
        if (now?.kind === "ok") this.#patch({ queueView: { ...now } });
      },
      Math.max(0, at - Date.now()) + 50,
    );
  }

  get #state(): AppState {
    return this.#getState();
  }

  /** The socket closed. */
  onDrop(): void {
    // The leader usually survives a drop unchanged, so without this a preview
    // the drop failed mid-flight would never be asked again on reconnect.
    this.#previewedLeader = "";
    this.#queueMissed = true;
  }

  /** A relay change with the socket open: `reopened` when it had been closed. */
  onOpen(relay: RelayState, reopened: boolean): void {
    // The reopen reads all of it anyway.
    if (reopened) this.#missedHidden = null;
    const refollowed = this.#catchUpQueue(relay.scheduler, reopened);
    if (relay.scheduler.kind === "ready") this.#leaderVerified(refollowed);
    if (!previewAsked(this.#state.form, this.#state.notBefore)) return;
    if (schedulerKey(relay.scheduler) !== this.#previewedLeader) void this.refreshPreview();
    else if (fleetKey(relay.machines) !== this.#previewedFleet) this.#askPreviewSoon();
  }

  /**
   * Shown again on the same socket (`reconnectIfStale` found it live): what a
   * reopen would have read, if a nudge was ignored while hidden.
   */
  onShown(relay: RelayState): void {
    const missed = this.#missedHidden;
    if (missed === null) return;
    this.#missedHidden = null;
    this.#queueMissed = true;
    const refollowed = this.#catchUpQueue(relay.scheduler, missed.followed);
    // A chain parked behind a leaderless read resumes as onOpen's does.
    if (refollowed && relay.scheduler.kind === "ready") this.#leaderVerified(true);
  }

  /**
   * Takes up whatever waited for a verified leader: the follow's polls and a Start now's reads.
   * `refollowed` when the catch-up just read the followed task: the chain re-arms on its
   * remaining budget rather than reading again in the same tick.
   */
  #leaderVerified(refollowed: boolean): void {
    const parked = this.#parked;
    if (parked !== null) {
      this.#parked = null;
      if (refollowed) this.#follow(parked.taskId, parked.left);
      else void this.#refreshTask(parked.taskId, parked.left - 1);
    }
    const intent = this.#intent;
    if (intent?.parked === true) {
      intent.parked = false;
      void this.#readForIntent(intent);
    }
  }

  /** Whether a scheduler read would go out now rather than be refused unsent. */
  #leads(): boolean {
    const { relay } = this.#state;
    return relay.status === "open" && relay.scheduler.kind === "ready";
  }

  /** Stops every timer this holds: the follow's poll, a Start now's reads, and the preview's retry or debounce. */
  dispose(): void {
    this.stopFollowing();
    this.#endIntent();
    this.stopPreviewRetry();
    if (this.#revealTimer !== null) clearTimeout(this.#revealTimer);
    this.#revealTimer = null;
  }

  /** Starts following a task just queued, with the whole poll budget; `runNow` for a Start now. */
  startFollowing(task: Task, runNow = false): void {
    // A read owed to the previous task must not land on this one's arrival.
    this.#followPending = false;
    this.#follow(task.id, QUEUE_POLLS);
    this.#endIntent();
    this.#patch({ startNowRefusal: null });
    if (!runNow) return;
    const intent: StartNowIntent = {
      taskId: task.id,
      task,
      left: QUEUE_POLLS,
      asks: 0,
      retried: false,
      asking: false,
      timer: null,
      parked: false,
    };
    this.#intent = intent;
    this.#armIntent(intent);
  }

  /**
   * What a `queue-changed` nudge would have told, once the socket was down or a
   * leader changed: nudges sent meanwhile are lost, and the merge of named ids
   * never heals a task it was not told about, so the screen reads whole again.
   */
  #catchUpQueue(scheduler: SchedulerAvailability, refollow: boolean): boolean {
    if (refollow) this.#followPending = true;
    // Only a verified leader is asked: anything else is refused unsent, which
    // tells the screen nothing its status line doesn't — and every new term is
    // unverified until its `lead-proof` lands, so asking then raised a notice
    // on each takeover. The catch-up waits for the leader to verify instead.
    if (scheduler.kind !== "ready") return false;
    const due = this.#watchesQueue() && (this.#queueMissed || schedulerKey(scheduler) !== this.#queueLeader);
    if (due) this.#queueMissed = false;
    const read = due ? this.refreshQueue(undefined, true) : null;
    // A parked follow is read here too, so the leader's arrival costs one read of it, not two.
    if (!this.#followPending && this.#parked === null) return false;
    this.#followPending = false;
    const verdict = this.#state.verdict;
    if (verdict?.kind !== "queued" || isSettled(verdict.task.state)) return false;
    void this.#followedVia(verdict.task.id, read);
    return true;
  }

  onQueueChanged(change: QueueChanged): void {
    // Read once the tab shows again: by `onShown` on a live socket, by the reopen after a re-dial.
    if (document.visibilityState !== "visible") {
      this.#missedHidden = { followed: this.#missedHidden?.followed === true || this.#namesFollowed(change) };
      return;
    }
    const read = this.#watchesQueue() ? this.refreshQueue(change.tasks, true) : null;
    const verdict = this.#state.verdict;
    if (verdict?.kind === "queued" && this.#namesFollowed(change)) void this.#followedVia(verdict.task.id, read);
  }

  #namesFollowed(change: QueueChanged): boolean {
    const verdict = this.#state.verdict;
    return (
      verdict?.kind === "queued" &&
      !isSettled(verdict.task.state) &&
      (change.tasks === undefined || change.tasks.includes(verdict.task.id))
    );
  }

  /**
   * Brings the followed task up to date: from the queue read already out for it
   * when that read lands a fresh copy, else with a read of its own (no read, or
   * one that failed or no longer lists it).
   */
  async #followedVia(taskId: string, read: Promise<void> | null): Promise<void> {
    const listed = (): Task | undefined => {
      const view = this.#state.queueView;
      return view?.kind === "ok" ? view.tasks.find((t) => t.id === taskId) : undefined;
    };
    if (read === null) return this.#refreshTask(taskId, null);
    const seq = ++this.#taskReadSeq;
    const before = listed();
    await read;
    const fresh = listed();
    if (fresh === undefined || fresh === before) return this.#refreshTask(taskId, null);
    const verdict = this.#state.verdict;
    if (verdict?.kind !== "queued" || verdict.task.id !== taskId || isSettled(verdict.task.state)) return;
    // A newer read (a `run-now` reply, a poll) landed while this one was out: its copy is the older.
    if (seq < this.#taskReadApplied) return;
    this.#taskReadApplied = seq;
    if (isSettled(fresh.state)) this.stopFollowing();
    if (fresh !== verdict.task) this.#patch({ verdict: { kind: "queued", task: fresh } });
    this.#sawTask(fresh);
  }

  /**
   * Every fresh copy of a task passes here, from the follow or the intent's own
   * reads. A Start now's `run-now` goes on a sighting of its task `ready`;
   * still `queued` or `blocked` waits for a later read, and anything else means
   * a pass placed it first (or it ended), with no queue left to skip.
   */
  #sawTask(task: Task): void {
    const refusal = this.#state.startNowRefusal;
    // A task past waiting has moved on: its refusal must not come back if a lapsed reservation returns it to `ready`.
    if (refusal?.taskId === task.id && TASK_PHASES[task.state] !== "waiting") this.#patch({ startNowRefusal: null });
    const intent = this.#intent;
    if (intent?.taskId !== task.id) return;
    intent.task = task;
    if (intent.asking || task.state === "queued" || task.state === "blocked") return;
    if (task.state === "ready") void this.#startNow(intent);
    else this.#endIntent();
  }

  #armIntent(intent: StartNowIntent): void {
    if (intent.timer !== null) clearTimeout(intent.timer);
    intent.timer = null;
    intent.parked = false;
    // Lapsed unsent: the verdict, or the Queue row, says what the task still waits for.
    if (intent.left <= 0) {
      this.#endIntent();
      return;
    }
    intent.timer = setTimeout(() => {
      intent.timer = null;
      void this.#readForIntent(intent);
    }, QUEUE_POLL_MS);
  }

  /**
   * The intent's own read, shown wherever the follow's would be. A read with no
   * leader to ask spends nothing: the task waits in the relay's queue, and so
   * does the intent.
   */
  async #readForIntent(intent: StartNowIntent): Promise<void> {
    if (this.#intent !== intent) return;
    const seq = ++this.#taskReadSeq;
    let task: Task | undefined;
    let reached = true;
    let leaderless = false;
    const led = this.#leads();
    try {
      const reply = await this.#client.queue({ tasks: [intent.taskId] });
      // An older leader ignores the filter, so the reply is searched.
      if (reply !== null && !("ok" in reply)) task = reply.tasks.find((t) => t.id === intent.taskId);
    } catch (err) {
      // A leader that was leading when this went out and still read as leaderless is the relay's `offline`: a spent poll.
      leaderless = isLeaderless(err);
      reached = led || !leaderless;
    }
    if (this.#intent !== intent) return;
    if (reached) intent.left -= 1;
    if (task !== undefined && seq >= this.#taskReadApplied) {
      this.#taskReadApplied = seq;
      this.#landTask(task);
      this.#sawTask(task);
    }
    if (this.#intent !== intent || intent.asking) return;
    // Unless one verified while the read was out, the next read waits for a leader (`#leaderVerified`).
    // Also a spent last poll: arming would end the intent unsent, forgetting the Start now.
    if (leaderless && !this.#leads() && (!reached || intent.left <= 0)) intent.parked = true;
    else this.#armIntent(intent);
  }

  /** A copy read outside the follow, newer than any shown: on its Queue row, and its verdict while unsettled. */
  #landTask(task: Task): void {
    this.#mergeTask(task);
    const verdict = this.#state.verdict;
    if (verdict?.kind !== "queued" || verdict.task.id !== task.id || verdict.task === task) return;
    if (isSettled(verdict.task.state)) return;
    if (isSettled(task.state)) this.stopFollowing();
    this.#patch({ verdict: { ...verdict, task } });
  }

  /**
   * Not through `#actOnTask`: that is single-flight for the Work screen's
   * buttons and would drop this silently behind one. No verified leader at the
   * sighting asks nothing: the intent reads on, and asks on the first `ready`
   * it sees once one leads.
   */
  async #startNow(intent: StartNowIntent): Promise<void> {
    const { relay } = this.#state;
    if (relay.status !== "open" || relay.scheduler.kind !== "ready") return;
    // The button was gated on this when drawn; the leader may have changed since.
    if (!deriveRunNowAvailability(relay)) {
      this.#endIntent(RUN_NOW_UNSUPPORTED);
      return;
    }
    intent.asks += 1;
    intent.asking = true;
    if (intent.timer !== null) clearTimeout(intent.timer);
    intent.timer = null;
    let reply: TaskReply | null;
    try {
      reply = await this.#client.runNow(intent.taskId);
    } catch (err) {
      if (this.#intent !== intent) return;
      intent.asking = false;
      if (isLeaderless(err)) this.#askAgain(intent, this.#actionFailure(err));
      else this.#endIntent(this.#actionFailure(err));
      return;
    }
    if (this.#intent !== intent) return;
    intent.asking = false;
    if (reply === null) {
      this.#endIntent(actionReplyText(null));
      return;
    }
    if (!("ok" in reply)) {
      this.#endIntent();
      // Shown as a read's would be, so a read still out cannot walk it back to `ready`.
      this.#taskReadApplied = ++this.#taskReadSeq;
      this.#landTask(reply.task);
      this.#refollow(intent.taskId);
      return;
    }
    // A pass is placing it, or a cancel or end got there first: it is on its way or over, with nothing to say.
    if (reply.code === "dispatching" || reply.code === "finished") {
      this.#endIntent();
      this.#refollow(intent.taskId);
      void this.#refreshTask(intent.taskId, null);
      return;
    }
    // The leader holds it short of `ready` (admission, deps): a later `ready` sighting asks again.
    if (reply.code === "not_waiting") {
      if (intent.asks < RUN_NOW_ASKS) this.#readOn(intent);
      else this.#endIntent();
      return;
    }
    if (RUN_NOW_RETRYABLE.has(reply.code)) this.#askAgain(intent, RUN_NOW_BUSY);
    else this.#endIntent(actionReplyText(reply));
  }

  /** One more ask on a later `ready` sighting, once; past that, `note` ends it. */
  #askAgain(intent: StartNowIntent, note: string): void {
    if (intent.retried || intent.asks >= RUN_NOW_ASKS) {
      this.#endIntent(note);
      return;
    }
    intent.retried = true;
    this.#readOn(intent);
  }

  /** Reads on after an answer with a fresh budget: the follow may have run out while it was out. */
  #readOn(intent: StartNowIntent): void {
    intent.left = QUEUE_POLLS;
    this.#armIntent(intent);
  }

  /** A task the verdict shows, on its way after a Start now: followed again with the whole budget. */
  #refollow(taskId: string): void {
    const verdict = this.#state.verdict;
    if (verdict?.kind !== "queued" || verdict.task.id !== taskId || isSettled(verdict.task.state)) return;
    if (verdict.follow !== undefined) this.#patch({ verdict: { kind: "queued", task: verdict.task } });
    this.#follow(taskId, QUEUE_POLLS);
  }

  /** Ends the Start now in hand, with `note` saying why when it ends unsent or refused. */
  #endIntent(note?: string): void {
    const intent = this.#intent;
    if (intent === null) return;
    if (intent.timer !== null) clearTimeout(intent.timer);
    intent.timer = null;
    this.#intent = null;
    if (note !== undefined) this.#startNowNote(intent.task, note);
  }

  /**
   * Where a Start now's note shows: on its task's queued verdict, else on the
   * Work screen's notice, naming the task, kept until the screen has been open
   * for a read.
   */
  #startNowNote(task: Task, message: string): void {
    const verdict = this.#state.verdict;
    if (verdict?.kind === "queued" && verdict.task.id === task.id) {
      this.#patch({ startNowRefusal: { taskId: task.id, message } });
      return;
    }
    this.#patch({ workNotice: `Couldn't start "${taskTitle(task)}" at once: ${message}` });
    this.#noticeKept = true;
  }

  /**
   * The Queue chip's attention dot reads from the list, so it is kept current
   * with the screen closed too, whenever a verified leader could answer.
   */
  #watchesQueue(): boolean {
    return (
      this.#workOnScreen() || (this.#state.relay.status === "open" && this.#state.relay.scheduler.kind === "ready")
    );
  }

  /** Debounced: each change restarts the wait. */
  #askPreviewSoon(): void {
    this.stopPreviewRetry();
    this.#previewRetry = setTimeout(() => {
      this.#previewRetry = null;
      void this.refreshPreview();
    }, PREVIEW_DEBOUNCE_MS);
  }

  #workOnScreen(): boolean {
    return this.#state.work || this.#state.wide;
  }

  /**
   * Asks the leader what it would decide for the form as it stands, reserving
   * nothing. A reply that lands after the form moved on is dropped, as a chart's is.
   */
  async refreshPreview(attempt = 0): Promise<void> {
    this.stopPreviewRetry();
    const { form, relay } = this.#state;
    this.#previewedLeader = schedulerKey(relay.scheduler);
    this.#previewedFleet = fleetKey(relay.machines);
    const repo = resolveRepo(scopedRepos(relay.machines, form), form);
    // An older leader's parser drops `agent` and would preview Claude's routing: no card, as the form says why.
    // Likewise for files beside a Codex pick: an older Codex leader never reads the preview's `attachments` flag, so it
    // would show a placement the form refuses (`deriveCodexProblem`).
    const codexUnrouted =
      form.agent !== "claude" &&
      (!deriveCodexAvailability(relay) ||
        (this.#state.attachments.length > 0 && !deriveCodexAttachmentsAvailability(relay)));
    if (
      !previewAsked(form, this.#state.notBefore) ||
      !deriveAutoAvailability(relay).available ||
      repo === null ||
      codexUnrouted
    ) {
      this.#patch({ preview: null });
      return;
    }
    // A retry keeps showing the loading card it already shows; a re-ask for the same repo keeps
    // the decision on screen, so the card holds its height instead of collapsing to one line.
    const current = this.#state.preview;
    const same = current?.repo === repo.origin ? current : null;
    const previous = same?.kind === "ok" ? same.decision : same?.kind === "loading" ? same.previous : undefined;
    const asked: PreviewState =
      attempt > 0 && same?.kind === "loading"
        ? same
        : { kind: "loading", repo: repo.origin, ...(previous === undefined ? {} : { previous }) };
    this.#patch({ preview: asked });
    let result: PreviewState;
    try {
      // A flag, never the manifest: the leader filters on it as it would route the task.
      const attaching = this.#state.attachments.length > 0 ? { attachments: true as const } : {};
      // An older leader's parser drops `requires`, so its preview would ignore traits: not sent to one.
      const { requires } = this.#state.form;
      const requiring = requires.length > 0 && deriveTraitsAvailability(relay) ? { requires } : {};
      // A Codex pick routes by its level (`codexSteer` and its login floor), so the level goes too; a Claude pick's
      // routing reads none, and its request stays as it was.
      const { autonomy } = this.#state;
      const level =
        form.agent === "claude" || autonomy === DEFAULT_AUTONOMY
          ? {}
          : (withAutonomy<Pick<TaskSpec, "autonomy" | "plan">>({ autonomy }) ?? {});
      const reply = await this.#client.routePreview({
        ...taskRequest({ ...form, worktree: worktreeFor(form, repo.origin) }, repo.origin, false),
        ...level,
        ...attaching,
        ...requiring,
      });
      if (reply === null) result = { kind: "failed", repo: repo.origin, message: SCHEDULER_UNREADABLE };
      else if ("ok" in reply) {
        // A leader that has just taken the role answers this until its takeover ends — seconds,
        // and the very moment a new leader makes the form ask — so it is waited out, not shown.
        if (reply.code === "not_ready" && attempt < PREVIEW_RETRIES) {
          if (this.#state.preview === asked) {
            this.#previewRetry = setTimeout(() => void this.refreshPreview(attempt + 1), PREVIEW_RETRY_MS);
          }
          return;
        }
        result = { kind: "failed", repo: repo.origin, message: sentence(schedulerErrorText(reply.code)) };
      } else result = { kind: "ok", repo: repo.origin, decision: reply.decision };
    } catch (err) {
      result = { kind: "failed", repo: repo.origin, message: readFailureText(err, "the preview failed") };
    }
    if (this.#state.preview !== asked) return;
    this.#patch({ preview: result });
  }

  /**
   * The preview came into view (the Queue menu opened, the card scrolled in): load and quota have moved since it was
   * asked, so it asks again, the last answer dimmed under it. One already out answers this look too.
   */
  previewLooked(): void {
    if (!previewAsked(this.#state.form, this.#state.notBefore)) return;
    if (this.#state.preview?.kind === "loading") return;
    void this.refreshPreview();
  }

  stopPreviewRetry(): void {
    if (this.#previewRetry !== null) clearTimeout(this.#previewRetry);
    this.#previewRetry = null;
  }

  /**
   * Reads the leader's queue for the screen. `tasks` merges only those ids into
   * what is shown (a `queue-changed` named them), holds always replace; without
   * it, or with nothing to merge into, the whole queue is read. Never throws: a
   * failure is the screen's to word, and a list already read stays up under it.
   * `nudged` marks a read a `queue-changed` asked for: a takeover still running
   * answers it `not_ready`, and the takeover's own nudge reads again; it also
   * leaves an action's notice standing. Reads are single-flight: an ask made
   * while one is out folds into one trailing read, which settles every caller's
   * promise, and a person's own refresh keeps its notice behaviour in the fold.
   */
  refreshQueue(tasks?: readonly string[], nudged = false): Promise<void> {
    this.#queueLeader = schedulerKey(this.#state.relay.scheduler);
    if (this.#queueRun === null) {
      const run = this.#readQueueLoop(tasks ?? null, nudged);
      this.#queueRun = run;
      return run;
    }
    const held = this.#queueTrailing;
    const union =
      tasks === undefined || (held !== null && held.tasks === null)
        ? null
        : capNamed([...new Set([...(held?.tasks ?? []), ...tasks])]);
    this.#queueTrailing = { tasks: union, nudged: nudged && (held?.nudged ?? true) };
    this.#showQueueLoading();
    return this.#queueRun;
  }

  async #readQueueLoop(tasks: readonly string[] | null, nudged: boolean): Promise<void> {
    let ask = { tasks, nudged };
    try {
      for (;;) {
        // oxlint-disable-next-line no-await-in-loop -- single-flight: one read at a time
        await this.#readQueue(ask.tasks, ask.nudged);
        const trailing = this.#queueTrailing;
        this.#queueTrailing = null;
        if (trailing === null) return;
        ask = trailing;
      }
    } finally {
      // In the same turn as the last look at `#queueTrailing`: an ask after it must start a loop of its own.
      this.#queueRun = null;
    }
  }

  /** Only while the screen is open and has no list to show: a read nobody sees leaves no `loading` behind. */
  #showQueueLoading(): void {
    const view = this.#state.queueView;
    if (!this.#workOnScreen() || (view !== null && view.kind !== "failed")) return;
    this.#queuePrior = view;
    this.#patch({ queueView: { kind: "loading" } });
  }

  async #readQueue(tasks: readonly string[] | null, nudged: boolean): Promise<void> {
    const current = this.#state.queueView;
    const named = tasks !== null && current?.kind === "ok" ? capNamed(tasks) : null;
    const watched = this.#workOnScreen();
    this.#showQueueLoading();
    let next: QueueState | { readonly notice: string } | null;
    try {
      const reply = await this.#client.queue(named === null ? {} : { tasks: named });
      if (reply === null) next = { notice: SCHEDULER_UNREADABLE };
      else if ("ok" in reply) {
        if (nudged && reply.code === "not_ready" && current?.kind === "ok") next = null;
        else next = { notice: sentence(schedulerErrorText(reply.code)) };
      } else if (named === null) {
        next = {
          kind: "ok",
          tasks: reply.tasks,
          holds: reply.holds ?? [],
          unreadable: reply.unreadable ?? [],
          idle: reply.idle ?? [],
          ...(reply.globalMax === undefined ? {} : { globalMax: reply.globalMax }),
          ...(reply.limitsUnreadable === true ? { limitsUnreadable: true as const } : {}),
          at: reply.at,
          skew: reply.at - Date.now(),
        };
      } else {
        // An older leader ignores the filter and answers its newest: only the named ids are taken.
        const fresh = reply.tasks.filter((t) => named.includes(t.id));
        const listed = this.#state.queueView;
        const absent = named.filter(
          (id) => !fresh.some((f) => f.id === id) && listed?.kind === "ok" && listed.tasks.some((t) => t.id === id),
        );
        const gone = await this.#goneFromStore(absent);
        const shown = this.#state.queueView;
        const base = shown?.kind === "ok" ? shown.tasks : [];
        const merged = base.flatMap((t) => {
          const now = fresh.find((f) => f.id === t.id);
          if (now !== undefined) return [now];
          return gone.has(t.id) ? [] : [t];
        });
        const added = fresh.filter((f) => !base.some((t) => t.id === f.id));
        // Unreadable records and idle releases come whole whatever was named, as holds do.
        next = {
          kind: "ok",
          tasks: [...added, ...merged],
          holds: reply.holds ?? [],
          unreadable: reply.unreadable ?? [],
          idle: reply.idle ?? [],
          ...(reply.globalMax === undefined ? {} : { globalMax: reply.globalMax }),
          ...(reply.limitsUnreadable === true ? { limitsUnreadable: true as const } : {}),
          at: reply.at,
          skew: reply.at - Date.now(),
        };
      }
    } catch (err) {
      next = { notice: readFailureText(err, "the queue could not be read") };
    }
    if (next !== null && !("notice" in next)) {
      const before = this.#state.queueView;
      const kept = this.#noticeKept;
      const keep = kept || (nudged && !this.#noticeFromRead);
      this.#patch({ queueView: next, ...(keep ? {} : { workNotice: null }) });
      // A Start now's note has been seen once a read asked with the screen open lands under it.
      if (kept && watched) this.#noticeKept = false;
      // Another device's pause or resume, a reset lifting a hold, or a task placed or gone (2026-12-14: a burst
      // of queuing left the preview a decision behind). A first read has nothing to compare: the preview was asked
      // under whatever stood.
      if (
        previewAsked(this.#state.form, this.#state.notBefore) &&
        before?.kind === "ok" &&
        (holdsKey(before.holds) !== holdsKey(next.holds) || placementKey(before.tasks) !== placementKey(next.tasks))
      ) {
        this.#askPreviewSoon();
      }
      return;
    }
    const view = this.#state.queueView;
    // A read nobody is looking at has no one to tell, and leaves the view as it was.
    if (next === null || !this.#workOnScreen()) {
      if (view?.kind === "loading") this.#patch({ queueView: this.#queuePrior });
      return;
    }
    // Keeps a list that was read: the status line says whether anyone is leading.
    if (view?.kind === "ok") {
      this.#patch({ workNotice: next.notice });
      this.#noticeFromRead = true;
    } else this.#patch({ queueView: { kind: "failed", message: next.notice } });
  }

  /**
   * Whether the relay's store still holds a task the leader answered without.
   * A `queue` reply can leave out a task it was asked for — its byte budget
   * drops records, and a leader lists a create only once it has read it — so
   * an answer without it says nothing either way; the store does. Null when
   * the store could not say.
   */
  async #inStore(taskId: string): Promise<boolean | null> {
    try {
      const reply = await this.#client.getTask(taskId);
      return reply === null || !reply.ok ? null : reply.task !== null;
    } catch {
      return null;
    }
  }

  /** The ids among `taskIds` the store holds no record of; one it could not answer for is kept. */
  async #goneFromStore(taskIds: readonly string[]): Promise<ReadonlySet<string>> {
    const held = await Promise.all(taskIds.map((id) => this.#inStore(id)));
    return new Set(taskIds.filter((_, i) => held[i] === false));
  }

  cancelTask(taskId: string): Promise<void> {
    return this.#actOnTask({ taskId, op: "cancel" });
  }

  /** Clears a run's schedule (`amend` with `repeat: null`): the run goes on, and no run follows it. */
  stopRepeating(taskId: string): Promise<void> {
    return this.#actOnTask({ taskId, op: "stop-repeating" });
  }

  markDone(taskId: string): Promise<void> {
    return this.#actOnTask({ taskId, op: "mark-done" });
  }

  /** Places a task the session limit alone holds, past it; the reply is the task as reserved. */
  runNow(taskId: string): Promise<void> {
    return this.#actOnTask({ taskId, op: "run-now" });
  }

  /**
   * Writes a new task that picks up a failed or cancelled one's session where it stopped (or a blocked
   * `awaiting-merge` task's, the newest of its chain), through the same `createTask` an enqueue uses: the
   * leader dispatches it to the machine the old one ran on.
   */
  continueTask(taskId: string): Promise<void> {
    return this.#actOnTask({ taskId, op: "continue" });
  }

  /**
   * Passes a running task to a successor: the leader has its machine push the branch, queues the
   * task that carries on and closes the session, and answers last, so the row stays busy until then.
   * A lost answer says it may have landed: the push, and the successor, may be there anyway.
   */
  passTask(taskId: string): Promise<void> {
    return this.#actOnTask({ taskId, op: "pass" });
  }

  async #pass(taskId: string): Promise<string | null> {
    const view = this.#state.queueView;
    const listed = view?.kind === "ok" ? view.tasks.find((t) => t.id === taskId) : undefined;
    if (listed === undefined) return "That task is no longer listed.";
    // The item was gated on this when drawn; the leader may have changed or gone since the tap.
    if (!derivePassAvailability(this.#state.relay)) return PASS_UNAVAILABLE;
    const offer = passOffer(
      listed,
      this.#state.relay.machines,
      true,
      deriveCodexPassAvailability(this.#state.relay),
      deriveCodexCheckpointAvailability(this.#state.relay),
      deriveCarriedPassAvailability(this.#state.relay),
    );
    if (!offer.ok) return sentence(offer.reason);
    const reply = await this.#client.pass(taskId);
    if (reply === null || "ok" in reply) return actionReplyText(reply);
    this.#mergeTask(reply.task);
    if (reply.successor !== null) this.#mergeTask(reply.successor);
    return null;
  }

  /**
   * Offered only to a verified leader advertising `repeat` (the menu item is gated on it); the leader may have changed
   * since the tap, and an older one refuses the key (`invalid_request`).
   */
  async #stopRepeating(taskId: string): Promise<string | null> {
    if (!deriveRepeatAvailability(this.#state.relay)) return `${REPEAT_UNAVAILABLE}.`;
    const reply = await this.#client.amend({ taskId, repeat: null });
    if (reply === null || "ok" in reply) return actionReplyText(reply);
    this.#mergeTask(reply.task);
    return null;
  }

  async #continue(taskId: string): Promise<string | null> {
    const view = this.#state.queueView;
    const listed = view?.kind === "ok" ? view.tasks.find((t) => t.id === taskId) : undefined;
    if (listed === undefined) return "That task is no longer listed.";
    // The button was gated on this when drawn; the leader may have changed or gone since the tap.
    if (!deriveContinueAvailability(this.#state.relay)) return CONTINUE_UNAVAILABLE;
    const read = listedSessions(this.#state.sessions, listed);
    const context = {
      ...(read === undefined ? {} : { listed: read }),
      now: Date.now() + (view?.kind === "ok" ? view.skew : 0),
      leaderHandoff: deriveContinueHandoffAvailability(this.#state.relay),
      leaderCodexContinue: deriveCodexContinueAvailability(this.#state.relay),
      leaderCodexCheckpoint: deriveCodexCheckpointAvailability(this.#state.relay),
    };
    const offer = continueOffer(listed, this.#state.relay.machines, view?.kind === "ok" ? view.tasks : [], context);
    if (!offer.ok) return sentence(offer.reason);
    const spec: TaskSpec = {
      ...offeredSpec(listed, offer, undefined, deriveTaskTagsAvailability(this.#state.relay)),
      client: "pwa",
    };
    // The target is exact, so no name check: a leader that cannot route on `requires` would drop it and resume anywhere.
    if (spec.requires !== undefined && !deriveTraitsAvailability(this.#state.relay))
      return sentence(TRAITS_UNAVAILABLE);
    const task = queuedTask(spec, Date.now());
    const reply = await this.#client.createTask(task);
    if (reply === null) return `${STORE_UNREADABLE} ${MAY_HAVE_LANDED}`;
    if (!reply.ok) return sentence(storeErrorText(reply.code));
    this.#mergeTask(task);
    return null;
  }

  /**
   * Sets a task's `owner.label` (blank clears it) through `amend`, taken in any state. Offered only to a verified
   * leader that takes task tags: an older one refuses the field. The dialog stays open on a refusal, with its reason.
   */
  async labelTask(taskId: string, label: string): Promise<boolean> {
    const { labelling, relay } = this.#state;
    if (labelling?.taskId !== taskId || labelling.saving) return false;
    if (!deriveTaskTagsAvailability(relay)) {
      this.#patch({ labelling: { ...labelling, notice: `${TASK_TAGS_UNAVAILABLE}.` } });
      return false;
    }
    this.#patch({ labelling: { ...labelling, saving: true, notice: null } });
    let notice: string | null = null;
    try {
      const reply = await this.#client.amend({ taskId, ownerTags: { label: label.trim() } });
      if (reply === null || "ok" in reply) notice = actionReplyText(reply);
      else this.#mergeTask(reply.task);
    } catch (err) {
      notice = this.#actionFailure(err);
    }
    const now = this.#state.labelling;
    if (now?.taskId === taskId) this.#patch({ labelling: { ...now, saving: false, notice } });
    return notice === null;
  }

  async #actOnTask(action: TaskAction): Promise<void> {
    if (this.#state.taskAction !== null) return;
    this.#patch({ taskAction: action, workNotice: null });
    let notice: string | null = null;
    try {
      if (action.op === "continue") {
        notice = await this.#continue(action.taskId);
        this.#patch({ taskAction: null, workNotice: notice });
        return;
      }
      if (action.op === "pass") {
        notice = await this.#pass(action.taskId);
        this.#patch({ taskAction: null, workNotice: notice });
        return;
      }
      if (action.op === "stop-repeating") {
        notice = await this.#stopRepeating(action.taskId);
        this.#patch({ taskAction: null, workNotice: notice });
        return;
      }
      const send = { cancel: "cancel", "mark-done": "markDone", "run-now": "runNow" } as const;
      const reply = await this.#client[send[action.op]](action.taskId);
      if (reply === null || "ok" in reply) notice = actionReplyText(reply);
      else this.#mergeTask(reply.task);
    } catch (err) {
      notice = this.#actionFailure(err);
    }
    this.#patch({ taskAction: null, workNotice: notice });
  }

  /** The reply is the task as it now stands: shown at once, before any nudge says so. */
  #mergeTask(task: Task): void {
    const view = this.#state.queueView;
    if (view?.kind !== "ok") return;
    const known = view.tasks.some((t) => t.id === task.id);
    const tasks = known ? view.tasks.map((t) => (t.id === task.id ? task : t)) : [task, ...view.tasks];
    this.#patch({ queueView: { ...view, tasks } });
  }

  #actionFailure(err: unknown): string {
    const failure = err instanceof RequestFailure ? err : new RequestFailure("dropped", String(err), "relay");
    const text = sentence(failureReasonText(failure));
    // The shared line for these two already says the request may have landed.
    return failure.reason === "timeout" || failure.reason === "dropped" ? `${text} ${REFRESH_HINT}` : text;
  }

  async pauseQueue(): Promise<void> {
    await this.#setHolds(() => this.#client.pause({ until: "resume" }), true);
  }

  async resumeQueue(account?: string): Promise<void> {
    await this.#setHolds(() => this.#client.resume(account === undefined ? {} : { account }), true);
  }

  /**
   * Sets the session limit, or lifts it with null. Offered only to a verified leader that keeps the
   * record (`deriveLimitsAvailability`): an older one would refuse the op, and what it enforces is
   * its own built-in caps, not anything this could change.
   */
  async setSessionLimit(fleet: number | null): Promise<void> {
    if (this.#state.limiting) return;
    if (!deriveLimitsAvailability(this.#state.relay)) {
      this.#patch({ workNotice: LIMITS_UNSUPPORTED });
      return;
    }
    this.#patch({ limiting: true, workNotice: null });
    let notice: string | null = null;
    try {
      const reply = await this.#client.setLimits({ fleet });
      if (reply === null) notice = `${SCHEDULER_UNREADABLE} ${MAY_HAVE_LANDED}`;
      else if ("ok" in reply) notice = sentence(schedulerErrorText(reply.code));
      else {
        const view = this.#state.queueView;
        if (view?.kind === "ok") {
          // The reply is the record as written, so an unreadable one is replaced by it.
          const { globalMax: _was, limitsUnreadable: _unreadable, ...rest } = view;
          const set = reply.limits.fleet;
          this.#patch({ queueView: { ...rest, ...(set === undefined ? {} : { globalMax: set }) } });
        }
        // What the limit held, or now holds, shows in each task's decision: read them again.
        void this.refreshQueue();
        if (previewAsked(this.#state.form, this.#state.notBefore)) void this.refreshPreview();
      }
    } catch (err) {
      notice = this.#actionFailure(err);
    }
    this.#patch({ limiting: false, workNotice: notice });
  }

  /**
   * The account card's "Open for work" switch. Closing is an account hold until resumed, which the leader applies to
   * placements only (running sessions are never touched); opening lifts the account's hold, a reset hold included.
   * A failure stays on that card, not the Work screen's notice, which a phone showing Fleet does not show.
   */
  async setAccountOpen(accountId: string, open: boolean): Promise<void> {
    if (this.#state.pausing) return;
    this.#patch({ accountOpen: { kind: "sending", accountId, open } });
    const notice = await this.#setHolds(
      () =>
        open
          ? this.#client.resume({ account: accountId })
          : this.#client.pause({ until: "resume", account: accountId }),
      false,
    );
    this.#patch({ accountOpen: notice === null ? null : { kind: "failed", accountId, text: notice } });
  }

  /** One pause or resume at a time; answers its refusal or failure as a sentence, null once the holds landed. */
  async #setHolds(
    send: () => Promise<
      { readonly holds: readonly PauseHold[] } | { readonly ok: false; readonly code: string } | null
    >,
    workNotice: boolean,
  ): Promise<string | null> {
    if (this.#state.pausing) return null;
    this.#patch({ pausing: true, ...(workNotice ? { workNotice: null } : {}) });
    let notice: string | null = null;
    try {
      const reply = await send();
      if (reply === null) notice = `${SCHEDULER_UNREADABLE} ${MAY_HAVE_LANDED}`;
      else if ("ok" in reply) notice = sentence(schedulerErrorText(reply.code));
      else {
        const view = this.#state.queueView;
        if (view?.kind === "ok") this.#patch({ queueView: { ...view, holds: reply.holds } });
        else void this.refreshQueue();
        if (previewAsked(this.#state.form, this.#state.notBefore)) void this.refreshPreview();
      }
    } catch (err) {
      notice = this.#actionFailure(err);
    }
    this.#patch({ pausing: false, ...(workNotice ? { workNotice: notice } : {}) });
    return notice;
  }

  /**
   * Discards every record the last read listed as unreadable, one at a time,
   * then reads the whole queue again, so what is still listed is what is left.
   * A record already gone is what was asked for; any other refusal, or a lost
   * answer, stops it and becomes the notice.
   */
  async discardUnreadable(): Promise<void> {
    const view = this.#state.queueView;
    if (this.#state.discarding || view?.kind !== "ok" || view.unreadable.length === 0) return;
    this.#patch({ discarding: true, workNotice: null });
    let notice: string | null = null;
    for (const { taskId, version } of view.unreadable) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one at a time: the leader serializes store writes anyway
        const reply = await this.#client.discard({ taskId, version });
        if (reply === null) notice = `${SCHEDULER_UNREADABLE} ${MAY_HAVE_LANDED}`;
        else if ("ok" in reply && reply.code !== "task_not_found") {
          const text = sentence(schedulerErrorText(reply.code));
          notice = isTransportError(reply.code) ? `${text} ${MAY_HAVE_LANDED}` : text;
        }
      } catch (err) {
        notice = this.#actionFailure(err);
      }
      if (notice !== null) break;
    }
    this.#patch({ discarding: false });
    await this.refreshQueue();
    // After the read, which clears the notice when it lands.
    if (notice !== null) this.#patch({ workNotice: notice });
  }

  /** The person closed the Work screen's notice, or its toast timed out. */
  dismissNotice(): void {
    if (this.#state.workNotice !== null) this.#patch({ workNotice: null });
  }

  /** How many unreadable records the last queue read listed; zero when there is no read to go by. */
  unreadableCount(): number {
    const view = this.#state.queueView;
    return view?.kind === "ok" ? view.unreadable.length : 0;
  }

  /** Re-reads the queued task while its verdict is up and it has not reached a machine yet. */
  #follow(taskId: string, left: number): void {
    this.#clearFollowTimer();
    if (left <= 0) return;
    this.#followTimer = setTimeout(() => {
      this.#followTimer = null;
      void this.#refreshTask(taskId, left - 1);
    }, QUEUE_POLL_MS);
  }

  /**
   * One read of the followed task. `left` is the polls still to spend after
   * this one; null is a read a nudge or a reconnect asked for, which spends
   * none and leaves the poll timer as it is.
   */
  async #refreshTask(taskId: string, left: number | null): Promise<void> {
    const showing = (): Task | null => {
      const verdict = this.#state.verdict;
      return verdict?.kind === "queued" && verdict.task.id === taskId ? verdict.task : null;
    };
    if (showing() === null) return;
    const seq = ++this.#taskReadSeq;
    let read: FollowRead;
    const led = this.#leads();
    try {
      const reply = await this.#client.queue({ tasks: [taskId] });
      if (reply === null) read = { kind: "refused", message: SCHEDULER_UNREADABLE };
      // A takeover in progress is a poll lost, not an answer: the next one hears the new leader.
      else if ("ok" in reply) {
        read =
          reply.code === "not_ready"
            ? "missed"
            : { kind: "refused", message: sentence(schedulerErrorText(reply.code)) };
      } else {
        // An older leader ignores the filter, so the reply is searched. One that lacks the task was answered
        // all the same; only the store says whether the task is gone, and the Work screen asks it the same way.
        const task = reply.tasks.find((t) => t.id === taskId);
        if (task !== undefined) read = { task };
        else {
          const stored = await this.#inStore(taskId);
          read = stored === false ? { kind: "gone" } : stored === true ? "unlisted" : "missed";
        }
      }
    } catch (err) {
      // No leader to ask is no poll spent: the task waits in the relay's queue, and so does this.
      // Unless one led when this went out: then the leaderless answer is the relay's `offline`, an ordinary missed poll
      // (re-arming it unspent would poll every interval for as long as the relay says offline).
      // The last poll falls to `waiting` too once no leader leads any more: ending there would strand the follow.
      read = isLeaderless(err) && (!led || (left === 0 && !this.#leads())) ? "waiting" : "missed";
    }
    const shown = showing();
    // A settled verdict is never walked back by a reply that was in flight when it settled.
    if (shown === null || isSettled(shown.state)) return;
    // Answered after a newer read landed: its task is older, but the poll chain it carries goes on.
    if (seq < this.#taskReadApplied) {
      if (left === null) return;
      if (read === "waiting") this.#awaitLeader(taskId, left + 1);
      else if (left > 0) this.#follow(taskId, left);
      else this.#endFollow(shown, followEnd(read));
      return;
    }
    // Only a read that carried the task is newer news than another's: a missed one says nothing.
    if (typeof read === "object" && "task" in read) {
      this.#taskReadApplied = seq;
      this.#sawTask(read.task);
    }
    const task = typeof read === "object" && "task" in read ? read.task : shown;
    if (typeof read === "object" && !("task" in read)) {
      // A nudge's refused read leaves the poll chain to ask again; a task gone from the store is final.
      if (left === null && read.kind !== "gone") return;
      this.stopFollowing();
      this.#patch({ verdict: { kind: "queued", task, follow: read } });
      return;
    }
    if (isSettled(task.state)) {
      this.stopFollowing();
      this.#patch({ verdict: { kind: "queued", task } });
      return;
    }
    if (left === null) {
      if (task !== shown) this.#patch({ verdict: { kind: "queued", task } });
      return;
    }
    if (read === "waiting") {
      this.#awaitLeader(taskId, left + 1);
      return;
    }
    if (left > 0) {
      if (task !== shown) this.#patch({ verdict: { kind: "queued", task } });
      this.#follow(taskId, left);
      return;
    }
    this.#endFollow(task, followEnd(read));
  }

  /** Out of polls: what was last known stays. A Start now still waiting reads on by itself. */
  #endFollow(task: Task, follow: FollowEnd): void {
    this.#patch({ verdict: { kind: "queued", task, follow } });
  }

  /** Ends the follow; a Start now is not its to end. */
  stopFollowing(): void {
    this.#followPending = false;
    this.#clearFollowTimer();
  }

  /**
   * No leader heard the read, so no poll was spent. Rather than poll a relay
   * that can only refuse unsent until one leads (for hours, with nobody
   * looking), the chain waits for one to verify; one that verified while the
   * read was out polls on as before.
   */
  #awaitLeader(taskId: string, left: number): void {
    if (this.#leads()) {
      this.#follow(taskId, left);
      return;
    }
    this.#clearFollowTimer();
    this.#parked = { taskId, left };
  }

  #clearFollowTimer(): void {
    if (this.#followTimer !== null) clearTimeout(this.#followTimer);
    this.#followTimer = null;
    this.#parked = null;
  }
}
