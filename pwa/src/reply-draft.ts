import { isRecord, MESSAGE_PUSH_MAX } from "@seance/shared";
import { replyBytes } from "./reply-view.ts";

/**
 * The Reply sheet's drafts (docs/pwa-reply.md, "Offline: a draft, no outbox"): one per target, so a reply written
 * offline or in a closed sheet is there when the sheet opens again. Never sent on its own: a reply is written for what
 * the owner just read, and one sent minutes later into a session that moved on would mislead. Plaintext at rest beside
 * the bearer token, on the same terms as the prompt form's draft and held tasks (persist.ts).
 */

const PREFIX = "seance:reply-draft:";
export const REPLY_DRAFTS_MAX = 10;
export const REPLY_DRAFT_TTL_MS = 24 * 60 * 60 * 1000;

interface Draft {
  readonly text: string;
  readonly at: number;
}

/** Storage as the drafts use it: `localStorage` in the app, a map in tests. */
export type DraftStorage = Pick<Storage, "getItem" | "setItem" | "removeItem" | "key" | "length">;

function storage(): DraftStorage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function parse(raw: string | null): Draft | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    if (!isRecord(value)) return null;
    const { text, at } = value;
    return typeof text === "string" && typeof at === "number" ? { text, at } : null;
  } catch {
    return null;
  }
}

/** Every stored draft, oldest first; expired and unreadable ones are removed on the way. */
function sweep(store: DraftStorage, now: number): { readonly key: string; readonly at: number }[] {
  const keys: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const key = store.key(i);
    if (key?.startsWith(PREFIX) === true) keys.push(key);
  }
  const kept: { key: string; at: number }[] = [];
  for (const key of keys) {
    const draft = parse(store.getItem(key));
    if (draft === null || now - draft.at > REPLY_DRAFT_TTL_MS) store.removeItem(key);
    else kept.push({ key, at: draft.at });
  }
  return kept.toSorted((a, b) => a.at - b.at);
}

/** The draft for a target, `""` for none or one past its 24 hours. */
export function readReplyDraft(target: string, now = Date.now(), store = storage()): string {
  if (store === null) return "";
  try {
    sweep(store, now);
    return parse(store.getItem(PREFIX + target))?.text ?? "";
  } catch {
    return "";
  }
}

/**
 * Keeps the text for a target; blank clears it. A text past `MESSAGE_PUSH_MAX` is not kept (the daemon would refuse
 * it), and the oldest drafts go once more than `REPLY_DRAFTS_MAX` targets hold one.
 */
export function writeReplyDraft(target: string, text: string, now = Date.now(), store = storage()): void {
  if (store === null) return;
  try {
    if (text.trim() === "") {
      store.removeItem(PREFIX + target);
      return;
    }
    if (replyBytes(text) > MESSAGE_PUSH_MAX) return;
    store.setItem(PREFIX + target, JSON.stringify({ text, at: now } satisfies Draft));
    const kept = sweep(store, now);
    for (const { key } of kept.slice(0, Math.max(0, kept.length - REPLY_DRAFTS_MAX))) store.removeItem(key);
  } catch {
    // Storage full or blocked: the draft is a convenience, and the sheet keeps the text while it is open.
  }
}

export function clearReplyDraft(target: string, store = storage()): void {
  try {
    store?.removeItem(PREFIX + target);
  } catch {
    // As above.
  }
}
