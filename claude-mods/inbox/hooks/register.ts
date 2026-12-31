import type { EngineInterface, PromptSubmitResult, Register } from "claude-code";
import type { Waiting } from "../types/index.d.ts";

/**
 * Delivers messages other séance sessions sent to this one (DESIGN.md, "Session
 * messages"). At `session.start` it starts one child, the daemon CLI's `inbox`
 * command, which holds a connection to the local seanced; each message comes back
 * as one JSON line whose `push` text the daemon rendered, wrapper and fence
 * included. This mod pushes that text verbatim and holds no wording of its own.
 * The daemon binds the connection to a tmux pane by this child's pid and sends only
 * what was addressed to that pane's task, or answers a message that session sent
 * (a session with no task is reached only so), so nothing here names a pane or a task.
 *
 * Delivery is by two engine calls and nothing else: never `asUser` (a message is
 * not the person's own words and must read as a plugin's), never `$.prompt.fill`
 * and never tmux keys (they would land in whatever the person is typing). A
 * question or a request is `$.prompt.submit`, which waits for a running turn to
 * end and wakes an idle session; so is a note the daemon marked `wake`, which is a
 * reply to a question or request this session itself sent (the daemon's own table
 * says so, never the sender: a line without it appends, as an older daemon's all do).
 * A question or a `wake` note that comes while the main loop's turn runs waits here
 * for that turn to end, and all that waited go as one prompt: nothing could have read
 * them sooner, and what `read_messages` returned meanwhile is not sent again. A
 * request never waits here nor joins others: pulled text is read but not obeyed, so
 * reading one must not cancel its prompt, and the user's own reply from the app comes
 * as a request too. The engine queues it behind the turn.
 * Any other note is `$.session.append`, a row added at once
 * (the model reads it within a running turn too) that never wakes an idle session,
 * held back only while a dialog is open and flushed when the last one closes. Any text over the daemon's push cap
 * arrives as a stub naming `read_messages`, whose body is kept here.
 *
 * Every message is also kept (newest within the cap the daemon's ack names) for
 * `read_messages`, in this worker's memory only: a hooks-worker respawn loses
 * them, and the tool says so. The tool returns what the model has not been shown,
 * or with `all` everything kept (a compaction keeps no delivery verbatim). What waits
 * for a turn's end is also in `$.state`, which outlives a respawn and a reload.
 *
 * Engine events only, never `classic.*` (see session-events). No `prompt.compose`
 * hook: the managed `cc-plugin-sec-default` skips it and prints a notice in every
 * session, so the standing instruction rests on the spawn's command line alone
 * (DESIGN.md, "Session messages").
 *
 * Fire-and-forget throughout: nothing waits on the daemon, and a missing `bun`, a
 * stopped daemon or one that predates the frame costs the session nothing but a
 * backed-off retry.
 */

/** `mcp__<plugin>__<name>` for the tool this mod registers. */
const READ_MESSAGES = "mcp__inbox__read_messages";

/** Before the first ack; the daemon's own caps (`keep`) replace them. */
const DEFAULT_KEEP = { messages: 32, bytes: 262_144 } as const;

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 15_000;
/** A refusal a retry does not change soon: the daemon runs no delivery (exit 3), or the pane is no task's (exit 4). */
const REFUSED_RETRY_MS = 5 * 60_000;
const REFUSED_EXITS: ReadonlySet<number | null> = new Set([3, 4]);
/**
 * `unbound` (exit 5) is mostly permanent (a claude in another tmux server) but also what the daemon answers while a
 * pane list or a peer lookup fails for a moment. Kept under the daemon's 120 s listener grace, so a message held for
 * a listener that was refused by such a failure still meets the next try.
 */
const UNBOUND_RETRY_MS = 60_000;
const UNBOUND_EXIT = 5;

/** session.end reasons after which the same process, in the same pane, carries on. */
const CONTINUES: ReadonlySet<string> = new Set(["clear", "resume"]);

const KINDS: ReadonlySet<string> = new Set(["note", "question", "request"]);

/** Between messages in one prompt or one `read_messages` answer; each body is in the daemon's fence, which it cannot end. */
const SEPARATOR = "\n\n---\n\n";

/** Push text in one prompt; the rest goes in the next, submitted right behind it. */
const FOLD_MAX_BYTES = 32_768;

const WAITING = { plugin: "inbox", key: "waiting" } as const;

const NOTHING_HELD =
  "No messages yet. If a message said to call this tool and nothing is here, it was lost when the inbox plugin reloaded; ask its sender (named in that message) to send it again.";

/**
 * The daemon's entry point, by path from this mod's own folder: a directory
 * marketplace is read in place, so the mod and the daemon are always the same
 * checkout. Copied from session-events because each mod is its own plugin root and
 * nothing outside the folder can be imported. Exported for tests.
 */
export function daemonMain(pluginRoot: string): string {
  const parts = pluginRoot.replace(/\/+$/u, "").split("/");
  // The plugin folder is <checkout>/claude-mods/<mod>.
  return [...parts.slice(0, -2), "daemon", "src", "main.ts"].join("/");
}

/**
 * How long to wait before the child is started again, and the failure delay for the
 * one after. An exit after an ack (a rebind, a daemon restart) restarts at once-ish
 * and resets the failure delay; an explicit refusal (`unsupported`, an untasked
 * pane) waits out what a retry would not change, and an unbindable pane a minute; anything else,
 * including a close with no reply and no daemon at all, doubles from one second to
 * fifteen, since a pulled-but-not-restarted daemon looks exactly like that during a
 * self-update. Exported for tests.
 */
export function restartDelay(
  exitCode: number | null,
  acked: boolean,
  failureMs: number,
): { readonly delayMs: number; readonly failureMs: number } {
  if (acked) return { delayMs: FIRST_RETRY_MS, failureMs: FIRST_RETRY_MS };
  if (REFUSED_EXITS.has(exitCode)) return { delayMs: REFUSED_RETRY_MS, failureMs };
  if (exitCode === UNBOUND_EXIT) return { delayMs: UNBOUND_RETRY_MS, failureMs };
  return { delayMs: failureMs, failureMs: Math.min(failureMs * 2, MAX_RETRY_MS) };
}

interface Held {
  readonly id: string;
  readonly text: string;
  /** The model has the whole text: a row or a prompt that entered, or an earlier `read_messages`. */
  shown: boolean;
}

/** A line the daemon sent for this session: its push text, and the full body when the push is a stub. */
interface Delivery {
  readonly id: string;
  readonly messageKind: string;
  readonly push: string;
  readonly body?: string;
  readonly wake?: true;
}

/**
 * Everything a registration tracks. Created inside `register`, so each registration
 * (and each test) starts fresh; a value passed to top-level functions because the
 * hooks compiler only follows `$` into functions declared at the top of the file.
 */
interface Tracker {
  /** What holds a loop on a person, by tool_use_id; the value is the loop's `agentId` (unset: main). */
  readonly outstanding: Map<string, string | undefined>;
  keep: { messages: number; bytes: number };
  /** Oldest first, capped by `keep`. */
  held: Held[];
  /** Notes waiting for the dialogs to close. */
  pendingNotes: Delivery[];
  /** Questions and `wake` notes that came during the main loop's turn, oldest first; `$.state` holds a copy. */
  waiting: Waiting[];
  /** The main loop's turn is running. False after a respawn until the next turn: a push then goes at once, as if idle. */
  running: boolean;
  /** Writes of `waiting` to `$.state`, in order. */
  saved: Promise<void>;
  buffer: string;
  /** The running listen loop: null before the first `session.start`, after a terminal `session.end` and after a loop gave up. */
  loop: Loop | null;
  /** A session in a tmux pane has started and not ended for good: a loop that gave up is begun again at its next turn. */
  live: boolean;
  registered: boolean;
  /** `$.state` has been read for what an earlier copy of this module left. */
  restored: boolean;
  /** The current child has been acked: it spoke to a daemon that runs delivery. */
  acked: boolean;
  /** Ids for an AskUserQuestion call that carries none. */
  anonymous: number;
}

/** One listen loop's lifetime. A new loop never shares a `stopped` flag with an old one still winding down. */
interface Loop {
  stopped: boolean;
  /** Aborts when the loop is told to stop, so a wait on the child or on a backoff ends at once. */
  readonly signal: AbortSignal;
  readonly cancel: () => void;
}

function newLoop(): Loop {
  const abort = new AbortController();
  const loop: Loop = {
    stopped: false,
    signal: abort.signal,
    cancel: () => {
      loop.stopped = true;
      abort.abort();
    },
  };
  return loop;
}

/**
 * `next`, or undefined once `signal` aborts. The listener is removed again when `next` settles, so a long-lived
 * loop holds nothing per piece (racing a never-settling promise would keep one reaction for each).
 */
function untilAborted<T>(next: Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  return new Promise<T | undefined>((resolve, reject) => {
    if (signal.aborted) {
      resolve(undefined);
      return;
    }
    const onAbort = (): void => resolve(undefined);
    signal.addEventListener("abort", onAbort, { once: true });
    next.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function newTracker(): Tracker {
  return {
    outstanding: new Map(),
    keep: { ...DEFAULT_KEEP },
    held: [],
    pendingNotes: [],
    waiting: [],
    running: false,
    saved: Promise.resolve(),
    buffer: "",
    loop: null,
    live: false,
    registered: false,
    restored: false,
    acked: false,
    anonymous: 0,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Drops until both caps hold: the oldest the model has been shown, else the oldest; the newest is always kept. */
function trim(t: Tracker): void {
  let bytes = t.held.reduce((sum, h) => sum + byteLength(h.text), 0);
  while (t.held.length > 1 && (t.held.length > t.keep.messages || bytes > t.keep.bytes)) {
    const shown = t.held.slice(0, -1).findIndex((h) => h.shown);
    const [dropped] = t.held.splice(Math.max(shown, 0), 1);
    if (dropped !== undefined) bytes -= byteLength(dropped.text);
  }
}

function hold(t: Tracker, d: Waiting): void {
  t.held.push({ id: d.id, text: d.body ?? d.push, shown: false });
  trim(t);
}

/** A stub's push is not its body: that one stays unread until `read_messages` returns it. */
function markShown(t: Tracker, pushed: readonly Waiting[]): void {
  const whole = new Set(pushed.filter((d) => d.body === undefined).map((d) => d.id));
  for (const h of t.held) if (whole.has(h.id)) h.shown = true;
}

async function write($: EngineInterface, after: Promise<void>, waiting: Waiting[]): Promise<void> {
  await after;
  try {
    await $.state.set(WAITING, waiting);
  } catch {
    // Costs only what a respawn before the turn's end would lose.
  }
}

/** Never awaited by a hook; the writes land in order. */
function save($: EngineInterface, t: Tracker): void {
  t.saved = write($, t.saved, [...t.waiting]);
}

/** Never awaited by the reader: a submit stays pending until a running turn ends. False when the prompt did not enter. */
async function submit($: EngineInterface, t: Tracker, pushed: readonly Waiting[]): Promise<boolean> {
  try {
    const entered: PromptSubmitResult = await $.prompt.submit({ text: pushed.map((d) => d.push).join(SEPARATOR) });
    if (entered.drop !== undefined) return false;
    markShown(t, pushed);
    return true;
  } catch {
    // The session is going away, or a plugin above refused.
    return false;
  }
}

/** Splits at `FOLD_MAX_BYTES` of push text; a push over it alone is a fold of its own. */
function folds(waiting: readonly Waiting[]): Waiting[][] {
  const out: Waiting[][] = [];
  let bytes = 0;
  for (const d of waiting) {
    const size = byteLength(d.push);
    const last = out.at(-1);
    if (last === undefined || bytes + size > FOLD_MAX_BYTES) {
      out.push([d]);
      bytes = size;
    } else {
      last.push(d);
      bytes += size;
    }
  }
  return out;
}

/**
 * Submits all that waits. The copy in `$.state` is cleared only once the prompts entered: a respawn between repeats a
 * message, never loses one. What did not enter (the engine drops a prompt while the person's Stop stands) waits for the
 * end of the next turn, so a standing refusal is not retried in a loop.
 */
async function drain($: EngineInterface, t: Tracker): Promise<void> {
  if (t.waiting.length === 0) return;
  const batches = folds(t.waiting.splice(0));
  const entered = await Promise.all(batches.map((batch) => submit($, t, batch)));
  t.waiting.unshift(...batches.filter((_, i) => entered[i] === false).flat());
  save($, t);
}

/** Once per registration: what an earlier copy of this module left waiting when it was reloaded or its worker was lost. */
async function restore($: EngineInterface, t: Tracker): Promise<void> {
  const { value } = await $.state.get(WAITING);
  if (value === undefined || value.length === 0) return;
  for (const d of value) hold(t, d);
  t.waiting.unshift(...value);
  if (!t.running) await drain($, t);
}

function append($: EngineInterface, t: Tracker, d: Delivery): void {
  $.session.append({ message: { type: "user", content: [{ type: "text", text: d.push }] } }).then(
    () => markShown(t, [d]),
    () => {
      // As in `submit`; `read_messages` still has it.
    },
  );
}

function flushNotes($: EngineInterface, t: Tracker): void {
  if (t.outstanding.size > 0) return;
  for (const note of t.pendingNotes.splice(0)) append($, t, note);
}

function parseDelivery(value: unknown): Delivery | null {
  if (!isRecord(value) || value["v"] !== 1) return null;
  const { id, messageKind, push, body, wake } = value;
  if (typeof id !== "string" || typeof messageKind !== "string" || !KINDS.has(messageKind)) return null;
  if (typeof push !== "string" || (body !== undefined && typeof body !== "string")) return null;
  return { id, messageKind, push, ...(body === undefined ? {} : { body }), ...(wake === true ? { wake } : {}) };
}

function onAck(t: Tracker, ack: Record<string, unknown>): void {
  t.acked = true;
  const keep = ack["keep"];
  if (!isRecord(keep)) return;
  const { messages, bytes } = keep;
  if (typeof messages === "number" && messages > 0) t.keep.messages = messages;
  if (typeof bytes === "number" && bytes > 0) t.keep.bytes = bytes;
}

function onLine($: EngineInterface, t: Tracker, line: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return;
  }
  if (isRecord(parsed) && parsed["ok"] === true) {
    onAck(t, parsed);
    return;
  }
  // `{ok:false}`: the child exits next and the loop backs off.
  const delivery = parseDelivery(parsed);
  if (delivery === null) return;
  hold(t, delivery);
  if (delivery.messageKind === "request") {
    void submit($, t, [delivery]);
    return;
  }
  if (delivery.messageKind === "question" || delivery.wake === true) {
    const { id, push, body } = delivery;
    t.waiting.push({ id, push, ...(body === undefined ? {} : { body }) });
    if (t.running) save($, t);
    else void drain($, t);
    return;
  }
  if (t.outstanding.size > 0) {
    t.pendingNotes.push(delivery);
    return;
  }
  append($, t, delivery);
}

function onText($: EngineInterface, t: Tracker, text: string): void {
  t.buffer += text;
  let end = t.buffer.indexOf("\n");
  while (end >= 0) {
    const line = t.buffer.slice(0, end);
    t.buffer = t.buffer.slice(end + 1);
    if (line !== "") onLine($, t, line);
    end = t.buffer.indexOf("\n");
  }
}

/** One child's life: its stdout lines to `onLine`, ending with its exit code (null on a signal, a stop or a failed start). */
async function runChild($: EngineInterface, t: Tracker, loop: Loop): Promise<number | null> {
  t.acked = false;
  t.buffer = "";
  try {
    const proc = $.process.spawn({ argv: ["bun", daemonMain($.plugin.root), "inbox"] });
    // By hand, not `for await`: the exit code is the generator's return value.
    for (;;) {
      // oxlint-disable-next-line no-await-in-loop -- pieces in order
      const step = await untilAborted(proc.next(), loop.signal);
      if (step === undefined) {
        // The session ended for good: leaving the stream is what kills the child.
        proc.return({ code: null, signal: null }).catch(() => {});
        return null;
      }
      if (step.done === true) return step.value.code;
      // stderr carries nothing the session needs: the CLI is silent by design.
      if (step.value.stream === "stdout") onText($, t, step.value.text);
    }
  } catch {
    // `bun` missing, or the child could not start.
    return null;
  } finally {
    t.buffer = "";
  }
}

/**
 * One backoff wait; false when the loop should end. The wait is the engine's `$.clock.sleep`, never a timer of this
 * module's own: a hot reload cancels the old environment's waits, which rejects here and ends the loop, where a raw
 * timer would fire into an unloaded `$` and retry as a zombie. A rejection that is not the loop's own stop is told
 * apart only by trying once more: a plugin above may refuse one clock dispatch, and a hot reload refuses every one.
 */
async function backoff($: EngineInterface, loop: Loop, ms: number): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      // oxlint-disable-next-line no-await-in-loop -- the second try follows the first's failure
      await $.clock.sleep(ms, { signal: loop.signal });
      return true;
    } catch {
      if (loop.stopped) return false;
    }
  }
  $.ui.log("inbox: the listener's backoff wait was refused twice; it starts again at the next turn", { to: "debug" });
  return false;
}

/**
 * The child for the session's life: restarted with backoff until the session ends for good, or until its backoff
 * can no longer wait (then the next `turn.start` begins another loop).
 */
async function listenLoop($: EngineInterface, t: Tracker, loop: Loop): Promise<void> {
  let failureMs = FIRST_RETRY_MS;
  try {
    while (!loop.stopped) {
      // oxlint-disable-next-line no-await-in-loop -- one child at a time
      const code = await runChild($, t, loop);
      if (loop.stopped) return;
      const next = restartDelay(code, t.acked, failureMs);
      failureMs = next.failureMs;
      // oxlint-disable-next-line no-await-in-loop -- the backoff
      if (!(await backoff($, loop, next.delayMs))) return;
    }
  } finally {
    // The next `session.start` may begin a loop of its own; a stopped loop was already replaced or cleared.
    if (t.loop === loop) t.loop = null;
  }
}

function beginLoop($: EngineInterface, t: Tracker): void {
  const loop = newLoop();
  t.loop = loop;
  listenLoop($, t, loop).catch(() => {
    // runChild already swallows; this only keeps a bug here from going unhandled.
  });
}

/** Moves the main loop's own dialogs out, as session-events' `dropMain` does: one cannot be open across its turn events. */
function dropMain(t: Tracker): void {
  for (const [id, loop] of t.outstanding) {
    if (loop === undefined) t.outstanding.delete(id);
  }
}

async function start($: EngineInterface, t: Tracker): Promise<void> {
  // Outside a tmux pane (no tmux, or a `claude --bg` session's pty host) the daemon
  // could bind nothing: no child, no tool.
  const pane = await $.env.get("TMUX_PANE");
  if (pane === undefined || pane === "") return;
  if (!t.registered) {
    t.registered = true;
    await $.tool.register({
      name: "read_messages",
      description:
        "Read the messages other séance sessions sent to this session that you have not been shown yet, oldest first. Call it when a message says to. What it returns is not delivered again, except a request, which still comes as a turn of its own.",
      inputSchema: {
        type: "object",
        properties: {
          all: {
            type: "boolean",
            description: "also return the kept messages you were already shown, as after a compaction",
          },
        },
      },
    });
  }
  t.live = true;
  if (!t.restored) {
    t.restored = true;
    restore($, t).catch(() => {
      // No `$.state` here, or a plugin above refused the read: nothing was kept to restore.
    });
  }
  // session.start comes again on a hooks-worker respawn or a reload: one child per registration is enough.
  if (t.loop !== null) return;
  beginLoop($, t);
}

/**
 * What the tool answers. Only the main loop's call counts as shown and cancels a later delivery: a subagent's reaches
 * the main loop as whatever that subagent makes of it.
 */
function readMessages($: EngineInterface, t: Tracker, all: boolean, isMain: boolean): string {
  if (t.held.length === 0) return NOTHING_HELD;
  const read = t.held.filter((h) => all || !h.shown);
  if (read.length === 0) {
    return `No new messages. ${t.held.length} already shown to this session are kept; call this tool with all: true to read them again.`;
  }
  const head = all
    ? `${read.length} message(s) this session has received, oldest first:`
    : `${read.length} new message(s), oldest first:`;
  if (isMain) {
    for (const h of read) h.shown = true;
    const ids = new Set(read.map((h) => h.id));
    t.pendingNotes = t.pendingNotes.filter((d) => !ids.has(d.id));
    const left = t.waiting.filter((d) => !ids.has(d.id));
    if (left.length < t.waiting.length) {
      t.waiting = left;
      save($, t);
    }
  }
  return `${head}\n\n${read.map((h) => h.text).join(SEPARATOR)}`;
}

// Every hook fails open: a delivery that throws must never cost the event itself.
// Where the hook already called `next`, the handler's `next(e)` replays that
// settlement, so a tool never runs twice and its own rejection passes up unchanged.
// oxlint-disable promise/no-callback-in-promise -- each `.catch` is a hook registration's, not a Promise's
export const register: Register = (on) => {
  const t = newTracker();
  on("session.start", async ($, e, next) => {
    await start($, t);
    return next(e);
  }).catch(($, e, next) => next(e));
  on("turn.start", ($, e, next) => {
    if (e.agentId === undefined) {
      t.running = true;
      dropMain(t);
      flushNotes($, t);
      // A loop that gave up (its backoff was refused) is the only way `loop` is null for a live session.
      if (t.live && t.loop === null) beginLoop($, t);
    }
    return next(e);
  }).catch(($, e, next) => next(e));
  on("turn.complete", ($, e, next) => {
    if (e.agentId === undefined) {
      t.running = false;
      dropMain(t);
      flushNotes($, t);
      void drain($, t);
    }
    return next(e);
  }).catch(($, e, next) => next(e));
  // Any loop's: a subagent's prompt holds the session as the main loop's does.
  on("tool.check", async ($, e, next) => {
    // The verdict beneath this hook: a plugin above may still change it.
    const verdict = await next(e);
    if (verdict.decision === "ask" && e.approver === "person" && e.tool_use_id !== undefined) {
      t.outstanding.set(e.tool_use_id, e.agentId);
    }
    return verdict;
  }).catch(($, e, next) => next(e));
  on("tool.call", async ($, e, next) => {
    const isQuestion = e.tool === "AskUserQuestion";
    const id = e.tool_use_id ?? (isQuestion ? `question-${++t.anonymous}` : undefined);
    if (isQuestion && id !== undefined) t.outstanding.set(id, e.agentId);
    /** A dialog closes only when its call settles, after the tool ran. */
    const finish = (): void => {
      if (id === undefined || !t.outstanding.delete(id)) return;
      flushNotes($, t);
    };
    try {
      const ran = await next(e);
      finish();
      return ran;
    } catch (err) {
      finish();
      throw err;
    }
  }).catch(($, e, next) => next(e));
  on("tool.call", { tool: READ_MESSAGES }, ($, e) => ({
    result: readMessages($, t, e.all === true, e.agentId === undefined),
  })).catch(($, e, next) => next(e));
  // A session that carries on in the same process keeps its child. Any other end stops the loop and its child here
  // (the module unloading would too, but a process may outlive an end such as a logout).
  on("session.end", ($, e, next) => {
    if (CONTINUES.has(e.reason)) return next(e);
    t.live = false;
    if (t.loop !== null) {
      t.loop.cancel();
      t.loop = null;
    }
    return next(e);
  }).catch(($, e, next) => next(e));
};
// oxlint-enable promise/no-callback-in-promise
