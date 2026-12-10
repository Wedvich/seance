import {
  MESSAGE_PUSH_MAX,
  type OwnerReplyErrorCode,
  type OwnerReplyResponse,
  type OwnerReplyTarget,
  type OwnerReplyWaiting,
  type Task,
} from "@seance/shared";
import type { AccountPart } from "./timed.ts";

/**
 * The owner's reply on the Work screen (docs/pwa-reply.md, build plan step 3): who a Reply sheet writes to, the fixed
 * sentence for each outcome, and the task now carrying an ended one's work. Pure, so each is testable without a DOM.
 */

/**
 * One live session a reply can be addressed to, offered only on a machine advertising `CAPABILITIES.ownerReply` whose
 * last `sessions` read lists it: a pane carrying the task, or an untasked pane with a verified conversation.
 */
export interface ReplyTarget {
  readonly deviceId: string;
  readonly target: OwnerReplyTarget;
  /** Names the draft (`seance:reply-draft:<key>`) and the open sheet across re-renders. */
  readonly key: string;
  /** The card's name, which the sheet heads with. */
  readonly name: string;
  readonly machine: string;
  /** Its agent's logo and account; null where neither is known. */
  readonly account: AccountPart | null;
  /** A dialog the session reports open: the sheet says a reply waits behind it, before the press. */
  readonly waiting: OwnerReplyWaiting | null;
  /** The relay is open and the machine connected: Send is enabled only then, and the draft is kept either way. */
  readonly sendable: boolean;
}

/** A draft's key: a task by its id, an untasked session by its machine, pane and conversation. */
export function replyKey(deviceId: string, target: OwnerReplyTarget): string {
  return "task" in target ? `task:${target.task}` : `session:${deviceId}:${target.pane}:${target.session}`;
}

const WAITING_NOUNS: Readonly<Record<OwnerReplyWaiting, string>> = {
  question: "a question",
  permission: "a permission prompt",
  elicitation: "an MCP server's question",
  input: "a dialog",
};

/**
 * "Waiting on a question in the Claude app (account Claude One). A reply will be read after it is answered." A reply
 * never answers a dialog (`$.prompt.submit` waits it out), so this says so before the press and again after it.
 */
export function waitingSentence(target: Pick<ReplyTarget, "account" | "machine">, waiting: OwnerReplyWaiting): string {
  const { account } = target;
  const where =
    account === null
      ? "in the Claude app"
      : account.agent.kind === "claude"
        ? `in the Claude app (account ${account.text})`
        : `in ${account.agent.name} on ${target.machine}`;
  return `Waiting on ${WAITING_NOUNS[waiting]} ${where}. A reply will be read after it is answered.`;
}

export const REPLY_DELIVERED = "Delivered.";
export const REPLY_HELD = "Waiting for the session's inbox (up to 2 min).";
/** The session view (build plan step 4) is not built yet, so this points at the session rather than "the view". */
export const REPLY_MAY_HAVE_LANDED = "May have landed; check the session before sending again.";
export const REPLY_ENDED = "That session has ended";

const REFUSAL_TEXTS: Readonly<Record<Exclude<OwnerReplyErrorCode, "ended" | "unknown">, string>> = {
  starting: "That session is still starting; try again in a moment.",
  tasked: "That session now runs a task; reply from the task's card.",
  moved: "That pane now holds another conversation.",
  unverified: "Its machine can't confirm the session's conversation right now.",
  ambiguous: "More than one session claims this conversation.",
  too_long: `Too long: at most ${MESSAGE_PUSH_MAX / 1024} KiB.`,
  rate_limited: "Too many replies to this machine; wait a minute.",
  unsupported: "This machine can't take replies.",
  stopping: "That machine is shutting down.",
  refused: "That machine refused the reply.",
  invalid_request: "That reply can't be sent.",
  internal_error: "That machine couldn't deliver the reply.",
  too_large: "That machine couldn't deliver the reply.",
};

/** A reply's answer, as the sheet says it. */
export interface ReplyOutcome {
  /** Delivered or held: the draft is cleared. */
  readonly ok: boolean;
  /** Fixed per outcome, never the daemon's message. */
  readonly text: string;
  /** No answer came (a timeout, a dropped socket): a resend of the same text reuses the id, which the daemon de-duplicates. */
  readonly mayHaveLanded: boolean;
  /** Never left the app: an earlier press that may have landed keeps its id for the next resend. */
  readonly unsent: boolean;
  /** The session is gone: the store has read the queue again, and `carrying` names the task carrying its work, if any. */
  readonly ended: boolean;
  /** The task now carrying an ended task's work (its successor or continuation), offered, never followed on its own. */
  readonly carrying: { readonly taskId: string; readonly name: string } | null;
}

/** An answer the parser accepted, as the sheet says it; `carrying` is the store's to fill once it has read the queue. */
export function replyOutcome(
  reply: OwnerReplyResponse,
  target: Pick<ReplyTarget, "account" | "machine">,
): ReplyOutcome {
  const base = { mayHaveLanded: false, unsent: false, ended: false, carrying: null };
  if (reply.ok) {
    const text =
      reply.waiting === undefined
        ? reply.outcome === "delivered"
          ? REPLY_DELIVERED
          : REPLY_HELD
        : waitingSentence(target, reply.waiting);
    return { ...base, ok: true, text };
  }
  if (reply.code === "ended" || reply.code === "unknown") return { ...base, ok: false, text: REPLY_ENDED, ended: true };
  return { ...base, ok: false, text: REFUSAL_TEXTS[reply.code] };
}

/** No answer: the request went out and may have landed (`mayHaveLanded`), or never reached the machine. */
export function replyUnanswered(mayHaveLanded: boolean, machine: string): ReplyOutcome {
  return {
    ok: false,
    text: mayHaveLanded ? REPLY_MAY_HAVE_LANDED : `Couldn't reach ${machine}.`,
    mayHaveLanded,
    unsent: !mayHaveLanded,
    ended: false,
    carrying: null,
  };
}

/** At most this many hops along successors and continuations: a chain longer than that is not followed further. */
const CHAIN_MAX = 16;

/**
 * The task now carrying `taskId`'s work: its `successor`, else the newest task continuing it (`spec.continues`),
 * followed to the end of the chain. Null when nothing carries it on.
 */
export function carryingTask(tasks: readonly Task[], taskId: string): Task | null {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const seen = new Set([taskId]);
  let found: Task | null = null;
  let at = taskId;
  for (let hop = 0; hop < CHAIN_MAX; hop++) {
    const next = carrierOf(tasks, byId, at);
    if (next === undefined || seen.has(next.id)) break;
    seen.add(next.id);
    found = next;
    at = next.id;
  }
  return found;
}

/** One hop: the task's `successor`, else the newest task continuing it. */
function carrierOf(tasks: readonly Task[], byId: ReadonlyMap<string, Task>, taskId: string): Task | undefined {
  const successor = byId.get(taskId)?.successor;
  if (successor !== undefined && byId.has(successor)) return byId.get(successor);
  return tasks.filter((t) => t.spec.continues?.task === taskId).toSorted((a, b) => b.createdAt - a.createdAt)[0];
}

/** The text's UTF-8 size, which the daemon's `too_long` measures. */
export function replyBytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Sendable: something besides whitespace, within `MESSAGE_PUSH_MAX`. */
export function replyFits(text: string): boolean {
  return text.trim() !== "" && replyBytes(text) <= MESSAGE_PUSH_MAX;
}
