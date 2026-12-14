import { isRemoteSessionId } from "./parse.ts";

/** The origin a claude.ai session link opens under; the PWA splices a remote session id after it. */
export const CLAUDE_CODE_URL = "https://claude.ai/code/";

/** Longer than any link either form makes; past it, nothing is parsed. */
export const CLAUDE_LINK_MAX_LENGTH = 512;

const BASE58 = "[1-9A-HJ-NP-Za-km-z]";

/**
 * A `cshk_` key: a remote session id's body, then a 22-character secret (Claude Code 2.1.346's own pattern, which
 * also allows lowercase `<tag>_` segments before the body; those are refused here, since `session_<tag>_…` is no id
 * `isRemoteSessionId` passes). The body is what `session_` precedes in the bridge's id (DESIGN.md, "Finding a session
 * by its link"). The secret is a bearer: it is matched and dropped, never captured.
 */
const SHARE_KEY = new RegExp(`^cshk_(01${BASE58}{22})${BASE58}{22}$`, "u");

/** Why a link names no session Séance can look up. Fixed texts: the input may hold a share key's secret, so none echoes it. */
export const CLAUDE_LINK_REFUSALS = {
  too_long: `longer than ${CLAUDE_LINK_MAX_LENGTH} characters`,
  not_claude: "not a claude.ai/code link or a remote session id",
  unknown_form:
    "a claude.ai/code link of a form Séance cannot map to a session (it reads session_… and cshk_… links only)",
} as const;

export type ClaudeLinkRefusal = keyof typeof CLAUDE_LINK_REFUSALS;

export type ClaudeLink =
  | {
      readonly ok: true;
      /** The bridge's id, as `Task.remoteSession` and `agent.remote` hold it. */
      readonly remote: string;
      /** `share-key` when it was derived from a `cshk_` key's body rather than given. */
      readonly form: "session" | "share-key";
    }
  | { readonly ok: false; readonly code: ClaudeLinkRefusal };

/**
 * The remote session id a claude.ai/code link (or a bare id) names: `https://claude.ai/code/<id>` (the scheme may be
 * left off), query and fragment ignored, or `<id>` alone, where `<id>` is `session_<base62>` or a `cshk_` key. Strict, like `isRemoteSessionId`:
 * what it returns passed that check. A lookup key only: it never binds, routes or authorizes anything.
 */
export function parseClaudeLink(input: string): ClaudeLink {
  const given = input.trim();
  if (given.length > CLAUDE_LINK_MAX_LENGTH) return { ok: false, code: "too_long" };
  // A link pasted without its scheme, as chat apps often show one.
  const trimmed = given.startsWith("claude.ai/") ? `https://${given}` : given;
  const id = linkId(trimmed);
  if (id === null) return { ok: false, code: "not_claude" };
  if (isRemoteSessionId(id)) return { ok: true, remote: id, form: "session" };
  const body = SHARE_KEY.exec(id)?.[1];
  if (body !== undefined) {
    const remote = `session_${body}`;
    if (isRemoteSessionId(remote)) return { ok: true, remote, form: "share-key" };
  }
  return { ok: false, code: id !== trimmed || /^(?:session|cshk)_/u.test(id) ? "unknown_form" : "not_claude" };
}

/** The id segment of a claude.ai/code link, the input itself when it is no URL, or null for any other URL. */
function linkId(value: string): string | null {
  if (!/^[a-z][a-z0-9+.-]*:/iu.test(value)) return value;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:" || url.hostname !== "claude.ai" || url.port !== "") return null;
  if (url.username !== "" || url.password !== "") return null;
  const match = /^\/code\/([^/]+)\/?$/u.exec(url.pathname);
  if (match?.[1] === undefined) return null;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return null;
  }
}
