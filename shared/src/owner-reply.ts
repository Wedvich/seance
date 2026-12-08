/**
 * The owner's reply (docs/pwa-reply.md; DESIGN.md, "Session messages", "The owner's reply"): the op's parsers, at the
 * daemon and at a client. The wrapper the session reads is `ownerMessage` (`messages.ts`).
 */

import { isMessageId } from "./messages.ts";
import { isRecord, isTaskId } from "./parse.ts";
import { isAgentSessionId, isPaneId } from "./tags.ts";
import {
  OWNER_REPLY_ERROR_CODES,
  OWNER_REPLY_WAITING,
  type OwnerReplyRequest,
  type OwnerReplyResponse,
  type OwnerReplyTarget,
  type OwnerReplyWaiting,
} from "./types.ts";

const REQUEST_FIELDS: ReadonlySet<string> = new Set(["id", "target", "text"]);

function parseTarget(value: unknown): OwnerReplyTarget | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value);
  if (keys.length === 1 && isTaskId(value["task"])) return { task: value["task"] };
  if (keys.length === 2 && isPaneId(value["pane"]) && isAgentSessionId(value["session"])) {
    return { pane: value["pane"], session: value["session"] };
  }
  return null;
}

/**
 * `owner-reply`, at the daemon: exactly `id` (a UUID), `target` (a task id, or a pane and a conversation id, nothing
 * beside either) and `text` (a string with something besides whitespace). Null for anything else, an extra field
 * included. The text's length is the daemon's to answer (`too_long`), not a malformed request.
 */
export function parseOwnerReplyRequest(value: unknown): OwnerReplyRequest | null {
  if (!isRecord(value)) return null;
  if (Object.keys(value).some((field) => !REQUEST_FIELDS.has(field))) return null;
  const { id, text } = value;
  if (!isMessageId(id) || typeof text !== "string" || text.trim() === "") return null;
  const target = parseTarget(value["target"]);
  if (target === null) return null;
  return { id, target, text };
}

function isWaiting(value: unknown): value is OwnerReplyWaiting {
  return OWNER_REPLY_WAITING.some((w) => w === value);
}

/** An `owner-reply` answer at a client: a code or outcome it does not know reads as a failure. */
export function parseOwnerReplyResponse(value: unknown): OwnerReplyResponse | null {
  if (!isRecord(value)) return null;
  if (value["ok"] === true) {
    const outcome = value["outcome"];
    if (outcome !== "delivered" && outcome !== "sent") return null;
    const waiting = value["waiting"];
    if (waiting !== undefined && !isWaiting(waiting)) return null;
    return { ok: true, outcome, ...(waiting === undefined ? {} : { waiting }) };
  }
  const code = OWNER_REPLY_ERROR_CODES.find((c) => c === value["code"]);
  if (value["ok"] !== false || code === undefined || typeof value["message"] !== "string") return null;
  return {
    ok: false,
    code,
    message: value["message"],
    ...(value["reason"] === "nolistener" ? { reason: "nolistener" as const } : {}),
  };
}
