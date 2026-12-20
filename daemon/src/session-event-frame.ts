// Apart from `session-events.ts` so `seance session-event`, which runs several
// times a turn in every session, loads only these and not the daemon's side
// (tmux, the launch ledger, the FFI parent walk).

import type { CarriedPush } from "@seance/shared";

export const SESSION_EVENT_VERSION = 1;

export const SESSION_EVENT_KIND = "session-event";

/**
 * The Claude settings-hook events `seance mod install` registers (`settings-hooks.ts`) and `seance session-event
 * --hook` reads (`hookFrame`): what the mod's engine events cannot see. Settings hooks run where a plugin's
 * `classic.*` hooks do not (DESIGN.md, "Settings hooks").
 */
export const SETTINGS_HOOK_EVENTS = [
  "SessionStart",
  "Stop",
  "StopFailure",
  "Elicitation",
  "ElicitationResult",
] as const;

export const SESSION_EVENT_REPLY_CODES = [
  /** Not a frame this daemon reads: wrong version, mistyped fields, nothing to report. */
  "invalid",
  /** The sender runs in no live tmux pane this daemon can see. */
  "unbound",
  /** The sender's `claude` was started by another `claude` in its pane (a `claude -p` a tool ran): not the pane's session. */
  "nested",
  /** This daemon runs no session-event ingest. */
  "unsupported",
  /** A `done` report or hand-off from a pane that carries no scheduler task: there is nothing to settle. */
  "untasked",
  /** A `done` report or hand-off for a task this daemon holds no launch of: nothing recorded, nothing sent. */
  "unrecorded",
  /** A `done` report sent but not saved: memory has it and the ledger write failed, so a restart could lose it. */
  "unwritten",
  /** A `done` report or hand-off refused because the daemon is stopping: nothing recorded, nothing sent. */
  "stopping",
  /** A hand-off from a task whose launch here noted no PR URL: there is no PR to hand over. */
  "prless",
  // The codes below are a pass's alone (`pass_to_successor`): the push `push-branch` makes for it, refused or failed.
  /** A pass from a task run in place: it has no worktree branch of its own. */
  "here",
  "dirty_worktree",
  "detached_head",
  "default_branch",
  /** The branch has no upstream and the task has a PR: the session pushes to the PR's branch itself and asks again. */
  "no_upstream",
  "push_rejected",
  "push_failed",
  /** A branch `branches` lists names a repo this machine has no clone of on the session's exclave, or a branch it lacks. */
  "repo_unknown",
  /** More than one clone of a listed repo could be meant. */
  "branch_ambiguous",
  /** More branches listed than a pass carries (`CARRIED_BRANCHES_MAX`). */
  "too_many_branches",
  /** Two listed repos resolve to the same clone's origin (a name and an origin of one repo). */
  "repo_repeated",
  /** Pushed, but this daemon could not hand the pass to the scheduler (no relay connection and no leader here). */
  "unsent",
  /** A pass whose push finished as this daemon began to stop: the branch is on origin, nothing was sent. */
  "stopping_pushed",
  /** A pass whose caller was gone (the tool call was interrupted or timed out) before it was sent: nothing was sent, and no close is armed. */
  "cancelled",
  /** A hand-off for a task whose session already passed it: a pass outranks it, and one close per pane is all there is. */
  "passed",
] as const;

/**
 * What a pass reports back: the branch and commit now on `origin`, and whether the push changed anything. No own
 * branch when it held nothing of its own beside a carried one; `carried`, the branches of other repos it pushed.
 */
export interface PassAck {
  readonly taskId: string;
  readonly remoteBranch?: string;
  readonly tip?: string;
  readonly pushed: boolean;
  readonly carried?: readonly CarriedPush[];
}

/**
 * A branch `pass_to_successor` lists (DESIGN.md, "Carried branches"): a repo by its scan-set name or origin, and a
 * local branch there. Never a path: the daemon resolves the repo in its own scan set.
 */
export interface PassBranch {
  readonly repo: string;
  readonly branch: string;
}

export type SessionEventReply =
  | { readonly ok: true; readonly pass?: PassAck }
  | { readonly ok: false; readonly code: (typeof SESSION_EVENT_REPLY_CODES)[number] };
