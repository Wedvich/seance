import { CLAUDE_LINK_REFUSALS, parseClaudeLink } from "./claude-link.ts";
import { isRemoteSessionId } from "./parse.ts";
import { isAgentSessionId } from "./tags.ts";

/**
 * An id Claude itself knows a session by, as a message may be addressed to one (DESIGN.md, "Session messages", "By the
 * session's own id"): its conversation id (a UUID; `/clear` and `/resume` move the session off it) or its remote session
 * id (`session_…`, one per `claude` process, what a claude.ai/code link names). The two shapes never overlap, so the id
 * alone says which it is. Matched whole, never by a part, and only ever looked up: the daemon holding the session reads
 * its own sources before it delivers.
 */
export function isSessionAddressId(value: unknown): value is string {
  return isAgentSessionId(value) || isRemoteSessionId(value);
}

/** What names a conversation where a task id is also taken: both are UUIDs, so the conversation says so. */
export const CONVERSATION_PREFIX = "session:";

export type SessionAddressInput =
  | { readonly ok: true; readonly id: string; readonly kind: "conversation" | "link" }
  /** Not of either form: a task id, a window name, or nothing Séance knows. */
  | { readonly ok: false; readonly refused?: undefined }
  /** Meant as one and unreadable. A fixed text: the input may hold a share key's secret. */
  | { readonly ok: false; readonly refused: string };

/**
 * A session's own id as a person or a session writes it: `session:<conversation id>`, or a claude.ai/code link or its
 * bare `session_…` or `cshk_…` id. A share key's secret is dropped here (`parseClaudeLink`), so it reaches nothing.
 */
export function parseSessionAddressInput(input: string): SessionAddressInput {
  const given = input.trim();
  if (given.startsWith(CONVERSATION_PREFIX)) {
    const id = given.slice(CONVERSATION_PREFIX.length);
    return isAgentSessionId(id)
      ? { ok: true, id, kind: "conversation" }
      : { ok: false, refused: `\`${CONVERSATION_PREFIX}\` takes a whole conversation id (a UUID)` };
  }
  const link = parseClaudeLink(given);
  if (link.ok) return { ok: true, id: link.remote, kind: "link" };
  // A share key anywhere in it, or any URL, was meant as a link: refused as one, never read as a name.
  if (link.code === "unknown_form" || given.includes("cshk_") || given.includes("://")) {
    return { ok: false, refused: CLAUDE_LINK_REFUSALS[link.code] };
  }
  return { ok: false };
}
