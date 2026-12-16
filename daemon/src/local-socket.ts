import { chmod, mkdir, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { Socket } from "bun";
import type { ErrorResponse, OpName, Plain } from "@seance/shared";
import { quote } from "@seance/shared";
import { brokerFail, brokerFrameId, isBrokerFrame, type BrokerReply } from "./broker-protocol.ts";
import type { Check } from "./check.ts";
import { isCustodianFrameKind } from "./custodian-frame.ts";
import { localSocketReachable } from "./local-client.ts";
import { log } from "./log.ts";
import { isKeepOpenFrameKind, type KeepOpenReply } from "./keep-open-frame.ts";
import { isInboxFrameKind, isMessageFrameKind, type MessageReply } from "./message-frame.ts";
import { LISTENER_OUTBOUND_MAX, type ListenerSink, type Messages } from "./messages.ts";
import { runDir, socketPath } from "./paths.ts";
import { peerPid, socketFd } from "./peer.ts";
import type { SessionEventReply } from "./session-event-frame.ts";
import { isSessionFeedFrameKind } from "./session-feed-frame.ts";
import { isSessionEventFrameKind } from "./session-events.ts";
import { EMPTY, flush, sendLine } from "./socket-lines.ts";
import { isWatchFrameKind, type WatchReply } from "./watch-frame.ts";

/**
 * The daemon's local op surface: semantic ops from another process on this machine,
 * with no relay, no envelope and no PSK. It exists so `seance mcp`'s
 * `get_sessions` and `despawn_session` aimed at the machine it runs on skip a
 * round trip to Cloudflare and back down the daemon's own websocket. (`spawn`
 * stays on the allowlist only for a `seance mcp` started before spawns became
 * queued tasks; the current one never sends it.)
 *
 * Why this shape rather than handing the key out or letting a second process
 * drive tmux itself: a peer here can ask for three named ops and nothing else. It
 * cannot address another machine, cannot reach the `"machines"` group address,
 * and every request it makes lands in the audit log tagged `origin=local`. That
 * is DESIGN.md's "op-level proxy … never the raw key", as opposed to a crypto
 * oracle, which same-uid peers make unpoliceable.
 *
 * It grants no authority a same-uid process did not already have: such a process
 * can read `config.json` and take the PSK outright, run `seance spawn`, or talk
 * to the tmux server directly. What it adds is that going through here is the
 * *recorded* way to do it.
 *
 * The one exception is the fleet broker (`broker.ts`), a second frame kind on
 * the same socket: where the key is delivered to the daemon's unit alone, a
 * same-uid peer could not otherwise reach other machines, and through the
 * broker it can. Its actions are `machines` and `fleet` (the registry, and the
 * scheduler's availability), `request` (sessions, spawn and despawn, to exact
 * registry deviceIds) and `scheduler` (enqueue, queue, cancel and the account
 * read), audited as `origin=local-broker`. That widening is deliberate and confined to those
 * daemons: anywhere else the peer can read the key itself, so `run-capabilities.ts` brings
 * no broker. DESIGN.md's "Fleet broker" records it. Broker frames never reach
 * the `Plain` handler below, and `Plain` ops never reach the broker.
 *
 * The third frame kind is `session-event` (`session-events.ts`): ingest-only
 * reports from the session-events mod, bound to a pane by the peer's
 * kernel-reported pid, never by what the frame says. It can store and forward,
 * nothing else — DESIGN.md's "Session events" records the widening.
 *
 * The fourth and fifth are `message` (a session's `send_message` to another task on this machine) and `inbox`
 * (the inbox mod's `seance inbox` child, which holds its connection open and is written one line per
 * message). `inbox` is the first frame that *reads* something a session did not write, so both are bound
 * by the kernel's peer pid only and refused where the host names no peer, never by a field a sender
 * claims. DESIGN.md's "Session messages" records the widening.
 *
 * `watch` (`watch-frame.ts`, `watches.ts`) is a session's ask to its own daemon to watch a GitHub PR or Actions run:
 * bound to its pane and `claude` process by the peer's pid only, refused `unbound` where the host names no peer, and
 * carrying no pane, task or session field. DESIGN.md's "Watches" records the widening.
 *
 * `keep-open` (`keep-open-frame.ts`, `keep-open.ts`) is a session's ask that the custodian leave it open: bound to its
 * `claude` process by the peer's pid only, refused `unbound` where the host names no peer, carrying one boolean.
 * DESIGN.md's "Keep open" records the widening.
 *
 * `custodian` is answered `unsupported` here, always: the round's verbs live on the round's own
 * socket (`custodian-socket.ts`), which the round's sandbox can reach and this one it cannot. The branch stays so a
 * misdirected client or an old shim gets a clear answer, not a Plain parse error. DESIGN.md's "The custodian frame
 * kind" records it.
 */

/**
 * Ops reachable from the socket. `despawn` is here for the reason `spawn` is:
 * an MCP session closing a session on its own machine must not need the relay, which
 * on a credential-delivered machine is unreachable by construction — and it is
 * the same kind of op, an action on this machine's own tmux, audited `origin=local`.
 * `rescan` is here so `seance scan` can refresh a running daemon's set rather
 * than scan beside it: no payload, the daemon's own roots, one scan at a time,
 * nothing a same-uid process could not get by `seance restart`.
 * `update-available` is broadcast-shaped — it is fire-and-forget, unauthenticated
 * by construction, and drives the self-updater, so it must not be reachable from
 * a surface whose whole premise is that it skips the envelope. Same posture as
 * the broadcast allowlist in `relay-client.ts`, and for the same reason: the
 * refusal is structural, not a policy check someone can forget to apply.
 */
const LOCAL_OPS: ReadonlySet<string> = new Set<OpName>(["sessions", "spawn", "despawn", "rescan"]);

/**
 * A spawn payload carries a free-text prompt, so the cap is generous; it exists
 * to stop an unbounded peer growing the daemon's heap, not to bound a legitimate
 * request. Past it the connection is dropped rather than trimmed — a truncated
 * frame is not a request.
 */
const MAX_FRAME_BYTES = 1_048_576;

interface Conn {
  inbound: Buffer;
  outbound: Buffer;
  /** The connecting process as the kernel recorded it at connect(2); null where the host cannot say. */
  readonly peer: number | null;
  /** Aborts when the peer goes away: an act that is not yet done is then not worth finishing (a pass is never sent to no one). */
  readonly gone: AbortController;
  /** An `inbox` or `session-feed` listener's connection: it sends one frame, and anything more is dropped. */
  listening: boolean;
}

export interface LocalSocketOpts {
  /** Normally `createHandler(ctx, "local")` — the same routing the relay leg uses. */
  readonly handle: (plain: Plain) => Promise<Plain | null>;
  /**
   * The fleet broker's entry (`createBroker(...).handle`), present only on a
   * daemon whose key is service-delivered. Absent, broker frames are answered
   * `broker_disabled` rather than dropped, so a peer learns why.
   */
  readonly broker?: (raw: unknown) => Promise<BrokerReply>;
  /**
   * The session-event ingest (`createSessionEvents(...).handle`). Absent,
   * such frames are answered `unsupported`.
   */
  readonly sessionEvents?: (raw: unknown, peer: number | null, caller?: AbortSignal) => Promise<SessionEventReply>;
  /**
   * Session messages (`createMessages(...)`): `send` answers a `message` frame, `listen` serves an `inbox`
   * connection. Absent, both kinds are answered `unsupported`.
   */
  readonly messages?: Pick<Messages, "listen" | "send">;
  /**
   * The watch table's entry (`createWatches(...).handle`): a session's ask to watch a GitHub PR or run, bound to its pane
   * by `peer` and never by a field (DESIGN.md, "Watches"). Absent, a `watch` frame is answered `unsupported`.
   */
  readonly watches?: (raw: unknown, peer: number | null) => Promise<WatchReply>;
  /**
   * The keep-open table's entry (`createKeepOpen(...).handle`): a session's ask that the custodian leave it open, bound
   * by `peer` and never by a field (DESIGN.md, "Keep open"). Absent, a `keep-open` frame is answered `unsupported`.
   */
  readonly keepOpen?: (raw: unknown, peer: number | null) => Promise<KeepOpenReply>;
  /**
   * The live view's feed (`createSessionFeeds(...).listen`): the session-events mod's child, held open and written its
   * pane's viewer count, bound by `peer` and never a field (docs/session-events.md SE3). Absent, answered `unsupported`.
   */
  readonly sessionFeed?: (raw: unknown, peer: number | null, sink: ListenerSink) => Promise<void>;
  readonly path?: string;
}

export interface LocalSocketHandle {
  /** Null when the listener could not bind; the daemon serves the relay regardless. */
  readonly path: string | null;
  readonly stop: () => void;
}

function isPlain(raw: unknown): raw is Plain {
  if (typeof raw !== "object" || raw === null) return false;
  const obj = raw as Record<string, unknown>;
  // `op` is checked as a bare string, not against OpName: an unknown op has to
  // reach the allowlist below and be refused, not fail shape validation with a
  // message that says nothing about why.
  return typeof obj["id"] === "string" && typeof obj["ts"] === "number" && typeof obj["op"] === "string";
}

function errorReply(op: string, re: string, message: string): Plain {
  const payload: ErrorResponse = { ok: false, code: "internal_error", message };
  return { id: crypto.randomUUID(), ts: Date.now(), op: op as OpName, re, payload };
}

function send(sock: Socket<undefined>, conn: Conn, plain: Plain): void {
  sendLine(sock, conn, JSON.stringify(plain));
}

/**
 * Always answers once there is an id to answer to: a broker handler that throws
 * still produces a structured reply, so the peer never waits out its deadline —
 * which for a brokered spawn is over a minute and a half. A reply past the frame
 * cap is replaced, not truncated; the peer would refuse it anyway.
 */
async function dispatchBroker(
  sock: Socket<undefined>,
  conn: Conn,
  raw: unknown,
  broker: LocalSocketOpts["broker"],
): Promise<void> {
  const id = brokerFrameId(raw);
  if (id === null) {
    log.warn("local socket: dropped a broker frame with no id");
    sock.end();
    return;
  }
  let reply: BrokerReply;
  if (broker === undefined) {
    // Info, not warn: a keyless MCP on a non-credential machine is a normal state, and asks on every remote call.
    log.info(`local socket: refused a broker frame id=${quote(id)} — this daemon does not broker`);
    reply = brokerFail(
      id,
      "broker_disabled",
      "this daemon's key is not service-delivered, so it brokers no requests to other machines",
    );
  } else {
    try {
      reply = await broker(raw);
    } catch (err) {
      log.error(`local socket: broker crashed: ${String(err)}`);
      reply = brokerFail(id, "internal_error", String(err));
    }
  }
  let line = JSON.stringify(reply);
  if (Buffer.byteLength(line, "utf8") >= MAX_FRAME_BYTES) {
    line = JSON.stringify(
      brokerFail(id, "reply_too_large", `the answer ran past the ${MAX_FRAME_BYTES}-byte frame cap`),
    );
  }
  sendLine(sock, conn, line);
}

/** Always answers, so the mod's sender can wait for the reply — and stay alive while its pid is walked. */
async function dispatchSessionEvent(
  sock: Socket<undefined>,
  conn: Conn,
  raw: unknown,
  ingest: LocalSocketOpts["sessionEvents"],
): Promise<void> {
  let reply: SessionEventReply;
  try {
    reply = ingest === undefined ? { ok: false, code: "unsupported" } : await ingest(raw, conn.peer, conn.gone.signal);
  } catch (err) {
    log.error(`local socket: session-event ingest crashed: ${String(err)}`);
    reply = { ok: false, code: "invalid" };
  }
  sendLine(sock, conn, JSON.stringify(reply));
}

/** Always answers, so `send_message` can wait for the reply — and stay alive while its pid is walked. */
async function dispatchMessage(
  sock: Socket<undefined>,
  conn: Conn,
  raw: unknown,
  messages: LocalSocketOpts["messages"],
): Promise<void> {
  let reply: MessageReply;
  try {
    reply = messages === undefined ? { ok: false, code: "unsupported" } : await messages.send(raw, conn.peer);
  } catch (err) {
    // Never the frame: it carries message text.
    log.error(`local socket: message delivery crashed: ${String(err)}`);
    reply = { ok: false, code: "internal" };
  }
  sendLine(sock, conn, JSON.stringify(reply));
}

/** Always answers, so a session's `watch_github` can wait for the reply — and stay alive while its pid is walked. */
async function dispatchWatch(
  sock: Socket<undefined>,
  conn: Conn,
  raw: unknown,
  watches: LocalSocketOpts["watches"],
): Promise<void> {
  let reply: WatchReply;
  try {
    reply = watches === undefined ? { ok: false, code: "unsupported" } : await watches(raw, conn.peer);
  } catch (err) {
    // Never the frame: it carries the watched URL.
    log.error(`local socket: watch handling crashed: ${String(err)}`);
    reply = { ok: false, code: "internal" };
  }
  sendLine(sock, conn, JSON.stringify(reply));
}

/** Always answers, so `keep_session_open` can report what the daemon did. */
async function dispatchKeepOpen(
  sock: Socket<undefined>,
  conn: Conn,
  raw: unknown,
  keepOpen: LocalSocketOpts["keepOpen"],
): Promise<void> {
  let reply: KeepOpenReply;
  try {
    reply = keepOpen === undefined ? { ok: false, code: "unsupported" } : await keepOpen(raw, conn.peer);
  } catch (err) {
    log.error(`local socket: keep-open handling crashed: ${String(err)}`);
    reply = { ok: false, code: "internal" };
  }
  sendLine(sock, conn, JSON.stringify(reply));
}

/** The main socket never serves the round's verbs (`custodian-socket.ts` does): whoever sends one is told so. */
function dispatchCustodian(sock: Socket<undefined>, conn: Conn): void {
  sendLine(sock, conn, JSON.stringify({ ok: false, code: "unsupported" }));
}

/** The connection stays open after this returns: the daemon writes to it as messages arrive. */
async function dispatchInbox(
  sock: Socket<undefined>,
  conn: Conn,
  raw: unknown,
  messages: LocalSocketOpts["messages"],
): Promise<void> {
  conn.listening = true;
  if (messages === undefined) {
    sendLine(sock, conn, JSON.stringify({ ok: false, code: "unsupported" }));
    sock.end();
    return;
  }
  const sink: ListenerSink = {
    write: (line) => {
      if (conn.gone.signal.aborted) return false;
      // A mod that stopped reading: its queue is not this daemon's to hold.
      if (conn.outbound.length > LISTENER_OUTBOUND_MAX) {
        sock.end();
        return false;
      }
      sendLine(sock, conn, line);
      return true;
    },
    close: () => sock.end(),
    gone: conn.gone.signal,
  };
  try {
    await messages.listen(raw, conn.peer, sink);
  } catch (err) {
    log.error(`local socket: inbox listener crashed: ${String(err)}`);
    sock.end();
  }
}

/** As `dispatchInbox`: the connection stays open, and the daemon writes the pane's viewer count to it. */
async function dispatchSessionFeed(
  sock: Socket<undefined>,
  conn: Conn,
  raw: unknown,
  sessionFeed: LocalSocketOpts["sessionFeed"],
): Promise<void> {
  conn.listening = true;
  if (sessionFeed === undefined) {
    sendLine(sock, conn, JSON.stringify({ ok: false, code: "unsupported" }));
    sock.end();
    return;
  }
  const sink: ListenerSink = {
    write: (line) => {
      if (conn.gone.signal.aborted) return false;
      if (conn.outbound.length > LISTENER_OUTBOUND_MAX) {
        sock.end();
        return false;
      }
      sendLine(sock, conn, line);
      return true;
    },
    close: () => sock.end(),
    gone: conn.gone.signal,
  };
  try {
    await sessionFeed(raw, conn.peer, sink);
  } catch (err) {
    log.error(`local socket: session-feed listener crashed: ${String(err)}`);
    sock.end();
  }
}

async function dispatch(
  sock: Socket<undefined>,
  conn: Conn,
  line: string,
  opts: Pick<
    LocalSocketOpts,
    "handle" | "broker" | "sessionEvents" | "messages" | "watches" | "keepOpen" | "sessionFeed"
  >,
): Promise<void> {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    log.warn("local socket: dropped a frame that is not JSON");
    sock.end();
    return;
  }
  if (conn.listening) {
    log.warn("local socket: dropped a frame on a listener's connection");
    sock.end();
    return;
  }
  // Ahead of the `Plain` check, and exclusive with it: a broker frame is never
  // handed to the op handler, whatever else it carries.
  if (isBrokerFrame(raw)) {
    await dispatchBroker(sock, conn, raw, opts.broker);
    return;
  }
  // Likewise exclusive: an event never reaches the op handler, and carries no `op` to try.
  if (isSessionEventFrameKind(raw)) {
    await dispatchSessionEvent(sock, conn, raw, opts.sessionEvents);
    return;
  }
  if (isMessageFrameKind(raw)) {
    await dispatchMessage(sock, conn, raw, opts.messages);
    return;
  }
  if (isInboxFrameKind(raw)) {
    await dispatchInbox(sock, conn, raw, opts.messages);
    return;
  }
  if (isSessionFeedFrameKind(raw)) {
    await dispatchSessionFeed(sock, conn, raw, opts.sessionFeed);
    return;
  }
  if (isWatchFrameKind(raw)) {
    await dispatchWatch(sock, conn, raw, opts.watches);
    return;
  }
  if (isKeepOpenFrameKind(raw)) {
    await dispatchKeepOpen(sock, conn, raw, opts.keepOpen);
    return;
  }
  if (isCustodianFrameKind(raw)) {
    dispatchCustodian(sock, conn);
    return;
  }
  if (!isPlain(raw)) {
    log.warn("local socket: dropped a malformed frame");
    sock.end();
    return;
  }
  if (!LOCAL_OPS.has(raw.op)) {
    // Logged here rather than left to the handler, which never sees it: a
    // refused op is exactly the line worth having when something local starts
    // probing what the socket will do.
    log.warn(`local socket: refused op=${quote(raw.op)} id=${quote(raw.id)} reason=op-not-allowed`);
    send(sock, conn, errorReply(raw.op, raw.id, `op "${raw.op}" is not available on the local socket`));
    return;
  }
  const reply = await opts.handle(raw);
  if (reply !== null) send(sock, conn, reply);
}

/**
 * The run directory is the access control (see `runDir`), so a directory we do
 * not own is not one to bind in — its mode is not ours to fix and its contents
 * are not ours to trust. Returns the problem, or null when the directory is
 * ready.
 *
 * `enforceMode` is false for a caller-supplied path: its parent is not ours to
 * chmod, and an explicit path under a shared directory would silently tighten
 * that directory to 0700. The uid check still applies.
 */
async function prepareRunDir(dir: string, enforceMode: boolean): Promise<string | null> {
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const info = await stat(dir);
    const uid = process.getuid?.();
    if (uid !== undefined && info.uid !== uid) return `${dir} belongs to another user`;
    // `mode` on mkdir only applies where it creates, so a directory left behind
    // by an older daemon is tightened here, on every start.
    if (enforceMode && (info.mode & 0o777) !== 0o700) await chmod(dir, 0o700);
    return null;
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

/**
 * Binds the local op socket, or reports why it could not and lets the daemon run
 * on. A machine with no local surface still relays, exactly as a machine with an
 * unwritable audit log still serves — degrading loudly beats refusing to start.
 */
export async function startLocalSocket(opts: LocalSocketOpts): Promise<LocalSocketHandle> {
  const path = opts.path ?? socketPath();
  const ownDir = opts.path === undefined;
  const dir = ownDir ? runDir() : dirname(path);

  const dirProblem = await prepareRunDir(dir, ownDir);
  if (dirProblem !== null) {
    log.warn(`local socket: not listening — ${dirProblem}`);
    return { path: null, stop: (): void => {} };
  }

  const conns = new Map<Socket<undefined>, Conn>();
  const handlers = {
    open: (sock: Socket<undefined>): void => {
      // Asked at once, while the fd is certainly open; only an event uses it.
      conns.set(sock, {
        inbound: EMPTY,
        outbound: EMPTY,
        peer: peerPid(socketFd(sock)),
        gone: new AbortController(),
        listening: false,
      });
    },
    close: (sock: Socket<undefined>): void => {
      conns.get(sock)?.gone.abort();
      conns.delete(sock);
    },
    error: (sock: Socket<undefined>): void => {
      conns.get(sock)?.gone.abort();
      conns.delete(sock);
    },
    drain: (sock: Socket<undefined>): void => {
      const conn = conns.get(sock);
      if (conn !== undefined) flush(sock, conn);
    },
    data: (sock: Socket<undefined>, chunk: Buffer): void => {
      const conn = conns.get(sock);
      if (conn === undefined) return;
      conn.inbound = Buffer.concat([conn.inbound, chunk]);
      if (conn.inbound.length > MAX_FRAME_BYTES) {
        log.warn(`local socket: dropped a peer over ${MAX_FRAME_BYTES} bytes`);
        conn.inbound = EMPTY;
        sock.end();
        return;
      }
      for (;;) {
        // Split on the newline *byte*: 0x0a never appears inside a multi-byte
        // UTF-8 sequence, so a prompt's non-ASCII text cannot be cut here.
        const nl = conn.inbound.indexOf(0x0a);
        if (nl === -1) break;
        const line = conn.inbound.subarray(0, nl).toString("utf8");
        conn.inbound = conn.inbound.subarray(nl + 1);
        if (line.trim() === "") continue;
        void dispatch(sock, conn, line, opts).catch((err: unknown) => {
          log.error(`local socket: dispatch crashed: ${String(err)}`);
        });
      }
    },
  };

  const listen = (): ReturnType<typeof Bun.listen<undefined>> =>
    Bun.listen<undefined>({ unix: path, socket: handlers });

  let server: ReturnType<typeof listen>;
  try {
    server = listen();
  } catch (err) {
    // EADDRINUSE covers both an orphaned socket file (a daemon killed -9) and a
    // non-socket squatting on the name. Probing by connecting is what tells a
    // corpse from a live daemon; only the corpse is ours to clear.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EADDRINUSE") {
      log.warn(`local socket: not listening at ${path} — ${err instanceof Error ? err.message : String(err)}`);
      return { path: null, stop: (): void => {} };
    }
    if (await localSocketReachable(path)) {
      log.warn(`local socket: not listening — another daemon already owns ${path}`);
      return { path: null, stop: (): void => {} };
    }
    await unlink(path).catch(() => {});
    try {
      server = listen();
    } catch (retryErr) {
      log.warn(
        `local socket: not listening at ${path} — ${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
      );
      return { path: null, stop: (): void => {} };
    }
  }

  // Belt-and-braces only: `Bun.listen` creates the socket 0755 and there is a
  // window before this lands, which is exactly why `runDir()` is 0700 and this
  // is not what the security argument rests on.
  await chmod(path, 0o600).catch(() => {});
  log.info(`local socket listening at ${path}`);

  return {
    path,
    // stop(true) unlinks the path, so a clean shutdown leaves nothing for the
    // next start to probe — and the supervisor's reload stops before it starts.
    stop: (): void => server.stop(true),
  };
}

/**
 * Doctor's view of the local surface. The directory mode is checked as well as
 * reachability, because it is the access control and a daemon that has not
 * restarted since it was loosened would not have tightened it yet.
 */
export async function localSocketChecks(path: string = socketPath()): Promise<readonly Check[]> {
  const checks: Check[] = [];
  const dir = dirname(path);
  const info = await stat(dir).catch(() => null);
  if (info !== null && (info.mode & 0o777) !== 0o700) {
    const mode = (info.mode & 0o777).toString(8).padStart(4, "0");
    checks.push({
      level: "warn",
      message: `${dir} is ${mode}, and its mode is what keeps the op socket to this user — \`seance restart\` tightens it to 0700`,
    });
  }
  checks.push(
    (await localSocketReachable(path))
      ? {
          level: "ok",
          message: `local op socket at ${path} — MCP get_sessions/despawn_session on this machine skip the relay`,
        }
      : {
          level: "warn",
          message: `no local op socket at ${path} — MCP get_sessions/despawn_session targeting this machine will fail until the daemon is running`,
        },
  );
  return checks;
}
