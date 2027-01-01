import {
  adapterOfAddress,
  isMessageId,
  isRecord,
  isTaskId,
  MESSAGE_MAX,
  MESSAGE_PUSH_MAX,
  MESSAGE_RATE,
  MESSAGE_ROUTE_MAX,
  parseSessionAddressInput,
  SESSION_ID_AMBIGUOUS,
  SESSION_ID_MOVED,
  SESSION_ID_UNVERIFIED,
  type MessageKind,
} from "@seance/shared";
import { exchange, LocalConnectionLost, LocalTimedOut, LocalUnavailable } from "./local-client.ts";
import {
  LISTENER_GRACE_MS,
  MESSAGE_FRAME_KIND,
  MESSAGE_FRAME_VERSION,
  MESSAGE_REPLY_CODES,
  type MessageFrame,
  type MessageFrameRoute,
  type MessageReply,
  type MessageReplyCode,
} from "./message-frame.ts";
import { socketPath } from "./paths.ts";

/**
 * `seance mcp`'s `send_message`: one `message` frame on the local socket, which the daemon binds to the sender's
 * pane by the kernel's peer pid (the MCP server is a child of the session's `claude`, itself in the pane), exactly
 * as `report_task_done` is. The text crosses on the socket, never in argv.
 *
 * Imports nothing that logs: this runs inside `seance mcp`, whose stdout is the JSON-RPC channel, and the text is
 * prompt text. That is why the frame and its reply codes live in `message-frame.ts`.
 */

const SEND_TIMEOUT_MS = 5_000;

export interface SendMessageResult {
  readonly ok: boolean;
  readonly text: string;
  /** The message's id, on success: what a reply's `inReplyTo` carries. */
  readonly id?: string;
  /** To an adapter: the conversation id it subscribed, the one the adapter (and the tool's own CLI) knows it by. */
  readonly session?: string;
}

/**
 * What the caller found out about routing: whether the verified leader can take a message for another machine (`route`)
 * or a reply by handle for one (`reply`: a leader that predates it would drop the reply's `replyTo` unseen), or one to a
 * session by its own id (`session`).
 */
export type RouteGate = (
  need: "route" | "reply" | "session",
) => Promise<{ readonly ok: true } | { readonly ok: false; readonly text: string }>;

/**
 * Where the live session holding this id is (`isSessionAddressId`): `device` its machine, absent for this one. A lookup
 * only; the daemon there decides at the delivery.
 */
export type SessionLocator = (
  id: string,
) => Promise<{ readonly ok: true; readonly device?: string } | { readonly ok: false; readonly text: string }>;

export interface SendMessageOpts {
  /** The local op socket; this machine's by default. */
  readonly path?: string;
  /**
   * Asked once, only when the daemon says the task is not deliverable on its machine. Present, the first frame says
   * `route: "ask"`; absent, the frame carries no `route` and a task elsewhere is answered as it was before routing.
   */
  readonly routeGate?: RouteGate;
  /** Asked for a message addressed to a session by its own id; without it, only this machine's sessions are tried. */
  readonly locate?: SessionLocator;
}

const GRACE_SECONDS = LISTENER_GRACE_MS / 1_000;

/** The way round a handle that is gone while its session may not be. */
const REPLY_OTHERWISE =
  "if that session still runs, send to its task id or to `session:<conversation id>` (get_sessions gives it)";

/** The answers that read differently for a reply, which names a message, not a task. */
const REFUSED_REPLY = {
  unknown: (id) =>
    `this machine's daemon holds no message ${id} for this session, so nothing was sent: it never reached this Claude process, or the daemon has restarted since or dropped it for newer ones; ${REPLY_OTHERWISE}`,
  // A session that ended and a handle its daemon no longer holds answer alike: the daemon keeps nothing of either.
  ended: (id) =>
    `the session that sent message ${id} is gone, or (rarely) its daemon dropped the message for newer ones, so nothing was sent; ${REPLY_OTHERWISE}`,
  invalid: () =>
    "this machine's daemon could not read the reply; it may predate replies by message id (`seance update`), and nothing was sent",
  held: (id) =>
    `the session that sent message ${id} is not reachable yet; nothing was kept — send again in a little while`,
  remote: (id) =>
    `the session that sent message ${id} is on another machine, and this caller cannot route through the scheduler; nothing was sent`,
} as const satisfies Partial<Record<MessageReplyCode, (id: string) => string>>;

/** The answers that read differently for a session named by its own id. */
const REFUSED_SESSION: Partial<Record<MessageReplyCode, string>> = {
  ended: `${SESSION_ID_MOVED}; nothing was sent`,
  invalid:
    "this machine's daemon could not read the message; it may predate messages by a session's own id (`seance update`), and nothing was sent",
};

const REFUSED = {
  unbound: () =>
    "this session is not in a tmux pane this machine's daemon can see, or this machine cannot name a socket's peer process; messages need both",
  unknown: (to) =>
    `this machine has no launch record of task ${to} (it was not launched here, or its record has aged out), and no scheduler route was asked`,
  ended: (to) => `task ${to} has no live session on this machine`,
  too_long: () =>
    `the message is too long: at most ${MESSAGE_MAX} bytes, and a request at most ${MESSAGE_PUSH_MAX} bytes`,
  rate_limited: () =>
    `too many messages: ${MESSAGE_RATE.perMinute} a minute and ${MESSAGE_RATE.perHour} an hour per task`,
  invalid: () => "this machine's daemon could not read the message; it may predate send_message (`seance update`)",
  unsupported: () => "this machine's daemon runs no message delivery",
  internal: () => "this machine's daemon hit an error handling the message (see its log); nothing was sent",
  stopping: () => "this machine's daemon is stopping, so nothing was sent",
  held: (to) =>
    `task ${to} is starting on this machine and has no session yet; nothing was kept — send again in a little while`,
  remote: (to) =>
    `task ${to} is not on this machine, and this caller cannot route through the scheduler; nothing was sent`,
  no_leader: () => "this machine's daemon could not reach a scheduler leader, so nothing was sent",
  refused: () => "the adapter does not serve this session's repository; nothing was sent",
  unverified: () => `${SESSION_ID_UNVERIFIED}; nothing was sent`,
  ambiguous: () => `${SESSION_ID_AMBIGUOUS}; nothing was sent`,
} as const satisfies Record<MessageReplyCode, (to: string) => string>;

/** The answers that read differently for an adapter (`to: "adapter:<name>"`). */
const REFUSED_ADAPTER = {
  unknown: (name) => `this machine runs no adapter named ${name}, or none that takes messages; nothing was sent`,
  ended: (name) => `the ${name} adapter is not running on this machine (or stopped reading); nothing was sent`,
  refused: (name) => `the ${name} adapter does not serve this session's repository; nothing was sent`,
  too_long: () => `the message is too long: at most ${MESSAGE_MAX} bytes`,
  unbound: () =>
    "this session is not a Claude Code session in a tmux pane this machine's daemon can see, or this machine cannot name a socket's peer process; messaging an adapter needs both",
  invalid: () =>
    "this machine's daemon could not read the message; it may predate adapters (`seance update`), and nothing was sent",
} as const satisfies Partial<Record<MessageReplyCode, (name: string) => string>>;

const ADAPTER_SENT = (name: string, id: string, session: string | undefined, leave: boolean): string => {
  const head = `delivered to the ${name} adapter as message ${id}`;
  if (leave)
    return `${head}; this conversation's subscription to it has ended, so it can no longer reach you, by an earlier message either, until you message it again`;
  return session === undefined
    ? `${head}. This session has no verified conversation id, so the adapter can reach you only by replying to message ${id}, while this Claude Code process runs`
    : `${head}. This conversation, ${session}, is subscribed to it: the adapter may deliver to it by that id (across a restart with --resume) until you send it leave, and the tool's own CLI knows this session by that id`;
};

const NO_LISTENER = (who: string): string =>
  `${who}'s session has no inbox listener: its Claude account lacks the inbox mod (\`seance mod install\` on that machine) or the session started before it was installed`;

const TOO_LONG_ROUTE = `too long to send to another machine: at most ${MESSAGE_ROUTE_MAX} bytes once JSON-escaped`;

const SENT = (who: string, id: string): string =>
  `held for ${who} until its session's inbox listener connects (up to ${GRACE_SECONDS} s); if it never does — e.g. that Claude account lacks the inbox mod — the message is dropped unseen. Message id ${id}`;

const ROUTED = (who: string, id: string, receipt: boolean): string =>
  `sent through the scheduler to ${who} as message ${id}; ${
    receipt
      ? "a receipt note saying whether it was delivered follows in your conversation; a receipt is a courtesy, so without one whether it landed is unknown, and a resend may duplicate it"
      : "no receipt follows: this session has no task, so you will not be told whether it was delivered"
  }`;

/** The daemon answered a frame sent without `route` after the first, with `route`, was rejected: it cannot route. */
const PREDATES_ROUTING = (to: string): string =>
  `task ${to} is not deliverable on this machine, and this machine's daemon predates cross-machine messages (\`seance update\`); nothing was sent`;

function parseReply(raw: unknown): MessageReply | null {
  if (!isRecord(raw)) return null;
  if (raw["ok"] === true) {
    const { id, outcome, receipt } = raw;
    if (typeof id !== "string") return null;
    if (outcome !== "delivered" && outcome !== "sent" && outcome !== "routed") return null;
    const { subscribed, session, adapter, taskId } = raw;
    return {
      ok: true,
      id,
      outcome,
      ...(receipt === false ? { receipt: false as const } : {}),
      ...(typeof subscribed === "boolean" ? { subscribed } : {}),
      ...(typeof session === "string" ? { session } : {}),
      ...(typeof adapter === "string" ? { adapter } : {}),
      ...(isTaskId(taskId) ? { taskId } : {}),
    };
  }
  const code = MESSAGE_REPLY_CODES.find((c) => c === raw["code"]);
  if (raw["ok"] !== false || code === undefined) return null;
  const { reason } = raw;
  return reason === "nolistener" || reason === "route" ? { ok: false, code, reason } : { ok: false, code };
}

type Exchanged = { readonly reply: MessageReply } | { readonly failed: SendMessageResult };

/** One `message` frame to this machine's daemon and its answer. */
async function exchangeMessage(fields: Omit<MessageFrame, "leave">, opts: SendMessageOpts): Promise<Exchanged> {
  let raw: unknown;
  try {
    // No restart grace: a re-sent message could be delivered twice.
    raw = await exchange(
      { v: MESSAGE_FRAME_VERSION, kind: MESSAGE_FRAME_KIND, ...fields },
      {
        path: opts.path ?? socketPath(),
        timeoutMs: SEND_TIMEOUT_MS,
        timeoutText: "no answer from this machine's daemon; the message may or may not have been delivered",
      },
    );
  } catch (err) {
    if (err instanceof LocalTimedOut) return { failed: { ok: false, text: err.message } };
    // Before `LocalUnavailable`, which it extends: the daemon took the connection and dropped it.
    if (err instanceof LocalConnectionLost) {
      return {
        failed: {
          ok: false,
          text: "this machine's daemon closed the connection without answering; it may predate send_message (`seance update`), and the message was not delivered",
        },
      };
    }
    if (err instanceof LocalUnavailable) return { failed: { ok: false, text: "the local daemon is not running" } };
    return { failed: { ok: false, text: err instanceof Error ? err.message : String(err) } };
  }
  const reply = parseReply(raw);
  return reply === null ? { failed: { ok: false, text: "the daemon's answer was not a message reply" } } : { reply };
}

export async function sendMessage(
  message: {
    /** The receiving task, or a session by its own id (`parseSessionAddressInput`); left out to answer a message you received, by the `inReplyTo` handle alone. */
    readonly to?: string;
    readonly kind: MessageKind;
    readonly text: string;
    readonly inReplyTo?: string;
    /** To an adapter only: end this conversation's subscription to it. */
    readonly leave?: boolean;
  },
  opts: SendMessageOpts = {},
): Promise<SendMessageResult> {
  const { kind, text, inReplyTo } = message;
  const adapter = adapterOfAddress(message.to);
  if (adapter !== null) return sendToAdapter(adapter, { kind, text, inReplyTo, leave: message.leave === true }, opts);
  if (message.leave === true)
    return { ok: false, text: "`leave` is only for a message to an adapter (`adapter:<name>`)" };
  if (inReplyTo !== undefined && !isMessageId(inReplyTo)) {
    return { ok: false, text: "`inReplyTo` is not a message id: it is the id a message you received names" };
  }
  if (message.to !== undefined) {
    const address = parseSessionAddressInput(message.to);
    if (address.ok) return sendToSession(address, { kind, text, inReplyTo }, opts);
    if (address.refused !== undefined) return { ok: false, text: `\`to\` is ${address.refused}` };
  }
  // A message id given as `to` is the handle again: a model that fills the field with what it was told to answer.
  const to = message.to === inReplyTo ? undefined : message.to;
  if (to === undefined && inReplyTo === undefined) {
    return {
      ok: false,
      text: "give `to` (a task id; get_queue lists them), or `inReplyTo` to answer a message you received",
    };
  }
  if (to !== undefined && !isTaskId(to)) {
    return {
      ok: false,
      text: "`to` is not a task id (get_queue lists them), a session's own id (`session:<conversation id>` or its claude.ai/code link; find_session looks up a window name) or an adapter (`adapter:<name>`)",
    };
  }
  const who = to === undefined ? `the session that sent message ${inReplyTo}` : `task ${to}`;
  const replyWords: Partial<Record<MessageReplyCode, (id: string) => string>> = REFUSED_REPLY;
  const refusal = (code: MessageReplyCode): string => {
    if (to !== undefined) return REFUSED[code](to);
    const id = inReplyTo ?? "";
    return (replyWords[code] ?? REFUSED[code])(id);
  };
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MESSAGE_MAX || (kind === "request" && bytes > MESSAGE_PUSH_MAX)) {
    return { ok: false, text: REFUSED.too_long() };
  }

  const exchangeFrame = (route: MessageFrameRoute | undefined): Promise<Exchanged> =>
    exchangeMessage(
      {
        ...(to === undefined ? {} : { to }),
        messageKind: kind,
        text,
        ...(inReplyTo === undefined ? {} : { inReplyTo }),
        ...(route === undefined ? {} : { route }),
      },
      opts,
    );

  const { routeGate } = opts;
  let first = await exchangeFrame(routeGate === undefined ? undefined : "ask");
  let fellBack = false;
  // A daemon that predates routing rejects the unknown `route` key and delivered nothing: ask once more without it. A
  // reply has no such daemon to fall back to: one that predates routing predates replies, and rejects the missing `to`.
  if (
    to !== undefined &&
    routeGate !== undefined &&
    "reply" in first &&
    !first.reply.ok &&
    first.reply.code === "invalid"
  ) {
    first = await exchangeFrame(undefined);
    fellBack = true;
  }
  if ("failed" in first) return first.failed;
  let { reply } = first;

  if (!reply.ok && reply.code === "remote") {
    if (routeGate === undefined) return { ok: false, text: refusal("remote") };
    let gate: Awaited<ReturnType<RouteGate>>;
    try {
      gate = await routeGate(to === undefined ? "reply" : "route");
    } catch (err) {
      return { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
    if (!gate.ok) return { ok: false, text: gate.text };
    const sent = await exchangeFrame("send");
    if ("failed" in sent) return sent.failed;
    reply = sent.reply;
  }

  if (!reply.ok) {
    if (reply.reason === "nolistener") return { ok: false, text: NO_LISTENER(who) };
    if (reply.reason === "route" && reply.code === "too_long") return { ok: false, text: TOO_LONG_ROUTE };
    // That daemon cannot route, so a task it does not hold is not "unknown" or "ended" for want of a route asked.
    if (fellBack && to !== undefined && (reply.code === "unknown" || reply.code === "ended")) {
      return { ok: false, text: PREDATES_ROUTING(to) };
    }
    return { ok: false, text: refusal(reply.code) };
  }
  if (reply.outcome === "routed")
    return { ok: true, id: reply.id, text: ROUTED(who, reply.id, reply.receipt !== false) };
  if (reply.adapter !== undefined) {
    return { ok: true, id: reply.id, text: `delivered to the ${reply.adapter} adapter as message ${reply.id}` };
  }
  const carrier = reply.taskId === undefined ? "" : ` (now carried by task ${reply.taskId})`;
  const delivered = `delivered to ${who}${carrier} as message ${reply.id}`;
  return { ok: true, id: reply.id, text: reply.outcome === "delivered" ? delivered : SENT(who, reply.id) };
}

/**
 * A message to a session by its own id: looked up first, so the frame names the machine, then sent once. No `ask` frame:
 * only the lookup can say where a session with no task is.
 */
async function sendToSession(
  address: { readonly id: string; readonly kind: "conversation" | "link" },
  message: { readonly kind: MessageKind; readonly text: string; readonly inReplyTo?: string },
  opts: SendMessageOpts,
): Promise<SendMessageResult> {
  const { kind, text, inReplyTo } = message;
  const bytes = Buffer.byteLength(text, "utf8");
  if (bytes > MESSAGE_MAX || (kind === "request" && bytes > MESSAGE_PUSH_MAX)) {
    return { ok: false, text: REFUSED.too_long() };
  }
  let device: string | undefined;
  try {
    const at = opts.locate === undefined ? { ok: true as const } : await opts.locate(address.id);
    if (!at.ok) return { ok: false, text: at.text };
    ({ device } = at);
    if (device !== undefined) {
      if (opts.routeGate === undefined) {
        return {
          ok: false,
          text: "that session is on another machine, and this caller cannot route through the scheduler; nothing was sent",
        };
      }
      const gate = await opts.routeGate("session");
      if (!gate.ok) return { ok: false, text: gate.text };
    }
  } catch (err) {
    return { ok: false, text: err instanceof Error ? err.message : String(err) };
  }
  const sent = await exchangeMessage(
    {
      toSession: address.id,
      ...(device === undefined ? {} : { device, route: "send" as const }),
      messageKind: kind,
      text,
      ...(inReplyTo === undefined ? {} : { inReplyTo }),
    },
    opts,
  );
  if ("failed" in sent) return sent.failed;
  const { reply } = sent;
  const who = address.kind === "link" ? "the session that link names" : `the session in conversation ${address.id}`;
  if (!reply.ok) {
    if (reply.reason === "nolistener") {
      return { ok: false, text: `${NO_LISTENER(who)}, or its listener is reconnecting; nothing was sent` };
    }
    if (reply.reason === "route" && reply.code === "too_long") return { ok: false, text: TOO_LONG_ROUTE };
    return { ok: false, text: REFUSED_SESSION[reply.code] ?? REFUSED[reply.code](who) };
  }
  return {
    ok: true,
    id: reply.id,
    text:
      reply.outcome === "routed"
        ? ROUTED(who, reply.id, reply.receipt !== false)
        : `delivered to ${who} as message ${reply.id}`,
  };
}

/** A message to an adapter on this machine: local only, so no route is asked and nothing falls back. */
async function sendToAdapter(
  name: string,
  message: { readonly kind: MessageKind; readonly text: string; readonly inReplyTo?: string; readonly leave: boolean },
  opts: SendMessageOpts,
): Promise<SendMessageResult> {
  const { kind, text, inReplyTo, leave } = message;
  if (inReplyTo !== undefined && !isMessageId(inReplyTo)) {
    return { ok: false, text: "`inReplyTo` is not a message id: it is the id a message you received names" };
  }
  if (text === "" && !leave) return { ok: false, text: "the message has no text" };
  if (Buffer.byteLength(text, "utf8") > MESSAGE_MAX) return { ok: false, text: REFUSED_ADAPTER.too_long() };
  let raw: unknown;
  try {
    raw = await exchange(
      {
        v: MESSAGE_FRAME_VERSION,
        kind: MESSAGE_FRAME_KIND,
        to: `adapter:${name}`,
        messageKind: kind,
        text,
        ...(inReplyTo === undefined ? {} : { inReplyTo }),
        ...(leave ? { leave: true } : {}),
      },
      {
        path: opts.path ?? socketPath(),
        timeoutMs: SEND_TIMEOUT_MS,
        timeoutText: "no answer from this machine's daemon; the message may or may not have been delivered",
      },
    );
  } catch (err) {
    if (err instanceof LocalTimedOut) return { ok: false, text: err.message };
    if (err instanceof LocalConnectionLost) {
      return {
        ok: false,
        text: "this machine's daemon closed the connection without answering; nothing was delivered",
      };
    }
    if (err instanceof LocalUnavailable) return { ok: false, text: "the local daemon is not running" };
    return { ok: false, text: err instanceof Error ? err.message : String(err) };
  }
  const reply = parseReply(raw);
  if (reply === null) return { ok: false, text: "the daemon's answer was not a message reply" };
  if (!reply.ok) {
    const words: Partial<Record<MessageReplyCode, (name: string) => string>> = REFUSED_ADAPTER;
    return { ok: false, text: (words[reply.code] ?? REFUSED[reply.code])(name) };
  }
  return {
    ok: true,
    id: reply.id,
    text: ADAPTER_SENT(name, reply.id, reply.subscribed === true ? reply.session : undefined, leave),
    ...(reply.subscribed === true && reply.session !== undefined ? { session: reply.session } : {}),
  };
}
