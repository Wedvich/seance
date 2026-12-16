// Apart from `session-feed.ts` so `seance session-feed`, the session-events mod's child, loads only these and not the
// daemon's side (tmux, the parent walk, the view table).
import { isRecord } from "@seance/shared";

export const SESSION_FEED_FRAME_VERSION = 1;

/**
 * The session-events mod's child's bind (docs/session-events.md SE3, SE5): it holds the connection open, and the daemon
 * writes it the pane's viewer count, one `{"viewers": n}` line on bind and at each change. Its one act is to receive
 * that number.
 */
export const SESSION_FEED_FRAME_KIND = "session-feed";

export const SESSION_FEED_REPLY_CODES = [
  /** Not a frame this daemon reads. */
  "invalid",
  /** The sender is in no live Claude pane this daemon can bind by peer pid, or no `claude` stands above it. */
  "unbound",
  /** This host names no peer, or this daemon streams no views: nothing a retry changes. */
  "unsupported",
  "stopping",
] as const;

export type SessionFeedReplyCode = (typeof SESSION_FEED_REPLY_CODES)[number];

/** The first line: the bind's answer, with the count now when bound. Every later line is `{ viewers }` alone. */
export type SessionFeedAck =
  | { readonly ok: true; readonly viewers: number }
  | { readonly ok: false; readonly code: SessionFeedReplyCode };

/** Routed on `kind` ahead of the `Plain` check, as `inbox` is. */
export function isSessionFeedFrameKind(raw: unknown): boolean {
  return isRecord(raw) && raw["kind"] === SESSION_FEED_FRAME_KIND;
}

/** Exactly `{v:1, kind:"session-feed"}`: no `pane`, so there is no claimed pane to fall back to. */
export function parseSessionFeedFrame(raw: unknown): boolean {
  return (
    isRecord(raw) &&
    Object.keys(raw).length === 2 &&
    raw["v"] === SESSION_FEED_FRAME_VERSION &&
    raw["kind"] === SESSION_FEED_FRAME_KIND
  );
}
