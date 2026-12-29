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
