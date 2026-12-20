import {
  SCHEDULER_ERROR_CODES,
  EXIT_STATUS_MAX,
  STORE_ERROR_CODES,
  REPEAT_LIMITS,
  STORE_TOMBSTONE_MS,
  TASK_FAILURE_CODES,
  TRANSPORT_ERROR_CODES,
  type Reason,
  type SchedulerErrorCode,
  type StoreErrorCode,
  type TaskFailureCode,
  type TaskUntil,
  type TransportErrorCode,
} from "./types.ts";

/**
 * What a scheduler answer means to whoever asked, worded once for every app-role
 * surface — the PWA, `seance mcp`, any later client — so they cannot drift
 * apart. Each line is a lowercase clause; a surface that shows it alone makes
 * it a sentence (`sentence`), and adds its own next step around it.
 */

/** `host/path` → `path`: the host says nothing a person picks a repo by. A remote-less origin is its basename already. */
export function originLabel(origin: string): string {
  const slash = origin.indexOf("/");
  return slash === -1 ? origin : origin.slice(slash + 1);
}

/** Every code worded, so a new one fails the build here rather than reading blank somewhere. */
const SCHEDULER_ERROR_TEXT: Record<SchedulerErrorCode, string> = {
  not_leader: "the scheduler moved to another machine while this was on its way; try again",
  not_ready: "the scheduler is still taking over after a leader change; try again in a few seconds",
  invalid_request:
    "the scheduler refused the request as malformed — this end and the leader probably run different seanced versions",
  task_not_found: "the scheduler holds no such task",
  dispatching: "the task is starting on a machine right now; try again in a moment",
  finished: "the task has already finished",
  not_waiting: "the task is not waiting for a slot — it is still waiting on its dependencies, or already placed",
  // Not "or the pause": an older leader's `run-now`, or a pause record no one can read, keeps the queue held.
  unplaceable: "something besides the session limit keeps it from every machine — see why it waits",
  despawn_failed: "its session could not be ended — its machine refused or is offline; nothing changed",
  conflict: "the task changed while this was on its way; try again",
  reset_unknown: "no quota reading says when that account resets, so it can't wait for its reset",
  internal_error: "the scheduler hit an error",
  too_large: "the scheduler's answer was too large to send back",
  subscriptions_full: "the scheduler already holds as many push subscriptions as it keeps; remove one first",
  settings_unavailable:
    "the scheduler cannot use its settings record, so push is off there (another key, or a newer version wrote it)",
  not_running: "the task has no live session to pass on — it is waiting, lost or waiting for a merge",
  needs_input: "the task is waiting for you; answer it or cancel it first",
  here: "the task runs in place, so it has no branch of its own to pass on",
  offline: "the machine running the task is not connected; nothing changed",
  successor_unsupported: "the leader or the task's machine predates passing to a successor (needs seance update)",
  account_unknown: "the task's account is unknown, so a successor cannot say whose work it continues",
  pr_unreadable: "the scheduler could not read the task's pull request; nothing was pushed",
  pr_not_open: "the task's pull request is already merged or closed; there is nothing to pass on",
  branch_mismatch:
    "the branch the task pushes to is not its pull request's branch, or the pull request is from a fork; nothing was pushed",
  dirty_worktree: "the task's worktree holds uncommitted or untracked changes; commit them first, nothing was pushed",
  detached_head: "the task's worktree is on no branch; nothing was pushed",
  default_branch: "the task's branch is the repo's default branch, which is never pushed to; nothing was pushed",
  push_rejected: "the remote refused the push (not a fast-forward, or a protected branch); nothing was forced",
  push_failed:
    "the push failed, timed out or was refused by the repo's config, or the machine did not answer; passing again pushes nothing new if it did land",
  not_launched: "the task's machine holds no worktree launch of it, so it has no branch to push",
  pass_failed:
    "the successor could not be created, or its create went unanswered; one created anyway ends on its own with this task (done if the task merges, failed otherwise), and passing again is safe",
  branch_missing:
    "the task has an open pull request in another repo whose branch was not carried; list it in pass_to_successor's branches, nothing was passed",
  branch_ambiguous:
    "more than one checkout on the task's machine holds the branch of the task's pull request in another repo; nothing was pushed",
  too_many_branches: "the task has open pull requests in more repos than a pass carries; nothing was pushed",
  repo_unknown: "the task's machine has no clone of a repo the task has a pull request in; nothing was pushed",
  placed: "the task has already been placed on a machine, so its session has its prompt; nothing changed",
  prompt_changed: "the task's prompt changed since you read it; read it again and amend that",
  prompt_too_long: "the amended prompt would be too long for the task; nothing changed",
  append_only: "the task carries on a passed task, so its prompt can only be added to, not replaced",
  deps_changed: "what the task waits on changed since it was read; read it again and amend that; nothing changed",
  deps_successor:
    "the task carries on a passed task and waits on that task alone, so its dependencies cannot change; nothing changed",
  dep_self: "an edge names the task itself; nothing changed",
  dep_unknown:
    "an edge names a task the scheduler does not hold: a typo, or a task that finished and was pruned, which already released its dependents — leave its edge out; nothing changed",
  dep_unreadable:
    "an edge names a task whose record the scheduler cannot read, so it cannot check for a loop through it; nothing changed",
  dep_ended:
    "an edge names a task that failed or was cancelled, which would fail this one — leave it out or queue the work again; nothing changed",
  dep_cycle: "the edges would make tasks wait on each other in a loop; nothing changed",
};

/** A refusal's line; a code this build does not know is named rather than guessed at. */
export function schedulerErrorText(code: string): string {
  const known = SCHEDULER_ERROR_CODES.find((c) => c === code);
  return known === undefined
    ? `the scheduler refused it with a code this build does not know (${code})`
    : SCHEDULER_ERROR_TEXT[known];
}

const STORE_ERROR_TEXT: Record<StoreErrorCode, string> = {
  version_conflict: "an earlier attempt already stored it",
  not_leader: "the relay refused the write — this end and the relay probably run different versions",
  forbidden: "the relay refused the write — this end and the relay probably run different versions",
  invalid_request:
    "the task did not pass the checks every reader applies (a field past its bound, a batch index past the limit, or this end and the leader on different versions)",
  too_large: "the task is too large to store — shorten the prompt",
  rate_limited: "too many tasks queued from this connection in the last minute; wait a minute",
  store_full: "the queue is full; the scheduler prunes finished tasks as it runs — try again later",
};

/** A relay store refusal of an enqueue, worded once for the PWA and `seance mcp`. */
export function storeErrorText(code: string): string {
  const known = STORE_ERROR_CODES.find((c) => c === code);
  return known === undefined
    ? `the relay refused it with a code this build does not know (${code})`
    : STORE_ERROR_TEXT[known];
}

/**
 * `store_full` while the leader lists records it cannot read: those hold slots
 * no prune frees, so `storeErrorText`'s "try again later" would never come true.
 */
export function storeFullUnreadableText(unreadable: number): string {
  const records = unreadable === 1 ? "1 of its records" : `${unreadable} of its records`;
  return `the queue is full, and ${records} cannot be read (junk, or sealed under an earlier key), which no prune frees`;
}

/**
 * A transport error judges the reply, not the request: a crashed handler may have
 * got as far as acting, and `too_large` is a reply that would not fit after the
 * work was done. So the request may have landed.
 */
export function isTransportError(code: string): code is TransportErrorCode {
  return TRANSPORT_ERROR_CODES.some((c) => c === code);
}

/** One clause per routing reason, all of them: a record carries every reason that applied. */
export function reasonText(reason: Reason): string {
  switch (reason.code) {
    case "offline":
      return "offline";
    case "status_stale":
      return "no fresh status, so its load is unknown";
    case "draining":
      return "its daemon is restarting, so it takes no new tasks";
    case "closed":
      return "closed to new work";
    case "task_id_unsupported":
      return "its daemon predates task ids";
    case "exclaves_unknown":
      return "its daemon reports no exclaves";
    case "disk_low":
      return `disk nearly full (${reason.freeMib} MiB free)`;
    case "pressure_unknown":
      return "it reports no CPU or memory load";
    case "mem_high":
      return `memory nearly full (${reason.memPct}% used)`;
    case "pin_mismatch":
      return reason.field === "deviceId" ? "not the pinned machine" : "not the pinned account";
    case "avoided":
      return "the task avoids this machine";
    case "repo_absent":
      return "no clone of this repo there";
    case "carried_absent":
      return "no clone there of a repo whose branch the task carries";
    case "continue_elsewhere":
      return "the session it continues ran elsewhere";
    case "continue_clone_gone":
      return "the clone the session it continues ran in is no longer there";
    case "predecessor_account":
      return "the account whose usage ran out is not where the work goes on";
    case "continue_unsupported":
      return "its daemon can't continue a session yet (needs seance update)";
    case "attachments_unsupported":
      return "its daemon can't fetch attachments yet (needs seance update)";
    case "base_unsupported":
      return "its daemon can't stack on another task's branch yet (needs seance update)";
    case "agent_unsupported":
      return "it can't run this agent, or not with what the task asks (or its daemon is too old: seance update)";
    case "login_absent":
      return "no Codex login there";
    case "login_outdated":
      return "its Codex is too old (needs an upgrade)";
    case "login_blocked":
      return "its Codex account's usage is blocked";
    case "auth_missing":
      return "not signed in";
    case "auth_expired":
      return "its login has expired (needs /login)";
    case "skill_absent":
      return `the ${reason.skill} skill is not installed there`;
    case "trait_absent":
      return `it lacks the ${reason.trait} trait`;
    case "trait_unhealthy":
      return `its ${reason.trait} trait's probe is failing`;
    case "base_unpushed":
      return "the branch it stacks on is not pushed, and sits on another exclave";
    case "quota_unknown":
      return reason.why === "trimmed"
        ? "its account's quota was trimmed from the latest status"
        : "its account's quota has never been observed";
    case "quota_over_line": {
      const line = `${reason.window} quota would reach ${Math.round(reason.projectedPct)}%`;
      return reason.creditsSpent === true ? `${line}, and its credits are spent` : line;
    }
    case "model_not_included":
      return `its tier bills ${reason.model} to credits`;
    case "cap_reached":
      if (reason.scope === "account")
        return `${reason.inFlight} of ${reason.max} auto tasks already in flight on its account`;
      if (reason.max === 0) return "the scheduler's limit cannot be read, so nothing is placed until it is set again";
      return `${reason.inFlight} of ${reason.max} auto tasks already in flight`;
    case "paused": {
      if (reason.scope !== "account")
        return `the queue is paused ${reason.until === "reset" ? "until its quota resets" : "until resumed"}`;
      // An owner's hold is a close, like a machine's; a reset hold is a wait, never a close (TAXONOMY.md).
      return reason.until === "reset"
        ? "its account is waiting for its quota to reset"
        : "its account is closed to new work";
    }
  }
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Every scheduler-set failure worded, as for error codes. */
const TASK_FAILURE_TEXT: Record<TaskFailureCode, string> = {
  dispatch_unconfirmed:
    "its machine could not say whether the session started, so the scheduler will not start it again",
  dependency_failed: "a task it depends on failed or was cancelled",
  dependency_missing: "a task it depends on is not in the queue",
  dependency_cycle: "its dependencies wait on each other in a loop",
  lost_expired:
    "its machine stayed away too long, so the scheduler stopped waiting for it — its session may still be running there",
  merge_expired: "no merge of its pull request was seen in time, so the scheduler stopped waiting for one",
  session_failed: "its session exited with an error and reported no pull request",
  session_closed:
    "its session was gone before it exited (its window was closed, or its machine or tmux server stopped) and it reported no pull request",
  continue_expired: "the continuation was not placed in time, so the scheduler stopped waiting for it",
  pin_expired: `the machine or account it is pinned to did not take it within ${Math.round(STORE_TOMBSTONE_MS / DAY_MS)} days, so the scheduler stopped waiting for it`,
  pass_abandoned: "the task it continues finished without passing to it, so it would run beside work that moved on",
  queue_expired: `it sat in the queue over ${Math.round(STORE_TOMBSTONE_MS / DAY_MS)} days, too long to start safely`,
  repeat_limit: `${REPEAT_LIMITS.liveSeries} repeating tasks were already live, so this one did not start and will not repeat`,
};

/**
 * Signals by number, only where macOS and Linux agree: the daemon folds a signal
 * death into `128 + n` by its own host's numbering (`daemon/src/sessions.ts`), so
 * a number past these (10 is SIGUSR1 on Linux, SIGBUS on macOS) names nothing.
 */
const PORTABLE_SIGNALS: ReadonlyMap<number, string> = new Map([
  [1, "SIGHUP"],
  [2, "SIGINT"],
  [3, "SIGQUIT"],
  [4, "SIGILL"],
  [5, "SIGTRAP"],
  [6, "SIGABRT"],
  [8, "SIGFPE"],
  [9, "SIGKILL"],
  [11, "SIGSEGV"],
  [13, "SIGPIPE"],
  [14, "SIGALRM"],
  [15, "SIGTERM"],
]);

/** How a session ended, from `Task.failure.exit`: a clause after "its session", and a hint where one helps. */
export interface SessionExit {
  readonly clause: string;
  readonly hint?: string;
}

/** A status `Task.failure.exit` may hold; anything else (0, a negative, past a byte, a fraction) is no failure status. */
function failureStatus(exit: number | undefined): number | undefined {
  return exit !== undefined && Number.isInteger(exit) && exit >= 1 && exit <= EXIT_STATUS_MAX ? exit : undefined;
}

/** A status past 128 is the shell's `128 + signal`, so the session was ended from outside and wrote nothing at the end. */
export function endedBySignal(exit: number | undefined): boolean {
  const status = failureStatus(exit);
  return status !== undefined && status > 128;
}

/** What a task under `until: "reported"` lacked, beside a PR: the session's own report. */
function missing(until: TaskUntil | undefined): string {
  return until === "reported" ? "did not report done" : "reported no pull request";
}

/**
 * What `oomKill` (`Task.failure.oomKill`) makes of a SIGKILL. `true` names the
 * evidence, not the victim: an OOM kill counted in its cgroup while it died,
 * which on a unit install every session shares. `false` rules out only the
 * kernel's OOM killer — a userspace one (systemd-oomd, earlyoom) counts nothing.
 */
function sigkillHint(oomKill: boolean | undefined): string {
  if (oomKill === true) return "out of memory (the kernel's OOM killer fired as it died)";
  if (oomKill === false) return "not by the kernel's OOM killer";
  // The OOM killer sends SIGKILL; so can a person, hence "possibly".
  return "possibly out of memory";
}

/** `oomKill` is read only with a SIGKILL status, the one it is noted beside. */
export function sessionExit(exit?: number, oomKill?: boolean): SessionExit {
  const status = failureStatus(exit);
  if (status === undefined) return { clause: "exited with an error" };
  const signal = status > 128 ? PORTABLE_SIGNALS.get(status - 128) : undefined;
  if (signal === undefined) return { clause: `exited with status ${status}` };
  // Only SIGKILL cannot be caught: any other signal's status may be a process exiting on it by choice, so it never claims a kill.
  return signal === "SIGKILL"
    ? { clause: "was killed (SIGKILL)", hint: sigkillHint(oomKill) }
    : { clause: `ended on ${signal} (status ${status})` };
}

/**
 * A scheduler-set failure's line; null for any other code — a daemon's spawn refusal, or one minted later.
 * `exit` (`Task.failure.exit`) words a `session_failed` exactly, with `oomKill` (`Task.failure.oomKill`)
 * for a SIGKILL, and `until` (`TaskSpec.until`) what it lacked, as it does for a `session_closed`;
 * without `exit`, or for any other code, the line is the code's alone.
 */
export function taskFailureText(code: string, exit?: number, until?: TaskUntil, oomKill?: boolean): string | null {
  const known = TASK_FAILURE_CODES.find((c) => c === code);
  if (known === undefined) return null;
  if (known === "session_closed")
    return `its session was gone before it exited (its window was closed, or its machine or tmux server stopped) and it ${missing(until)}`;
  if (known !== "session_failed") return TASK_FAILURE_TEXT[known];
  const { clause, hint } = sessionExit(exit, oomKill);
  return `its session ${clause}${hint === undefined ? "" : `, ${hint},`} and ${missing(until)}`;
}

/** A clause shown on its own: capitalized and closed. */
export function sentence(clause: string): string {
  const text = `${clause.charAt(0).toUpperCase()}${clause.slice(1)}`;
  return /[.!?]$/u.test(text) ? text : `${text}.`;
}
