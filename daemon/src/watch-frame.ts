// Apart from `watches.ts` so `seance mcp` (step 4's `watch_github`) loads only this and not the daemon's table (tmux,
// messaging, the launch ledger), and never reaches `log.ts`: the MCP server's stdout is its JSON-RPC channel.
import {
  isMessageId,
  isRecord,
  isWatchHead,
  parseGithubPr,
  parseGithubRepo,
  parseGithubRun,
  type WatchKind,
  type WatchTarget,
} from "@seance/shared";
import { parseDeclaredWrites, type DeclaredWrite } from "./watch-declare.ts";

export const WATCH_FRAME_VERSION = 1;

// Here rather than in `watches.ts`, so `watch_github`'s words name the table's own numbers.
export const WATCH_SESSION_MAX = 8;
/** Equal to the leader's per-device cap (`WATCH_SET_MAX`), so a full table is never refused `invalid` for its size. */
export const WATCH_MACHINE_MAX = 64;
export const WATCH_TTL_MS = 24 * 60 * 60_000;
/**
 * The least time between two notes of one repository watch. A change meanwhile is refused to the leader, which sends
 * it again with whatever has joined it: a busy repository wakes its session 12 times an hour at most.
 */
export const WATCH_REPO_GAP_MS = 5 * 60_000;

/** A session's ask to its own daemon to watch a GitHub PR, Actions run or repository (docs/gh-watch.md W1). */
export const WATCH_FRAME_KIND = "watch";

export const WATCH_REPLY_CODES = [
  /** Not a frame this daemon reads. */
  "invalid",
  /** The sender is in no live pane this daemon can bind by peer pid (or the host names no peers). */
  "unbound",
  /** No `claude` process stands on the sender's chain, so there is no session to wake. */
  "nosession",
  /** The pane has no inbox listener and none is expected, so a note could not reach the session. */
  "nolistener",
  /** Past the per-session or per-machine cap, or a watch's cap on unused declarations. */
  "too_many",
  /** The leader has no room for another watch (non-terminal for a watch already made: it stays unpolled). */
  "fleet_full",
  /** No verified scheduler leader answers. */
  "no_leader",
  /** The leader or this daemon keeps no watches (a daemon or leader that predates them). */
  "unsupported",
  /** `remove` or `declare` named no watch of this session: the same answer for a wrong id, so an id is no oracle. */
  "unknown",
  "stopping",
  /** A bug in the daemon's handling of the frame. */
  "internal",
] as const;

export type WatchReplyCode = (typeof WATCH_REPLY_CODES)[number];

export type WatchReply =
  | { readonly ok: true; readonly id: string; readonly kind: WatchKind }
  | { readonly ok: true }
  | { readonly ok: false; readonly code: WatchReplyCode };

export type WatchFrame =
  | {
      readonly op: "add";
      readonly target: WatchTarget;
      readonly head?: string;
      /** Opt-in review activity (docs/watch-comments.md P1), a PR's only. */
      readonly comments?: true;
    }
  | { readonly op: "remove"; readonly id: string }
  /** What the session itself wrote to the repository this watch is on, so its own writes do not wake it. */
  | { readonly op: "declare"; readonly id: string; readonly writes: readonly DeclaredWrite[] };

/** Routed on `kind` ahead of the `Plain` check, as messages are. */
export function isWatchFrameKind(raw: unknown): boolean {
  return isRecord(raw) && raw["kind"] === WATCH_FRAME_KIND;
}

const ADD_FIELDS: ReadonlySet<string> = new Set(["v", "kind", "op", "url", "head", "comments"]);
const REMOVE_FIELDS: ReadonlySet<string> = new Set(["v", "kind", "op", "id"]);
const DECLARE_FIELDS: ReadonlySet<string> = new Set(["v", "kind", "op", "id", "writes"]);

/**
 * No `pane`, `task` or `session` field, on purpose: the sender is bound by the kernel's peer pid and nothing it claims.
 * The URL goes through the one grammar the leader polls by, so a string outside it never reaches the table.
 */
export function parseWatchFrame(raw: unknown): WatchFrame | null {
  if (!isRecord(raw)) return null;
  if (raw["v"] !== WATCH_FRAME_VERSION || raw["kind"] !== WATCH_FRAME_KIND) return null;
  const { op } = raw;
  if (op === "remove") {
    if (Object.keys(raw).some((key) => !REMOVE_FIELDS.has(key))) return null;
    const { id } = raw;
    return isMessageId(id) ? { op, id } : null;
  }
  if (op === "declare") {
    if (Object.keys(raw).some((key) => !DECLARE_FIELDS.has(key))) return null;
    const writes = parseDeclaredWrites(raw["writes"]);
    return isMessageId(raw["id"]) && writes !== null ? { op, id: raw["id"], writes } : null;
  }
  if (op !== "add") return null;
  if (Object.keys(raw).some((key) => !ADD_FIELDS.has(key))) return null;
  const { url, head, comments } = raw;
  if (typeof url !== "string") return null;
  // `true` or absent: a `false` is a sender this build does not understand, not a default.
  if (comments !== undefined && comments !== true) return null;
  const pr = parseGithubPr(url);
  if (pr !== null) {
    if (head !== undefined && !isWatchHead(head)) return null;
    return {
      op,
      target: { kind: "pr", pr },
      ...(head === undefined ? {} : { head }),
      ...(comments === true ? { comments } : {}),
    };
  }
  // Neither a run nor a repository has a head to name or review activity to opt in to.
  if (head !== undefined || comments !== undefined) return null;
  const run = parseGithubRun(url);
  if (run !== null) return { op, target: { kind: "run", run } };
  const repo = parseGithubRepo(url);
  return repo === null ? null : { op, target: { kind: "repo", repo } };
}
