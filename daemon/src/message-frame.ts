// Apart from `messages.ts` so `seance mcp` (`send-message.ts`) and `seance inbox` (`inbox-cli.ts`) load only these
// and not the daemon's side (tmux, the launch ledger, the FFI parent walk), and neither reaches `log.ts`: one is
// the MCP server's JSON-RPC channel, the other the inbox mod's data channel.
import {
  adapterOfAddress,
  isMessageId,
  isRecord,
  isSessionAddressId,
  isTaskId,
  LISTENER_GRACE_MS,
  MESSAGE_KINDS,
  ROUTING_ID_MAX_LENGTH,
  type MessageKind,
} from "@seance/shared";

export const MESSAGE_FRAME_VERSION = 1;

// In `shared` (a receipt's note words it too); re-exported for the daemon's modules that already import it from here.
export { LISTENER_GRACE_MS };

/** A session's message to another task on this machine, sent by `seance mcp`'s `send_message`. */
export const MESSAGE_FRAME_KIND = "message";

/** The inbox mod's listener, `seance inbox`: the first frame that hands text out. */
export const INBOX_FRAME_KIND = "inbox";

export const MESSAGE_REPLY_CODES = [
  /** Not a frame this daemon reads. */
  "invalid",
  /** The sender is in no live pane this daemon can bind by peer pid (or the host names no peers). */
  "unbound",
  /** This daemon runs no message delivery. */
  "unsupported",
  "stopping",
  /** A bug in the daemon's handling of the frame: not an old daemon, so `seance update` would not help. */
  "internal",
  /** No task this machine launched carries that id. */
  "unknown",
  /** The task was launched here and has no live session, or the session has no inbox listener (`reason: "nolistener"`). */
  "ended",
  "too_long",
  "rate_limited",
  /** Non-terminal: the task is launched here but has no pane yet. Nothing was kept; send again shortly. */
  "held",
  /** Only for `route: "ask"`: the task is not deliverable here, so the caller checks the leader and resends as `send`. */
  "remote",
  /** The message could not be handed to a scheduler leader (none, or its leg is down). Nothing was kept. */
  "no_leader",
  /** To an adapter: the adapter's `repos` do not include the sender's repo. Not delivered, not subscribed. */
  "refused",
  /** To a session by its own id: a session claims it, but its process's own record does not confirm it now. */
  "unverified",
  /** To a session by its own id: more than one live session here holds it. */
  "ambiguous",
] as const;

export type MessageReplyCode = (typeof MESSAGE_REPLY_CODES)[number];

export type MessageReply =
  /**
   * `delivered`: written to a live listener. `sent`: held in the daemon's inbox until the listener connects.
   * `routed`: handed to the scheduler leader, which reports back with a receipt note, unless `receipt` is false (the
   * sending pane has no task, so there is nowhere to deliver one). A routed message whose `delivered` receipt came while
   * the daemon held this answer is `delivered`, and no note follows.
   */
  | {
      readonly ok: true;
      readonly id: string;
      readonly outcome: "delivered" | "sent" | "routed";
      readonly receipt?: false;
      /** A routed message's: the task whose session took it, when that is not the task it was addressed to. */
      readonly taskId?: string;
      /**
       * To an adapter only: whether the sender's conversation is subscribed to it now, and `session`, the verified
       * conversation id it is held under, present exactly when `subscribed`.
       */
      readonly subscribed?: boolean;
      readonly session?: string;
      /** The adapter a reply by handle reached: the message answered was that adapter's delivery. */
      readonly adapter?: string;
    }
  | { readonly ok: false; readonly code: MessageReplyCode; readonly reason?: "nolistener" | "route" };

/**
 * `unsupported`: no message delivery here, or a host that can name no peer. `unbound` and `untasked`: this pane
 * will not bind (a tmux server other than the daemon's, a hand-started session), which a retry does not change.
 */
export const INBOX_REFUSAL_CODES = ["invalid", "unbound", "unsupported", "stopping", "untasked"] as const;

/**
 * The first line a listener reads. Every bound pane is acked, an untasked one included (it can be answered by handle);
 * `untasked` stays in the codes for a daemon that predates replies and still refuses such a pane.
 */
export type InboxAck =
  | {
      readonly ok: true;
      readonly keep: { readonly messages: number; readonly bytes: number };
    }
  | { readonly ok: false; readonly code: (typeof INBOX_REFUSAL_CODES)[number] };

/**
 * One delivery, one line. `push` is what the mod submits or appends; `body` is the full rendered message,
 * present only when `push` is a stub the model pulls with `read_messages`.
 */
export interface InboxLine {
  readonly v: 1;
  readonly id: string;
  readonly messageKind: MessageKind;
  readonly push: string;
  readonly body?: string;
  /**
   * Set only by the daemon, from its own `sent` table: this line answers a question or request the receiving session
   * itself sent, so the mod submits it even when it is a note. Never a frame field, so no sender can ask for it.
   */
  readonly wake?: true;
}

/** Routed on `kind` ahead of the `Plain` check, as session events are. */
export function isMessageFrameKind(raw: unknown): boolean {
  return isRecord(raw) && raw["kind"] === MESSAGE_FRAME_KIND;
}

export function isInboxFrameKind(raw: unknown): boolean {
  return isRecord(raw) && raw["kind"] === INBOX_FRAME_KIND;
}

/**
 * `ask`: the caller can check the verified leader and resend, so a task not deliverable here is answered `remote`.
 * `send`: the caller has checked, so it is routed. Absent: the caller predates routing, and is answered as before
 * (`unknown` or `ended`), never a code it would not know.
 */
export const MESSAGE_ROUTES = ["ask", "send"] as const;
export type MessageFrameRoute = (typeof MESSAGE_ROUTES)[number];

export interface MessageFrame {
  /**
   * A task id, or `adapter:<name>` for an adapter on this machine. Absent for a reply by handle: `inReplyTo` names the
   * message answered and the daemon's own table says where it goes. Absent too beside `toSession`.
   */
  readonly to?: string;
  /**
   * A session by an id Claude knows it by (`isSessionAddressId`), in place of `to`. A field of its own, not a form of
   * `to`: a remote session id also passes `isTaskId`, and a daemon that predates this refuses the unknown key instead of
   * reading it as a task.
   */
  readonly toSession?: string;
  /** Beside `toSession` and `route: "send"` only: the machine the caller's lookup found that session on. */
  readonly device?: string;
  readonly messageKind: MessageKind;
  readonly text: string;
  readonly inReplyTo?: string;
  readonly route?: MessageFrameRoute;
  /** To an adapter only: end this conversation's subscription to it, the text (which may then be empty) sent last. */
  readonly leave?: true;
}

const MESSAGE_FIELDS: ReadonlySet<string> = new Set([
  "v",
  "kind",
  "to",
  "toSession",
  "device",
  "messageKind",
  "text",
  "inReplyTo",
  "route",
  "leave",
]);

/** No `pane` field, on purpose: the sender is bound by the kernel's peer pid and nothing it claims. */
export function parseMessageFrame(raw: unknown): MessageFrame | null {
  if (!isRecord(raw)) return null;
  if (Object.keys(raw).some((key) => !MESSAGE_FIELDS.has(key))) return null;
  if (raw["v"] !== MESSAGE_FRAME_VERSION || raw["kind"] !== MESSAGE_FRAME_KIND) return null;
  const { to, toSession, device, messageKind, text, inReplyTo, route: rawRoute, leave } = raw;
  // A handle is an address in its own right, so `to` may be left out only where `inReplyTo` stands in for it.
  const adapter = adapterOfAddress(to);
  const address =
    to === undefined ? undefined : isTaskId(to) || (adapter !== null && typeof to === "string") ? to : null;
  if (address === null || (address === undefined && inReplyTo === undefined && toSession === undefined)) return null;
  if (toSession !== undefined && (address !== undefined || !isSessionAddressId(toSession))) return null;
  // A session is never asked about (`ask`): the caller's lookup already says which machine, or none for this one.
  if (toSession !== undefined && (rawRoute === "send") !== (device !== undefined)) return null;
  if (toSession !== undefined && rawRoute === "ask") return null;
  if (device !== undefined) {
    if (toSession === undefined || typeof device !== "string") return null;
    if (device === "" || device.length > ROUTING_ID_MAX_LENGTH) return null;
  }
  if (leave !== undefined && (leave !== true || adapter === null)) return null;
  // An adapter is local only: there is nothing to route.
  if (adapter !== null && rawRoute !== undefined) return null;
  const kind = MESSAGE_KINDS.find((k) => k === messageKind);
  if (kind === undefined) return null;
  if (typeof text !== "string" || (text === "" && leave !== true)) return null;
  if (inReplyTo !== undefined && !isMessageId(inReplyTo)) return null;
  const route = MESSAGE_ROUTES.find((r) => r === rawRoute);
  if (rawRoute !== undefined && route === undefined) return null;
  return {
    ...(address === undefined ? {} : { to: address }),
    ...(toSession === undefined ? {} : { toSession }),
    ...(device === undefined ? {} : { device }),
    messageKind: kind,
    text,
    ...(inReplyTo === undefined ? {} : { inReplyTo }),
    ...(route === undefined ? {} : { route }),
    ...(leave === true ? { leave } : {}),
  };
}

/** Exactly `{v:1, kind:"inbox"}`: the frame carries no `pane`, so there is no claimed pane to fall back to. */
export function parseInboxFrame(raw: unknown): boolean {
  return (
    isRecord(raw) &&
    Object.keys(raw).length === 2 &&
    raw["v"] === MESSAGE_FRAME_VERSION &&
    raw["kind"] === INBOX_FRAME_KIND
  );
}
