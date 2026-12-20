import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  isAgentSessionId,
  isAutonomyLevel,
  isRecord,
  SESSION_DIGEST_MIN_INTERVAL_MS,
  type AutonomyLevel,
  type Plan,
  type SessionDigestClaim,
} from "@seance/shared";
import { CODEX_PANES, CODEX_RUN_PREFIX } from "../agents/panes.ts";
import { DRAIN_PROMPT } from "../drain-ask.ts";
import { sessionKey, type ClaudeProcess, type SessionKey } from "../claude-process.ts";
import { log } from "../log.ts";
import type { SessionInbox } from "../messages.ts";
import { ancestorBelow, processNames, processStart } from "../peer.ts";
import { listPanePids, type BoundPane, type CodexState } from "../session-events.ts";
import { tmux } from "../tmux.ts";
import {
  connectCodex,
  initializeCodex,
  ownDirectory,
  type CodexAnswer,
  type CodexConnection,
  type CodexNotification,
} from "./client.ts";
import { askCodex, type AsksCall } from "./asks.ts";
import { createCodexDelivery, type CodexDelivery } from "./delivery.ts";
import {
  answerTail,
  codexSignals,
  codexViewEvents,
  mayCarryDigest,
  nextTool,
  stateOfStatus,
  turnIdOf,
  type CodexSignal,
  type HeldTool,
} from "./events.ts";
import { createRemoteSlot, remoteEnabled, remoteStatusCall, type RemoteSlot } from "./remote.ts";

/**
 * The daemon's live Codex sessions (DESIGN.md, Daemon, "Codex session events"; docs/codex.md, build order item 7): per
 * pane, the connection to its own `codex app-server`, the thread this daemon started on it, and what its notifications
 * say. One per daemon process, module-level like the launch's: the launch attaches a session (`track`), despawn's
 * graceful close interrupts one (`interrupt`), and the daemon's wiring hands in where states go (`configure`) and
 * re-joins the sessions a previous daemon process left running (`reconnectAll`).
 *
 * Bound by construction: a session's pane is the one its launch's window holds (or, on a reconnect, the one whose
 * start command names its run dir), its thread the id this daemon's own `thread/start` answered and its launch ledger
 * noted. A notification naming another thread is dropped (`codexSignals`). The daemon never answers a server request
 * (an approval): the connection reads none.
 *
 * A lost connection is no session's end: the pane is. The daemon re-dials a live pane's server a few times, and a pane
 * gone or dead is harvest's, as a Claude pane's is.
 *
 * The registry also keeps the machine's one remote-control slot (`remote.ts`, DESIGN.md, Daemon, "Codex remote
 * control"): every held session is a member, from its attach or re-join until it leaves the registry.
 */

/** A pane as an act names it: its id and the pid it was read under, so a pane id tmux reused is never acted on. */
export interface CodexPaneRef {
  readonly paneId: string;
  readonly pid: number | null;
}

/** Where a session's states and its login's readings go: the session-event step and the account. */
export interface CodexSink {
  readonly state: (pane: BoundPane, thread: string, process: ClaudeProcess | null, state: CodexState) => Promise<void>;
  readonly rateLimits: (value: unknown) => void;
}

export interface CodexSessionsConfig {
  readonly sink: CodexSink;
  /** The home's realpath: what a reconnect's `initialize` must answer. */
  readonly home: string;
  /** The thread id the launch ledger noted for a task's launch here: what a reconnect's `thread` must equal. */
  readonly launchSession: (taskId: string) => string | undefined;
  /**
   * Where a held session's inbox goes (`Messages.attachCodex`): registered each time its connection is held, closed when
   * the connection goes. Absent where this host runs no messaging: nothing reaches a Codex session then.
   */
  readonly inbox?: (pane: BoundPane, session: SessionKey | null, inbox: SessionInbox) => void;
  /** Whether the home is paired (`remote.json`): the slot is offered only then. */
  readonly paired: () => boolean;
  /**
   * How many open views the pane has (`SessionViews.viewers`): level 2 is mapped only while one is, and dropped
   * otherwise (docs/session-events.md SE3). Absent, nothing is mapped.
   */
  readonly viewers?: (paneId: string) => number;
  /** The turn-end classifier's deadline (`AsksOptions.after`); absent, `ASKS_TIMEOUT_MS` of real time. Tests hold it. */
  readonly asksDeadline?: (ms: number, fn: () => void) => () => void;
}

export interface CodexSessionsOptions {
  readonly panes: () => Promise<readonly BoundPane[]>;
  /** One `account/rateLimits/read` per this long, per session: the trailing one of a burst still goes. */
  readonly rateLimitsEveryMs?: number;
  /**
   * One digest-only report per this long, per session (`SESSION_DIGEST_MIN_INTERVAL_MS`, as the mod's): the trailing
   * one of a burst still goes, and a state report carries the snapshot whenever it goes.
   */
  readonly digestEveryMs?: number;
  /** A lost connection's re-dials, each after its delay, while the pane lives. */
  readonly reconnectDelaysMs?: readonly number[];
}

export interface CodexSessions {
  /**
   * For the launch: a listener to dial with, buffering what arrives before the thread is known, and the attach that
   * binds the session once `thread` is written. A launch that fails before attaching leaves nothing held.
   */
  readonly track: (
    runDir: string,
    level: AutonomyLevel,
  ) => {
    readonly listener: (notification: CodexNotification) => void;
    readonly attach: (thread: string, connection: CodexConnection, window: string) => Promise<void>;
  };
  /**
   * The graceful close's first step: the session's running turn interrupted (`turn/interrupt`), then its end awaited,
   * all within `graceMs`. Resolves at once for a pane no session here tracks, one whose pid moved, or one idle.
   */
  readonly interrupt: (
    pane: { readonly paneId: string; readonly pid: number | null },
    graceMs: number,
  ) => Promise<void>;
  /**
   * The drain's and the custodian's interrupt (docs/codex.md, item 11): `turn/interrupt` of the session's running turn,
   * never a key (pasting into Codex's composer wedges it: openai/codex#28167). True once the server took it; false for
   * a pane no session here tracks, one whose pid moved, one with no turn running or no connection. Its end arrives as
   * the session's turn-ended idle, as a turn's own end does.
   */
  readonly interruptTurn: (pane: CodexPaneRef) => Promise<boolean>;
  /**
   * The drain's ask: `DRAIN_PROMPT`, the one constant, as a new turn's only input (`turn/start`), never keys. Only for a
   * session here with no turn running; true once the server took it.
   */
  readonly drainTurn: (pane: CodexPaneRef) => Promise<boolean>;
  readonly configure: (config: CodexSessionsConfig) => void;
  /** Re-dials every live Codex pane's server this process does not hold: a daemon restart's resync. */
  readonly reconnectAll: () => Promise<void>;
  /** Whether the pane's session is held here (a test's and the reconnect's read). */
  readonly holds: (paneId: string) => boolean;
  /** The home's pairing changed (`remote.json`): the slot is offered, or taken back. */
  readonly remoteChanged: () => void;
  /** The pane whose server holds the remote-control slot, if any (a test's read). */
  readonly remoteHolder: () => string | null;
  /** Resolves once the slot has no step queued: for tests. */
  readonly remoteSettled: () => Promise<void>;
  /** Closes every connection; the servers run on in their panes, for the next daemon process to re-join. */
  readonly stop: () => void;
}

const RATE_LIMITS_EVERY_MS = 60_000;
const RECONNECT_DELAYS_MS = [1_000, 5_000, 30_000] as const;
/**
 * Notifications held before the thread is known, each kind to this many: the first turn's state changes and, counted
 * apart, its plan and tool items (`mayCarryDigest`); never a delta, and of the messages only the newest agent
 * message's tail (`earlyAnswerOf`), for the first turn's end's classifier.
 */
const EARLY_MAX = 32;
const EARLY_METHODS: ReadonlySet<string> = new Set([
  "thread/status/changed",
  "turn/started",
  "turn/completed",
  "thread/closed",
  "account/rateLimits/updated",
]);
const THREAD_FILE = "thread";
/** `run.sh` writes the server's pid here: the session's process, which `seance mcp` from it binds to (`sessionOf`). */
const SERVER_FILE = "server";
/** The launch writes the task's autonomy level here, for a reconnect's slot ranking (`agents/codex.ts`). */
export const LEVEL_FILE = "autonomy";
const RUN_DIR_PATTERN = /\/tmp\/seance-cx-[A-Za-z0-9]{1,32}\/run\.sh/u;

interface Session {
  readonly thread: string;
  readonly runDir: string;
  readonly level: AutonomyLevel | null;
  readonly pane: BoundPane;
  process: ClaudeProcess | null;
  connection: CodexConnection | null;
  turn: string | null;
  /** Ingest's order is the notifications': each state waits for the one before it. */
  chain: Promise<void>;
  readonly turnEnds: Set<() => void>;
  lastRead: number;
  readTimer: ReturnType<typeof setTimeout> | null;
  reading: boolean;
  /** The session digest (docs/session-events.md SE2, level 1): the latest plan, and the last tool item by its id. */
  plan: Plan | null;
  tool: HeldTool | null;
  /** The digest changed since a report last carried it. */
  digestDirty: boolean;
  lastDigest: number;
  digestTimer: ReturnType<typeof setTimeout> | null;
  /** Messages into the session: what it holds outlives a lost connection, as the session does. */
  readonly delivery: CodexDelivery;
  /** The inbox registered for the connection now held; aborted when it goes. */
  inbox: AbortController | null;
  /** This turn's last agent message's tail (`ASKS_TAIL`), for its end's classifier alone: dropped at every turn's edge. */
  answer: string | null;
  /** The turn-end classifier in flight (`asks.ts`), whose verdict the turn's idle report waits on. */
  asking: AsksCall | null;
  /** Bumped by every turn start, thread close and drop: a held turn-end idle goes only if none came since. */
  epoch: number;
}

export function createCodexSessions(opts: CodexSessionsOptions): CodexSessions {
  const everyMs = opts.rateLimitsEveryMs ?? RATE_LIMITS_EVERY_MS;
  const digestEvery = opts.digestEveryMs ?? SESSION_DIGEST_MIN_INTERVAL_MS;
  const delays = opts.reconnectDelaysMs ?? RECONNECT_DELAYS_MS;
  const sessions = new Map<string, Session>();
  let config: CodexSessionsConfig | null = null;
  let stopped = false;
  let slot: RemoteSlot | null = null;

  const newSlot = (next: CodexSessionsConfig): RemoteSlot =>
    createRemoteSlot({
      paired: next.paired,
      control: (runDir, method) => remoteStatusCall(runDir, next.home, method),
    });

  /** A session leaves the registry: the slot passes on if it held it. */
  const release = (session: Session): void => {
    if (sessions.get(session.pane.id) === session) sessions.delete(session.pane.id);
    slot?.leave(session.pane.id);
  };

  const endTurn = (session: Session): void => {
    session.turn = null;
    for (const resolve of session.turnEnds) resolve();
    session.turnEnds.clear();
  };

  const readRateLimits = async (session: Session): Promise<void> => {
    const connection = session.connection;
    if (connection === null || session.reading) return;
    session.reading = true;
    session.lastRead = Date.now();
    try {
      const answer = await connection.request("account/rateLimits/read", {});
      if (!stopped && answer.kind === "result") config?.sink.rateLimits(answer.value);
    } finally {
      session.reading = false;
    }
  };

  const onRateLimits = (session: Session): void => {
    if (session.readTimer !== null) return;
    const wait = session.lastRead + everyMs - Date.now();
    if (wait <= 0) {
      void readRateLimits(session);
      return;
    }
    session.readTimer = setTimeout(() => {
      session.readTimer = null;
      if (!stopped && sessions.get(session.pane.id) === session) void readRateLimits(session);
    }, wait);
    session.readTimer.unref?.();
  };

  /** Each report enters after the one before it: ingest's order is the notifications'. */
  const report = (session: Session, state: CodexState): void => {
    const sink = config?.sink;
    if (sink === undefined) return;
    session.chain = session.chain
      .then(() => sink.state(session.pane, session.thread, session.process, state))
      .catch((err: unknown) => log.warn(`codex: a session's state was not taken (${String(err)})`));
  };

  /** The whole snapshot, as a mod's frame carries it: a part left out is none. */
  const digestOf = (session: Session): SessionDigestClaim => ({
    ...(session.plan === null ? {} : { plan: session.plan }),
    ...(session.tool === null ? {} : { tool: session.tool.reading }),
  });

  const sendDigest = (session: Session): void => {
    session.digestDirty = false;
    session.lastDigest = Date.now();
    report(session, { sessionDigest: digestOf(session) });
  };

  /** A digest change with no state to ride: at most one report per `digestEvery`, the burst's last kept on a timer. */
  const onDigest = (session: Session): void => {
    session.digestDirty = true;
    if (session.digestTimer !== null) return;
    const wait = session.lastDigest + digestEvery - Date.now();
    if (wait <= 0) {
      sendDigest(session);
      return;
    }
    session.digestTimer = setTimeout(() => {
      session.digestTimer = null;
      if (!stopped && sessions.get(session.pane.id) === session && session.digestDirty) sendDigest(session);
    }, wait);
    session.digestTimer.unref?.();
  };

  /** A classifier in flight is dropped: its verdict settles false and its held report, if any, never goes. */
  const dropAsking = (session: Session): void => {
    session.epoch += 1;
    const call = session.asking;
    session.asking = null;
    call?.cancel();
  };

  const reportState = (session: Session, s: Extract<CodexSignal, { kind: "state" }>, asks: boolean): void => {
    // A state report carries the snapshot, so a change still pending goes with it; `ended` carries none.
    const carries = s.state !== "ended";
    if (carries) session.digestDirty = false;
    report(session, {
      state: s.state,
      ...(s.turnEnded === undefined ? {} : { turnEnded: s.turnEnded }),
      ...(asks ? { asks } : {}),
      ...(s.reason === undefined ? {} : { reason: s.reason }),
      ...(carries ? { sessionDigest: digestOf(session) } : {}),
    });
  };

  /**
   * A completed turn's end that left an answer waits on the classifier (at most `ASKS_TIMEOUT_MS`), as the mod's idle
   * does: one turn-end idle, carrying `asks` when the answer asks the person something. A newer turn (its start or its
   * busy or needs-input status), the thread's close or the session's end first drops the held report, as the mod's newer turn drops its idle; any other state
   * goes meanwhile and the turn's end still follows, so a hand-off or pass waiting on it never misses it. A failed
   * call is plain idle.
   */
  const turnEnded = (session: Session, s: Extract<CodexSignal, { kind: "state" }>): void => {
    const tail = session.answer;
    session.answer = null;
    const connection = session.connection;
    if (s.completed !== true || tail === null || connection === null) {
      reportState(session, s, false);
      return;
    }
    dropAsking(session);
    const after = config?.asksDeadline;
    const call = askCodex(connection, tail, { cwd: session.runDir, ...(after === undefined ? {} : { after }) });
    session.asking = call;
    const epoch = session.epoch;
    void call.verdict.then((asks) => {
      if (session.asking === call) session.asking = null;
      if (stopped || sessions.get(session.pane.id) !== session || session.epoch !== epoch) return;
      reportState(session, s, asks);
    });
  };

  const signal = (session: Session, s: CodexSignal): void => {
    switch (s.kind) {
      case "rateLimits":
        onRateLimits(session);
        return;
      case "answer":
        session.answer = s.tail;
        return;
      case "turn":
        if (s.turn === null) {
          endTurn(session);
          return;
        }
        dropAsking(session);
        session.answer = null;
        session.turn = s.turn;
        session.delivery.turnStarted(s.turn);
        return;
      case "plan":
        session.plan = s.plan.steps.length === 0 ? null : s.plan;
        onDigest(session);
        return;
      case "tool": {
        const next = nextTool(session.tool, s);
        if (next === session.tool) return;
        session.tool = next;
        onDigest(session);
        return;
      }
      case "state":
        if (s.turnEnded === true) turnEnded(session, s);
        else {
          // Never an idle after the thread's `ended`, nor after a newer turn's own state: its status goes `active`
          // before its `turn/started` names it.
          if (s.state !== "idle") dropAsking(session);
          reportState(session, s, false);
        }
    }
  };

  const hear = (session: Session, notification: CodexNotification): void => {
    if (stopped || sessions.get(session.pane.id) !== session) return;
    // The classifier's own thread, which `codexSignals` drops as any other thread's.
    session.asking?.hear(notification);
    for (const s of codexSignals(notification, session.thread, session.pane.path)) signal(session, s);
    if ((config?.viewers?.(session.pane.id) ?? 0) === 0) return;
    const events = codexViewEvents(notification, session.thread, session.pane.path);
    if (events.length > 0) report(session, { events });
  };

  /** The pane as the listing has it now, only under the session's own pid. */
  const livePane = async (session: Session): Promise<boolean> => {
    const now = (await opts.panes().catch(() => null))?.find((p) => p.id === session.pane.id);
    return now !== undefined && !now.dead && now.pid === session.pane.pid && now.taskId === session.pane.taskId;
  };

  const onClosed = async (session: Session, connection: CodexConnection): Promise<void> => {
    if (session.connection !== connection) return;
    session.connection = null;
    // The inbox drops with it: messaging holds what arrives for the reconnect's grace, as for a mod's child.
    closeInbox(session);
    // Its thread went with the connection: the turn's end goes now, plain, not at the classifier's deadline.
    session.asking?.cancel();
    // Nothing more will say the turn ended on this connection: a close waiting on it stops waiting.
    endTurn(session);
    for (const delay of delays) {
      // oxlint-disable-next-line no-await-in-loop -- each re-dial waits its own delay
      await Bun.sleep(delay);
      if (stopped || sessions.get(session.pane.id) !== session) return;
      // oxlint-disable-next-line no-await-in-loop -- as above
      if (!(await livePane(session))) {
        release(session);
        return;
      }
      // oxlint-disable-next-line no-await-in-loop -- as above
      if (await rejoin(session)) return;
    }
    if (sessions.get(session.pane.id) === session) {
      release(session);
      log.warn("codex: lost a session's server connection — its state is no longer read until the daemon restarts");
    }
  };

  const hold = (session: Session, connection: CodexConnection): void => {
    session.connection = connection;
    void connection.closed.then(() => onClosed(session, connection));
    openInbox(session);
  };

  /** The session's inbox for the connection now held: messaging's one listener for the pane. */
  const openInbox = (session: Session): void => {
    const attach = config?.inbox;
    closeInbox(session);
    if (attach === undefined || stopped) return;
    const controller = new AbortController();
    session.inbox = controller;
    attach(session.pane, session.process?.key ?? null, {
      take: (line) => !controller.signal.aborted && session.delivery.take(line),
      close: () => {
        controller.abort();
      },
      gone: controller.signal,
    });
  };

  const closeInbox = (session: Session): void => {
    session.inbox?.abort();
    session.inbox = null;
  };

  /**
   * Dials the session's server again, resumes its thread (a connection that only reads a thread hears none of its
   * turns: the item 7 spike) and re-reads its status and running turn. True once held.
   */
  const rejoin = async (session: Session): Promise<boolean> => {
    const home = config?.home;
    if (home === undefined) return false;
    const connection = await connectCodex(session.runDir, (n) => hear(session, n));
    if (connection === null) return false;
    const ok = await resync(session, connection, home).catch(() => false);
    if (!ok || stopped || sessions.get(session.pane.id) !== session) {
      connection.close();
      return false;
    }
    hold(session, connection);
    // What a lost connection left held goes now: a held request still wakes the session it was meant to.
    session.delivery.resumed();
    return true;
  };

  const resync = async (session: Session, connection: CodexConnection, home: string): Promise<boolean> => {
    if (!(await initializeCodex(connection, home)).ok) return false;
    const resumed = await connection.request("thread/resume", { threadId: session.thread, excludeTurns: true });
    const thread = field(resultOf(resumed), "thread");
    if (field(thread, "id") !== session.thread) return false;
    const state = stateOfStatus(field(thread, "status"));
    if (state?.state === "busy" || state?.state === "needs-input") {
      // The running turn's id, for a close's interrupt: the newest turn, only when still in progress.
      const listed = await connection.request("thread/turns/list", {
        threadId: session.thread,
        limit: 1,
        itemsView: "notLoaded",
      });
      const data = field(resultOf(listed), "data");
      const newest: unknown = Array.isArray(data) ? data[0] : undefined;
      if (field(newest, "status") === "inProgress") session.turn = turnIdOf(newest);
    }
    if (state !== null) signal(session, state);
    return true;
  };

  /** The pane's session process: the server `run.sh` noted, only while it is `codex` under that pane. */
  const serverOf = async (runDir: string, pane: BoundPane): Promise<ClaudeProcess | null> => {
    const text = await readFile(join(runDir, SERVER_FILE), "utf8").catch(() => "");
    const pid = Number(text.trim());
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    if (!(await processNames(pid)).some((name) => CODEX_PANES.process.test(name))) return null;
    if ((await ancestorBelow(pid, new Map([[pane.pid, true]]))) === null) return null;
    const start = processStart(pid);
    return start === null ? null : { pid, start, key: sessionKey(pid, start) };
  };

  const fresh = (thread: string, runDir: string, pane: BoundPane, level: AutonomyLevel | null): Session => {
    const session: Session = {
      thread,
      runDir,
      level,
      pane,
      process: null,
      connection: null,
      turn: null,
      chain: Promise.resolve(),
      turnEnds: new Set(),
      lastRead: -Infinity,
      readTimer: null,
      reading: false,
      plan: null,
      tool: null,
      digestDirty: false,
      lastDigest: -Infinity,
      digestTimer: null,
      delivery: createCodexDelivery({
        thread,
        connection: () => session.connection,
        turn: () => session.turn,
        refused: (method, answer) =>
          log.warn(
            `codex: a message did not wake its session (its text was kept): its ${method} was refused (${
              answer.kind === "error" ? `error ${answer.code ?? "without a code"}` : answer.kind
            })`,
          ),
      }),
      inbox: null,
      answer: null,
      asking: null,
      epoch: 0,
    };
    return session;
  };

  /** The session held for the pane, only while it runs under the pid the caller read: never a reused pane id's. */
  const heldAt = (pane: CodexPaneRef): Session | null => {
    const session = sessions.get(pane.paneId);
    return session === undefined || stopped || session.pane.pid !== pane.pid ? null : session;
  };

  const drop = (session: Session): void => {
    if (session.readTimer !== null) clearTimeout(session.readTimer);
    if (session.digestTimer !== null) clearTimeout(session.digestTimer);
    closeInbox(session);
    dropAsking(session);
    session.answer = null;
    session.connection?.close();
    endTurn(session);
  };

  return {
    track: (runDir, level) => {
      const early: CodexNotification[] = [];
      // Counted apart, so a first turn's tool items never crowd out its states; one list, so their order is kept.
      let earlyStates = 0;
      let earlyDigest = 0;
      let session: Session | null = null;
      return {
        listener: (notification): void => {
          if (session !== null) {
            hear(session, notification);
            return;
          }
          if (EARLY_METHODS.has(notification.method) && earlyStates < EARLY_MAX) {
            earlyStates += 1;
            early.push(notification);
          } else if (mayCarryDigest(notification) && earlyDigest < EARLY_MAX) {
            earlyDigest += 1;
            early.push(notification);
          } else {
            // A first turn quicker than the attach still has its answer classified: only the newest, only its tail.
            const answer = earlyAnswerOf(notification);
            if (answer === null) return;
            const held = early.findIndex((n) => n.method === EARLY_ANSWER);
            if (held !== -1) early.splice(held, 1);
            early.push(answer);
          }
        },
        attach: async (thread, connection, window): Promise<void> => {
          if (stopped) return;
          const listed = await tmux(["display-message", "-p", "-t", window, "#{pane_id}"]);
          const paneId = listed.exitCode === 0 ? listed.stdout.trim() : "";
          const pane = (await opts.panes()).find((p) => p.id === paneId && !p.dead);
          if (pane === undefined || stopped) return;
          const held = sessions.get(pane.id);
          if (held !== undefined) {
            drop(held);
            release(held);
          }
          const attached = fresh(thread, runDir, pane, level);
          attached.process = await serverOf(runDir, pane);
          sessions.set(pane.id, attached);
          session = attached;
          hold(attached, connection);
          for (const notification of early.splice(0)) hear(attached, notification);
          slot?.join({ paneId: pane.id, runDir, level });
        },
      };
    },
    interrupt: async (pane, graceMs): Promise<void> => {
      const session = sessions.get(pane.paneId);
      if (session === undefined || session.pane.pid !== pane.pid) return;
      const { connection, turn } = session;
      if (connection === null || turn === null) return;
      const deadline = Date.now() + graceMs;
      const ended = new Promise<void>((resolve) => {
        session.turnEnds.add(resolve);
      });
      const answer = await connection.request("turn/interrupt", { threadId: session.thread, turnId: turn }, graceMs);
      if (answer.kind !== "result") return;
      const left = deadline - Date.now();
      if (left <= 0) return;
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        ended,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, left);
        }),
      ]);
      clearTimeout(timer);
    },
    interruptTurn: async (pane): Promise<boolean> => {
      const session = heldAt(pane);
      if (session === null || session.connection === null || session.turn === null) return false;
      const answer = await session.connection.request("turn/interrupt", {
        threadId: session.thread,
        turnId: session.turn,
      });
      return answer.kind === "result";
    },
    drainTurn: async (pane): Promise<boolean> => {
      const session = heldAt(pane);
      if (session === null || session.connection === null || session.turn !== null) return false;
      const answer = await session.connection.request("turn/start", {
        threadId: session.thread,
        input: [{ type: "text", text: DRAIN_PROMPT, text_elements: [] }],
      });
      return answer.kind === "result";
    },
    // A config reload stops one daemon instance and starts the next in this process: the registry runs again.
    configure: (next): void => {
      stopped = false;
      config = next;
      slot?.stop();
      slot = newSlot(next);
    },
    reconnectAll: async (): Promise<void> => {
      const home = config?.home;
      if (home === undefined || stopped) return;
      const panes = (await opts.panes()).filter((p) => p.agent === "codex" && p.ours && !p.dead);
      if (panes.length === 0) return;
      const commands = await startCommands();
      await Promise.all(
        panes
          .filter((pane) => !sessions.has(pane.id))
          .map(async (pane) => {
            const runDir = runDirOf(commands.get(pane.id));
            if (runDir === null || (await ownDirectory(runDir)) === null) return;
            const thread = (await readFile(join(runDir, THREAD_FILE), "utf8").catch(() => "")).trim();
            if (!isAgentSessionId(thread)) return;
            // A tasked pane's thread is the one its launch noted: the run dir's file alone could be any thread.
            if (pane.taskId !== null && config?.launchSession(pane.taskId) !== thread) return;
            if (stopped || sessions.has(pane.id)) return;
            const level = await levelOf(runDir);
            const session = fresh(thread, runDir, pane, level);
            session.process = await serverOf(runDir, pane);
            sessions.set(pane.id, session);
            if (!(await rejoin(session))) {
              if (sessions.get(pane.id) === session) sessions.delete(pane.id);
              return;
            }
            // A server the previous daemon process gave the slot keeps it: its remote control outlived that process.
            const status = await remoteStatusCall(runDir, home, "remoteControl/status/read");
            if (stopped || sessions.get(pane.id) !== session) return;
            slot?.join({ paneId: pane.id, runDir, level }, status !== null && remoteEnabled(status));
          }),
      );
    },
    holds: (paneId) => sessions.has(paneId),
    remoteChanged: (): void => slot?.reconcile(),
    remoteHolder: () => slot?.holder() ?? null,
    remoteSettled: async (): Promise<void> => {
      await slot?.settled();
    },
    stop: (): void => {
      stopped = true;
      for (const session of sessions.values()) drop(session);
      sessions.clear();
      // The servers keep remote control as they keep running: the next daemon process re-joins the holder.
      slot?.stop();
    },
  };
}

/** The level the launch wrote to the run dir, else null (an item 7 launch wrote none). */
async function levelOf(runDir: string): Promise<AutonomyLevel | null> {
  const text = (await readFile(join(runDir, LEVEL_FILE), "utf8").catch(() => "")).trim();
  return isAutonomyLevel(text) ? text : null;
}

/** Each pane's start command, by pane id: where a Codex pane's run dir is named. */
async function startCommands(): Promise<ReadonlyMap<string, string>> {
  const listed = await tmux(["list-panes", "-a", "-F", "#{pane_id}|#{pane_start_command}"]);
  const commands = new Map<string, string>();
  if (listed.exitCode !== 0) return commands;
  for (const line of listed.stdout.split("\n")) {
    const at = line.indexOf("|");
    if (at > 0) commands.set(line.slice(0, at), line.slice(at + 1));
  }
  return commands;
}

/** The run dir a Codex pane's start command names (`paneCommand`), else null. */
export function runDirOf(command: string | undefined): string | null {
  const match = command === undefined ? null : RUN_DIR_PATTERN.exec(command);
  if (match === null) return null;
  const dir = match[0].slice(0, -"/run.sh".length);
  return dir.startsWith(CODEX_RUN_PREFIX) ? dir : null;
}

const EARLY_ANSWER = "item/completed";

/** An agent message's completion reduced to its thread and tail (`answerTail`), else null: what the early buffer holds. */
function earlyAnswerOf(notification: CodexNotification): CodexNotification | null {
  if (notification.method !== EARLY_ANSWER || !isRecord(notification.params)) return null;
  const tail = answerTail(notification.params["item"]);
  if (tail === null) return null;
  const { threadId } = notification.params;
  return { method: EARLY_ANSWER, params: { threadId, item: { type: "agentMessage", text: tail } } };
}

function resultOf(answer: CodexAnswer): unknown {
  return answer.kind === "result" ? answer.value : undefined;
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) ? value[key] : undefined;
}

/** The daemon process's one registry: the launch, despawn's close and the daemon's wiring all reach this one. */
export const codexSessions: CodexSessions = createCodexSessions({ panes: listPanePids });
