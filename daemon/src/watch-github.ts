import {
  isMessageId,
  isRecord,
  isWatchHead,
  parseWatchTarget,
  WATCH_FLEET_REPOS,
  type WatchKind,
  type WatchTarget,
} from "@seance/shared";
import { exchange, LocalConnectionLost, LocalRequestFailed, LocalTimedOut, LocalUnavailable } from "./local-client.ts";
import { socketPath } from "./paths.ts";
import {
  DECLARE_CHANGES_MAX,
  DECLARE_WRITES_MAX,
  DECLARED_MAX,
  parseDeclaredWrites,
  type DeclaredWrite,
} from "./watch-declare.ts";
import {
  WATCH_FRAME_KIND,
  WATCH_FRAME_VERSION,
  WATCH_MACHINE_MAX,
  WATCH_REPLY_CODES,
  WATCH_SESSION_MAX,
  type WatchReplyCode,
} from "./watch-frame.ts";

/**
 * `seance mcp`'s `watch_github`, `declare_github_write` and `unwatch_github`: one `watch` frame on the local socket, which the daemon binds to
 * the session by the kernel's peer pid (the MCP server is a child of the session's `claude`), as `send_message` is.
 *
 * Imports nothing that logs: this runs inside `seance mcp`, whose stdout is the JSON-RPC channel. That is why the
 * frame, its codes and the caps live in `watch-frame.ts`, not the daemon's table.
 */

/**
 * The daemon's add can wait on the app-role leg's connect (10 s), the registry settle (3 s) and the leader's answer
 * (3 s), behind any earlier add of the same session. Past this the daemon may still make the watch, so it is the outer
 * bound, not a guess at the usual case.
 */
const WATCH_TIMEOUT_MS = 30_000;

export interface WatchGithubResult {
  readonly ok: boolean;
  readonly text: string;
  readonly id?: string;
  readonly kind?: WatchKind;
}

/**
 * Whether this machine's daemon and the verified leader both keep watches, and with `comments` both take review
 * activity (`CAPABILITIES.watchComments`), and for a repository `CAPABILITIES.watchRepos`; asked before an add is sent.
 */
export type WatchGate = (need: {
  readonly comments: boolean;
  readonly repo: boolean;
}) => Promise<{ readonly ok: true } | { readonly ok: false; readonly text: string }>;

export interface WatchGithubOpts {
  /** The local op socket; this machine's by default. */
  readonly path?: string;
  readonly timeoutMs?: number;
}

/** Rebuilt from the parsed parts, never the session's string, and at the 30 s floor. */
function pollYourself(target: WatchTarget): string {
  if (target.kind === "repo") {
    const { owner, repo } = target.repo;
    return `look at it yourself instead: \`gh api 'repos/${owner}/${repo}/issues?state=all&sort=updated&per_page=30'\` lists its recently updated issues and PRs (never more often than every few minutes)`;
  }
  const command =
    target.kind === "pr"
      ? `gh pr checks ${target.pr.number} -R ${target.pr.owner}/${target.pr.repo} --watch -i 30 --fail-fast`
      : `gh run watch ${target.run.id} -R ${target.run.owner}/${target.run.repo} -i 30 --exit-status`;
  return `wait on it yourself instead, in the background: \`${command}\` (never more often than every 30 s)`;
}

const UNBOUND =
  "this session is not in a tmux pane this machine's daemon can see, or this machine cannot name a socket's peer process";
const NO_SESSION = "this machine's daemon found no `claude` process above this tool, so there is no session to wake";
const NO_DAEMON = "the local daemon is not running";
const STOPPING = "this machine's daemon is stopping";
const INTERNAL = "this machine's daemon hit an error handling the watch (see its log)";
const PREDATES = "this machine's daemon keeps no watches (it predates them: `seance update`)";

const ADD_REFUSED = {
  invalid:
    "this machine's daemon or the scheduler refused the watch as unreadable or not pollable; a different build of either may be the cause (`seance update`)",
  unbound: UNBOUND,
  nosession: NO_SESSION,
  nolistener:
    "no inbox listener serves this session, so no note could reach it: its Claude account lacks the inbox mod (`seance mod install`), the session started before it was installed, or its task or listener changed while the watch was being made",
  too_many: `this session has ${WATCH_SESSION_MAX} watches, or this machine ${WATCH_MACHINE_MAX}; unwatch_github one you no longer wait on`,
  fleet_full: `the scheduler watches as many PRs, runs or repositories (${WATCH_FLEET_REPOS}) as it takes right now`,
  no_leader: "no scheduler leader answers, so nothing would read GitHub for the watch",
  unsupported: "this machine's daemon or the scheduler's leader keeps no watches (`seance update`)",
  unknown: "this machine's daemon answered an add as a removal; it may be a different build (`seance update`)",
  stopping: STOPPING,
  internal: INTERNAL,
} as const satisfies Record<WatchReplyCode, string>;

const DECLARE_REFUSED = {
  invalid: "this watch is not on a repository, so nothing you write wakes you through it; there is nothing to declare",
  unbound: UNBOUND,
  nosession: NO_SESSION,
  nolistener: "this machine's daemon refused the declaration (nolistener)",
  too_many: `this watch already holds ${DECLARED_MAX} declared writes that have not shown on GitHub; expect a note for this one`,
  fleet_full: "this machine's daemon refused the declaration (fleet_full)",
  no_leader: "this machine's daemon refused the declaration (no_leader)",
  unsupported: "this machine's daemon takes no declarations (`seance update`)",
  unknown: "this session has no such watch: it ended already, was replaced by a newer one, or another session made it",
  stopping: STOPPING,
  internal: INTERNAL,
} as const satisfies Record<WatchReplyCode, string>;

const REMOVE_REFUSED = {
  invalid: "this machine's daemon could not read the removal; it may predate watches (`seance update`)",
  unbound: UNBOUND,
  nosession: NO_SESSION,
  nolistener: "this machine's daemon refused the removal (nolistener)",
  too_many: "this machine's daemon refused the removal (too_many)",
  fleet_full: "this machine's daemon refused the removal (fleet_full)",
  no_leader: "this machine's daemon refused the removal (no_leader)",
  unsupported: PREDATES,
  unknown:
    "this session has no such watch: it ended already (its target finished, it expired or was replaced), or another session made it; nothing to remove",
  stopping: STOPPING,
  internal: INTERNAL,
} as const satisfies Record<WatchReplyCode, string>;

type Reply =
  | { readonly ok: true; readonly id?: string; readonly kind?: WatchKind }
  | { readonly ok: false; readonly code: WatchReplyCode };

function parseReply(raw: unknown): Reply | null {
  if (!isRecord(raw)) return null;
  if (raw["ok"] === true) {
    const { id, kind } = raw;
    if (id === undefined && kind === undefined) return { ok: true };
    if (!isMessageId(id) || (kind !== "pr" && kind !== "run" && kind !== "repo")) return null;
    return { ok: true, id, kind };
  }
  const code = WATCH_REPLY_CODES.find((c) => c === raw["code"]);
  return raw["ok"] === false && code !== undefined ? { ok: false, code } : null;
}

/**
 * A step 2 daemon advertises `watches` and closes a `watch` frame as malformed, so a dropped connection, like an answer
 * that is no watch reply, is `unsupported` and the session waits on its own (DESIGN.md, "Watches", "Step 4"). A restart
 * also drops it, rarely: an add it had persisted may then still note the session, which only ends a wait early.
 * `sent` is false only when the frame never left this process.
 */
async function send(
  frame: object,
  opts: WatchGithubOpts,
): Promise<Reply | { readonly failed: string; readonly sent: boolean }> {
  let raw: unknown;
  try {
    // No restart grace: a dropped connection is reported, never retried, since a retried add could mint a second watch.
    raw = await exchange(frame, {
      path: opts.path ?? socketPath(),
      timeoutMs: opts.timeoutMs ?? WATCH_TIMEOUT_MS,
      timeoutText: "no answer from this machine's daemon",
    });
  } catch (err) {
    // Each before the class it extends.
    if (err instanceof LocalTimedOut) return { failed: err.message, sent: true };
    if (err instanceof LocalRequestFailed) return { ok: false, code: "unsupported" };
    if (err instanceof LocalConnectionLost) return { ok: false, code: "unsupported" };
    if (err instanceof LocalUnavailable) return { failed: NO_DAEMON, sent: false };
    return { failed: err instanceof Error ? err.message : String(err), sent: true };
  }
  return parseReply(raw) ?? { ok: false, code: "unsupported" };
}

/**
 * A daemon of step 2 of docs/watch-comments.md advertises `watchComments` (its leader half) but its frame parser has no
 * `comments`, so it refuses such an add `invalid`: worded for what it is, with the way to wait without it.
 */
const COMMENTS_INVALID =
  "this machine's daemon does not take `comments` yet (`seance update`), or the scheduler refused the watch; call watch_github again without `comments` to wait on checks, conflicts and the merge alone";

export async function watchGithub(
  request: { readonly url: string; readonly head?: string; readonly comments?: boolean },
  gate: WatchGate,
  opts: WatchGithubOpts = {},
): Promise<WatchGithubResult> {
  const { url, head } = request;
  const comments = request.comments === true;
  const target = parseWatchTarget("pr", url) ?? parseWatchTarget("run", url) ?? parseWatchTarget("repo", url);
  if (target === null) {
    return {
      ok: false,
      text: "`url` is not a GitHub pull request (https://github.com/<owner>/<repo>/pull/<n>), Actions run (https://github.com/<owner>/<repo>/actions/runs/<id>) or repository (https://github.com/<owner>/<repo>) URL",
    };
  }
  if (head !== undefined && target.kind !== "pr") {
    return { ok: false, text: "`head` is for a pull request only; leave it out for a run or a repository" };
  }
  if (comments && target.kind !== "pr") {
    return { ok: false, text: "`comments` is for a pull request only; a run or a repository watch reads none" };
  }
  if (head !== undefined && !isWatchHead(head)) {
    return { ok: false, text: "`head` is not a full commit sha (40 or 64 lowercase hex characters)" };
  }
  const fallback = pollYourself(target);

  let gated: Awaited<ReturnType<WatchGate>>;
  try {
    gated = await gate({ comments, repo: target.kind === "repo" });
  } catch (err) {
    gated = { ok: false, text: err instanceof Error ? err.message : String(err) };
  }
  if (!gated.ok) return { ok: false, text: `not watched: ${gated.text}; ${fallback}` };

  const reply = await send(
    {
      v: WATCH_FRAME_VERSION,
      kind: WATCH_FRAME_KIND,
      op: "add",
      url,
      ...(head === undefined ? {} : { head }),
      ...(comments ? { comments: true } : {}),
    },
    opts,
  );
  if ("failed" in reply) {
    return {
      ok: false,
      text: reply.sent
        ? `${reply.failed}; the watch may or may not have been made: call watch_github again (the same URL replaces it), or ${fallback}`
        : `not watched: ${reply.failed}; ${fallback}`,
    };
  }
  if (!reply.ok) {
    if (reply.code === "stopping")
      return { ok: false, text: `not watched: ${STOPPING}; call again in a minute, or ${fallback}` };
    if (reply.code === "invalid" && comments) return { ok: false, text: `not watched: ${COMMENTS_INVALID}` };
    return { ok: false, text: `not watched: ${ADD_REFUSED[reply.code]}; ${fallback}` };
  }
  if (reply.id === undefined || reply.kind === undefined) {
    return { ok: false, text: `not watched: ${ADD_REFUSED.unsupported}; ${fallback}` };
  }
  if (reply.kind === "repo") {
    return {
      ok: true,
      id: reply.id,
      kind: reply.kind,
      text: `watching (repository), watch id ${reply.id}. Read the repository's state now if you have not since this call: the watch tells what changes from here on. Then end your turn: a note in this session's inbox wakes it. Changes by your own GitHub user count too, so call declare_github_write right after each write of your own. Do not poll the repository yourself meanwhile.`,
    };
  }
  return {
    ok: true,
    id: reply.id,
    kind: reply.kind,
    text: `watching (${reply.kind === "pr" ? "pull request" : "Actions run"}${comments ? ", with review activity from others" : ""}), watch id ${reply.id}. End your turn now: a note in this session's inbox wakes it when something happens. Do not poll it yourself meanwhile.`,
  };
}

/** The session's own writes to a repository it watches, so they alone do not wake it (`watch-declare.ts`). */
export async function declareGithubWrite(
  request: { readonly id: string; readonly writes: readonly unknown[] },
  opts: WatchGithubOpts = {},
): Promise<WatchGithubResult> {
  if (!isMessageId(request.id))
    return { ok: false, text: "`id` is not a watch id: it is the id watch_github answered" };
  const writes: readonly DeclaredWrite[] | null = parseDeclaredWrites(request.writes);
  if (writes === null) {
    return {
      ok: false,
      text: `\`writes\` is not readable: 1 to ${DECLARE_WRITES_MAX} of { number, changes } with at most ${DECLARE_CHANGES_MAX} changes, { number, from, to } for a push to a PR, { number, changes: ["opened"], to } for a PR you opened, or { from, to } for the default branch; shas are 7 to 64 lowercase hex characters`,
    };
  }
  const frame = { v: WATCH_FRAME_VERSION, kind: WATCH_FRAME_KIND, op: "declare", id: request.id, writes };
  const reply = await send(frame, opts);
  if ("failed" in reply) {
    return { ok: false, text: `${reply.failed}; expect a note for this write` };
  }
  if (!reply.ok) return { ok: false, text: `not declared: ${DECLARE_REFUSED[reply.code]}` };
  return {
    ok: true,
    text: "declared: these writes alone will not wake this session. Anything else that changed, on the same issue or PR too, still does.",
  };
}

export async function unwatchGithub(id: string, opts: WatchGithubOpts = {}): Promise<WatchGithubResult> {
  if (!isMessageId(id)) return { ok: false, text: "`id` is not a watch id: it is the id watch_github answered" };
  const reply = await send({ v: WATCH_FRAME_VERSION, kind: WATCH_FRAME_KIND, op: "remove", id }, opts);
  if ("failed" in reply) {
    return {
      ok: false,
      text: `${reply.failed}; ${reply.sent ? "the watch may or may not have been removed" : "nothing was sent"}`,
    };
  }
  if (!reply.ok) return { ok: false, text: REMOVE_REFUSED[reply.code] };
  return { ok: true, text: `watch ${id} removed` };
}
