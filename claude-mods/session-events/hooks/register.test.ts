import { describe, expect, mock, test } from "claude-code/testing";
import type { Engine, MockClock } from "claude-code/testing";
import type { ModelCompleteInput, ModelCompleteResult, On, SessionEndReason, ToolCheckDecision } from "claude-code";
import { daemonMain, feedRestartDelay, prUrlFrom, readsAsAsking } from "./register.ts";

/**
 * `agent` and `digest` apart from the rest: every report carries the one and a tool call adds the other, and only the
 * tests about each read it. A digest-only frame (no state) is kept in `sent` with `report` empty.
 */
type Sent = {
  readonly argv: readonly string[];
  readonly report: unknown;
  readonly agent: unknown;
  readonly sessionDigest: unknown;
}[];

const SESSION = "0b3f5e0a-1c2d-4e5f-8a9b-0c1d2e3f4a5b";

function parseSent(stdin: string | undefined): {
  readonly report: unknown;
  readonly agent: unknown;
  readonly sessionDigest: unknown;
} {
  const parsed: unknown = JSON.parse(stdin ?? "null");
  if (typeof parsed !== "object" || parsed === null)
    return { report: parsed, agent: undefined, sessionDigest: undefined };
  const { agent, sessionDigest, ...report } = { agent: undefined, sessionDigest: undefined, ...parsed };
  return { report, agent, sessionDigest };
}

const NO_USAGE = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };

/**
 * Records every `session-event` run the mod makes, answering as the CLI does: silently.
 * `env` is the session's: in a tmux pane unless a test says otherwise. Read at each `$.env.get`,
 * not once, since the engine sets the bridge's id on its own process mid-session.
 * The turn-end classifier's model call is answered by `verdict` (a plain report unless a test asks), and
 * each call's input is kept in `asked`.
 */
function record(
  on: On,
  {
    fail = false,
    env = { TMUX_PANE: "%7" },
    gate,
    session = () => SESSION,
    verdict = () => Promise.resolve({ isAnswered: true, text: "DONE", usage: NO_USAGE }),
    asked = [],
  }: {
    readonly fail?: boolean;
    readonly env?: Readonly<Record<string, string>>;
    /** The conversation `$.session.id` answers, read at each report; null, the read fails. */
    readonly session?: (() => string) | null;
    /** Holds every run (as a wedged daemon would) until it resolves. */
    readonly gate?: Promise<void>;
    /** What the classifier's model call resolves to, asked at each call; a rejection is a call the engine refused. */
    readonly verdict?: () => Promise<ModelCompleteResult>;
    readonly asked?: ModelCompleteInput[];
  } = {},
): Sent {
  const sent: Sent = [];
  on("env.get", (_$, e) => ({ value: env[e.name] }));
  on("model.complete", async (_$, e) => {
    asked.push(e);
    return { value: await verdict() };
  });
  on("session.id", () => {
    if (session === null) throw new Error("no session id");
    return { value: session() };
  });
  // The engine's own step beneath each lifecycle event; the mod only observes, so its echo does.
  on("session.start", (_$, e) => ({ cwd: e.cwd }));
  on("session.end", (_$, e) => ({ sessionId: e.sessionId }));
  on("turn.start", (_$, e) => ({ turnId: e.turnId }));
  on("turn.complete", (_$, e) => ({ text: e.answer }));
  on("process.run", async (_$, e) => {
    sent.push({ argv: [...e.argv], ...parseSent(e.init?.stdin) });
    await gate;
    if (fail) throw new Error("spawn bun ENOENT");
    return { value: { exitCode: 0, stdout: "", stderr: "", isStdoutTruncated: false, isStderrTruncated: false } };
  });
  return sent;
}

/**
 * Core's part of a tool call: decides it (`tool.check`, under the call's own id, as the
 * engine raises it inside the call) with `verdict`, then runs it, printing `stdout`.
 * The kit raises a check of its own first, with nobody to ask, where an ask is a deny:
 * that one is allowed so the call reaches the check this raises.
 */
function tools(
  $: Engine,
  on: On,
  {
    verdict = "allow",
    approver = "person",
    stdout = "",
    hold,
    fail = () => false,
    denied = false,
  }: {
    readonly verdict?: ToolCheckDecision;
    readonly approver?: "person" | "host" | undefined;
    readonly stdout?: string;
    /** Keeps a call running (its dialog open) until the promise this returns for its id resolves. */
    readonly hold?: (id: string | undefined) => Promise<void> | undefined;
    /** Whether the call crashes, asked as it runs. */
    readonly fail?: () => boolean;
    /** The person answers the dialog with no: the call comes back denied. */
    readonly denied?: boolean;
  } = {},
): void {
  on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : verdict }));
  on("tool.call", async (_$, e) => {
    await $.tool.check({
      tool: e.tool,
      input: {},
      ...(e.tool_use_id === undefined ? {} : { tool_use_id: e.tool_use_id }),
      ...(e.agentId === undefined ? {} : { agentId: e.agentId }),
      ...(approver === undefined ? {} : { approver }),
    });
    await hold?.(e.tool_use_id);
    if (fail()) throw new Error("tool crashed");
    if (denied) return { deny: "The user denied this call" };
    return { result: { stdout, stderr: "", interrupted: false } };
  });
}

/** A promise settled by hand, to hold a call or a daemon while the test watches. */
function latch(): { readonly release: () => void; readonly held: Promise<void> } {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, held };
}

/** The sends are unawaited by design, so a test waits for them rather than for the hook. */
async function settled(sent: Sent, count: number): Promise<void> {
  for (let i = 0; i < 200 && sent.length < count; i++) {
    // oxlint-disable-next-line no-await-in-loop -- a poll, one wait at a time
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

const turn = { turnId: "turn-1" };
const answered = { ...turn, answer: "done", durationMs: 10, isAborted: false, reason: "answer" } as const;

function end($: Engine, reason: SessionEndReason): Promise<unknown> {
  return $.session.end({ reason, sessionId: "s1", resume: { id: "s1" } });
}

describe("prUrlFrom", () => {
  test("takes the URL gh pr create printed", () => {
    const out = "Creating pull request\nhttps://github.com/acme/app/pull/12\n";
    expect(prUrlFrom("gh pr create --fill", out)).toBe("https://github.com/acme/app/pull/12");
  });

  test("ignores other commands, and anything that is not an https PR URL", () => {
    expect(prUrlFrom("gh pr view 12", "https://github.com/a/b/pull/12")).toBeNull();
    expect(prUrlFrom("gh pr create", "http://github.com/acme/app/pull/12")).toBeNull();
    expect(prUrlFrom("gh pr create", "no url here")).toBeNull();
  });
});

describe("readsAsAsking", () => {
  test("takes the ASKS label however the model dressed it, and nothing else", () => {
    expect(readsAsAsking("ASKS")).toBe(true);
    expect(readsAsAsking("**ASKS**")).toBe(true);
    expect(readsAsAsking(" ASKS.")).toBe(true);
    expect(readsAsAsking("DONE")).toBe(false);
    expect(readsAsAsking("asks")).toBe(false);
    expect(readsAsAsking("ASKSX")).toBe(false);
    expect(readsAsAsking("")).toBe(false);
  });
});

describe("daemonMain", () => {
  test("tolerates a trailing slash on the plugin folder", () => {
    expect(daemonMain("/r/seance/claude-mods/session-events/")).toBe("/r/seance/daemon/src/main.ts");
  });
});

describe("reports", () => {
  test("`agent` rides every report, the conversation read at each one", async ($, on) => {
    let conversation = SESSION;
    const sent = record(on, { session: () => conversation });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete(answered);
    await settled(sent, 2);
    // `/clear` moves the conversation under the same process; the mod sends no report for it (the settings hook does).
    conversation = "1c4a6f1b-2d3e-4f60-9bac-1d2e3f4a5b6c";
    await end($, "clear");
    await $.turn.start({ ...turn, text: "again" });
    await end($, "prompt_input_exit");
    await settled(sent, 4);
    expect(sent.map((s) => s.agent)).toEqual([
      { kind: "claude", session: SESSION },
      { kind: "claude", session: SESSION },
      { kind: "claude", session: "1c4a6f1b-2d3e-4f60-9bac-1d2e3f4a5b6c" },
      { kind: "claude", session: "1c4a6f1b-2d3e-4f60-9bac-1d2e3f4a5b6c" },
    ]);
  });

  test("an unreadable conversation id is left out, never guessed", async ($, on) => {
    const sent = record(on, { session: null });
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 1);
    expect(sent.map((s) => s.agent)).toEqual([{ kind: "claude" }]);
  });

  test("a session's life sends its states through this checkout's daemon CLI, binding nothing by what it says", async ($, on) => {
    const sent = record(on);
    await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete(answered);
    // `ended` drops a report still pending behind one in flight: let the idle land first.
    await settled(sent, 2);
    await end($, "prompt_input_exit");
    await settled(sent, 3);
    // The checkout the mod is read from, never a name on PATH.
    const main = sent[0]?.argv[1] ?? "";
    expect(main.endsWith("/daemon/src/main.ts")).toBe(true);
    expect(sent.map((s) => s.argv)).toEqual(Array.from({ length: 3 }, () => ["bun", main, "session-event"]));
    // No idle at the start: that is the settings `SessionStart` hook's, which a respawn does not raise.
    expect(sent.map((s) => s.report)).toEqual([
      { state: "busy" },
      { state: "idle", turnEnded: true },
      { state: "ended" },
    ]);
  });

  test("a respawn's start mid-turn reports nothing: the turn reads busy until it ends", async ($, on) => {
    const sent = record(on);
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 1);
    // A hooks-worker respawn raises session.start while the turn runs on.
    await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
    await $.turn.complete(answered);
    await settled(sent, 2);
    // Ordered after the start: had it sent an idle, that would be second here.
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "idle", turnEnded: true }]);
  });

  test("a subagent's turns say nothing: the main loop's turn is still running", async ($, on) => {
    const sent = record(on);
    await $.turn.start({ ...turn, text: "look", agentId: "a1" });
    await $.turn.complete({ ...answered, agentId: "a1" });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 1);
    expect(sent).toEqual([]);
  });

  test("a call put to a person needs input until it settles", async ($, on) => {
    const sent = record(on);
    tools($, on, { verdict: "ask" });
    await $.tool.call({ tool: "Bash", command: "rm -r build" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
  });

  test("an ask a host answers, or a query, says nothing", async ($, on) => {
    const sent = record(on);
    tools($, on, { verdict: "ask", approver: "host" });
    await $.tool.call({ tool: "Bash", command: "rm -r build" });
    await $.tool.check({ tool: "Bash", input: { command: "rm -r build" } });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 1);
    expect(sent).toEqual([]);
  });

  test("an allowed call says nothing", async ($, on) => {
    const sent = record(on);
    tools($, on, { verdict: "allow" });
    await $.tool.call({ tool: "Bash", command: "ls" });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 1);
    expect(sent).toEqual([]);
  });

  test("a bridge id a tool call sees first goes out in an unchanged state, once per id", async ($, on) => {
    // Mutable: the engine sets the variable on its own process once the bridge connects.
    const env: Record<string, string> = { TMUX_PANE: "%7" };
    const sent = record(on, { env });
    tools($, on, { verdict: "allow" });
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 1);
    await $.tool.call({ tool: "Bash", command: "ls" });
    env["CLAUDE_CODE_BRIDGE_SESSION_ID"] = "session_01First";
    await $.tool.call({ tool: "Bash", command: "ls" });
    await settled(sent, 2);
    await $.tool.call({ tool: "Bash", command: "ls" });
    // Inherited from the env a tmux server was booted under, then replaced by the session's own.
    env["CLAUDE_CODE_BRIDGE_SESSION_ID"] = "session_01Own";
    await $.tool.call({ tool: "Bash", command: "ls" });
    await settled(sent, 3);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 4);
    // The CLI adds `remoteSession` itself, from the env it inherits; the mod decides that a report goes, and claims the
    // id as `agent.remote` read at the report.
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "busy" }, { state: "busy" }]);
    expect(sent.map((s) => s.agent)).toEqual([
      { kind: "claude", session: SESSION },
      { kind: "claude", session: SESSION, remote: "session_01First" },
      { kind: "claude", session: SESSION, remote: "session_01Own" },
    ]);
  });

  test("a bridge id first seen at idle waits for the next turn: a repeated turn end would close a session", async ($, on) => {
    const env: Record<string, string> = { TMUX_PANE: "%7" };
    const sent = record(on, { env });
    tools($, on, { verdict: "allow" });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete(answered);
    await settled(sent, 2);
    env["CLAUDE_CODE_BRIDGE_SESSION_ID"] = "session_01Own";
    // A background subagent's call, after the main loop's turn ended.
    await $.tool.call({ tool: "Bash", command: "ls", agentId: "a1" });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "idle", turnEnded: true }]);
  });

  test("an empty bridge id is no id", async ($, on) => {
    const sent = record(on, { env: { TMUX_PANE: "%7", CLAUDE_CODE_BRIDGE_SESSION_ID: "" } });
    tools($, on, { verdict: "allow" });
    await $.turn.start({ ...turn, text: "hi" });
    await $.tool.call({ tool: "Bash", command: "ls" });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }]);
  });

  test("a question to the person needs input, as a question, until it is answered", async ($, on) => {
    const sent = record(on);
    on("tool.call", () => ({ result: { answers: {} } }));
    await $.tool.call({ tool: "AskUserQuestion", questions: [] });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "needs-input", reason: "question" }, { state: "busy" }]);
  });

  test("a question beside a permission ask reports its reason while it is open, and only then", async ($, on) => {
    const sent = record(on);
    const question = latch();
    const prompt = latch();
    on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : "ask" }));
    on("tool.call", async (_$, e) => {
      await $.tool.check({
        tool: e.tool,
        input: {},
        ...(e.tool_use_id === undefined ? {} : { tool_use_id: e.tool_use_id }),
        approver: "person",
      });
      await (e.tool === "AskUserQuestion" ? question.held : prompt.held);
      return e.tool === "AskUserQuestion" ? { result: { answers: {} } } : { result: { stdout: "" } };
    });
    const b = $.tool.call({ tool: "Bash", command: "x", tool_use_id: "ask-1" });
    await settled(sent, 1);
    const q = $.tool.call({ tool: "AskUserQuestion", questions: [] });
    await settled(sent, 2);
    question.release();
    await q;
    await settled(sent, 3);
    prompt.release();
    await b;
    await settled(sent, 4);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "needs-input", reason: "question" },
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
  });

  test("a PR opened through gh is reported with its URL", async ($, on) => {
    const sent = record(on);
    tools($, on, { stdout: "https://github.com/acme/app/pull/12\n" });
    await $.tool.call({ tool: "Bash", command: "gh pr create --fill" });
    await $.tool.call({ tool: "Bash", command: "gh pr view 12" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy", prUrl: "https://github.com/acme/app/pull/12" }]);
  });

  test("a PR opened by a command that then failed is still reported", async ($, on) => {
    const sent = record(on);
    on("tool.call", async () => ({
      isError: true,
      result: undefined,
      text: "Exit code 1\nhttps://github.com/acme/app/pull/12\nGraphQL: Something went wrong",
    }));
    await $.tool.call({ tool: "Bash", command: "gh pr create --fill && gh pr merge --auto --squash" });
    await settled(sent, 1);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy", prUrl: "https://github.com/acme/app/pull/12" }]);
  });

  test("a tool's error reaches the session as the tool gave it, and the turn goes on", async ($, on) => {
    const sent = record(on);
    on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : "ask" }));
    on("tool.call", async (_$, e) => {
      await $.tool.check({ tool: e.tool, input: {}, tool_use_id: e.tool_use_id ?? "", approver: "person" });
      return { isError: true, result: "exit 1", text: "gh: not logged in" };
    });
    const ran = await $.tool.call({ tool: "Bash", command: "gh pr create" });
    expect(ran).toMatchObject({ isError: true, text: "gh: not logged in" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
  });

  test("a query a person would answer, with no tool_use_id, shows no dialog", async ($, on) => {
    const sent = record(on);
    on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : "ask" }));
    await $.tool.check({ tool: "Bash", input: { command: "rm -r build" }, approver: "person" });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 1);
    expect(sent).toEqual([]);
  });

  test("a dialog whose tool name is not a string reports permission with no tool", async ($, on) => {
    const sent = record(on);
    on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : "ask" }));
    // Parsed, so it is untyped: what a malformed engine event would carry.
    const tool = JSON.parse("7");
    await $.tool.check({ tool, input: {}, tool_use_id: "ask-1", approver: "person" });
    await settled(sent, 1);
    expect(sent.map((s) => s.report)).toEqual([{ state: "needs-input", reason: "permission" }]);
  });

  test("a denied call says nothing", async ($, on) => {
    const sent = record(on);
    tools($, on, { verdict: "deny" });
    await $.tool.call({ tool: "Bash", command: "rm -r build" });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 1);
    expect(sent).toEqual([]);
  });

  test("busy waits for the last of overlapping prompts", async ($, on) => {
    const sent = record(on);
    const first = latch();
    const second = latch();
    const holds = [first.held, second.held];
    let started = 0;
    tools($, on, { verdict: "ask", hold: () => holds[started++] });
    const a = $.tool.call({ tool: "Bash", command: "one" });
    const b = $.tool.call({ tool: "Bash", command: "two" });
    // With two open nothing says which prompt is on screen, so no tool is named; with one left, its own.
    await settled(sent, 2);
    first.release();
    await a;
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "needs-input", reason: "permission" },
      { state: "needs-input", reason: "permission", tool: "Bash" },
    ]);
    second.release();
    await b;
    await settled(sent, 4);
    expect(sent.map((s) => s.report).at(-1)).toEqual({ state: "busy" });
  });

  test("prompts for different tools name one only while it is the only one open", async ($, on) => {
    const sent = record(on);
    const bash = latch();
    const edit = latch();
    on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : "ask" }));
    on("tool.call", async (_$, e) => {
      await $.tool.check({
        tool: e.tool,
        input: {},
        ...(e.tool_use_id === undefined ? {} : { tool_use_id: e.tool_use_id }),
        approver: "person",
      });
      await (e.tool === "Bash" ? bash.held : edit.held);
      return { result: { stdout: "" } };
    });
    const b = $.tool.call({ tool: "Bash", command: "x", tool_use_id: "p-1" });
    await settled(sent, 1);
    const e = $.tool.call({
      tool: "Edit",
      file_path: "/repo/a.ts",
      old_string: "a",
      new_string: "b",
      tool_use_id: "p-2",
    });
    await settled(sent, 2);
    bash.release();
    await b;
    await settled(sent, 3);
    edit.release();
    await e;
    await settled(sent, 4);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "needs-input", reason: "permission" },
      { state: "needs-input", reason: "permission", tool: "Edit" },
      { state: "busy" },
    ]);
  });

  test("an open question keeps a settled prompt from reporting busy", async ($, on) => {
    const sent = record(on);
    const question = latch();
    const prompt = latch();
    on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : "ask" }));
    on("tool.call", async (_$, e) => {
      await $.tool.check({
        tool: e.tool,
        input: {},
        ...(e.tool_use_id === undefined ? {} : { tool_use_id: e.tool_use_id }),
        approver: "person",
      });
      await (e.tool === "AskUserQuestion" ? question.held : prompt.held);
      return e.tool === "AskUserQuestion" ? { result: { answers: {} } } : { result: { stdout: "" } };
    });
    const q = $.tool.call({ tool: "AskUserQuestion", questions: [] });
    const b = $.tool.call({ tool: "Bash", command: "x" });
    prompt.release();
    await b;
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "needs-input", reason: "question" }]);
    question.release();
    await q;
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "needs-input", reason: "question" }, { state: "busy" }]);
  });

  test("a question core also checked reports needs input once", async ($, on) => {
    const sent = record(on);
    tools($, on, { verdict: "ask" });
    await $.tool.call({ tool: "AskUserQuestion", questions: [] });
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([{ state: "needs-input", reason: "question" }, { state: "busy" }]);
  });

  test("the main loop's turn ending leaves a subagent's open prompt standing", async ($, on) => {
    const sent = record(on);
    const dialog = latch();
    tools($, on, { verdict: "ask", hold: () => dialog.held });
    const call = $.tool.call({ tool: "Bash", command: "x", agentId: "a1" });
    await settled(sent, 1);
    await $.turn.complete(answered);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "needs-input", reason: "permission", tool: "Bash" }]);
    dialog.release();
    await call;
    // The turn already ended, so the dialog closing returns to idle, not busy.
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "idle", turnEnded: true },
    ]);
  });

  test("a call that rejects after an ask is forgotten, and its error passes up", async ($, on) => {
    const sent = record(on);
    let crashing = true;
    tools($, on, { verdict: "ask", fail: () => crashing });
    // The kit skips a throwing bottom hook, so `next` rejects with its own "no implementation": that rejection is what is under test.
    await expect($.tool.call({ tool: "Bash", command: "x" })).rejects.toThrow();
    // The rejection resumes the session.
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
    // A leaked entry would swallow this call's busy.
    crashing = false;
    await $.tool.call({ tool: "Bash", command: "y" });
    await settled(sent, 4);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
  });

  test("a rejection that empties the set resumes, to idle once the turn ended", async ($, on) => {
    const sent = record(on);
    const dialog = latch();
    tools($, on, { verdict: "ask", hold: () => dialog.held, fail: () => true });
    const call = $.tool.call({ tool: "Bash", command: "x", agentId: "a1" });
    await settled(sent, 1);
    await $.turn.complete(answered);
    dialog.release();
    await expect(call).rejects.toThrow();
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "idle", turnEnded: true },
    ]);
  });

  test("a person denying the call resumes", async ($, on) => {
    const sent = record(on);
    tools($, on, { verdict: "ask", denied: true });
    await $.tool.call({ tool: "Bash", command: "rm -r build" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
  });

  test("a new prompt drops dialogs that never settled", async ($, on) => {
    const sent = record(on);
    const stuck = latch();
    let started = 0;
    tools($, on, { verdict: "ask", hold: () => (started++ === 0 ? stuck.held : undefined) });
    const call = $.tool.call({ tool: "Bash", command: "x" });
    await settled(sent, 1);
    await $.turn.start({ ...turn, text: "carry on" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
    // A leaked entry would still be outstanding here and swallow this call's busy.
    await $.tool.call({ tool: "Bash", command: "y" });
    await settled(sent, 4);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
    stuck.release();
    await call;
  });

  test("a continuation turn with no typed prompt leaves a subagent's dialog standing", async ($, on) => {
    const sent = record(on);
    const dialog = latch();
    tools($, on, { verdict: "ask", hold: () => dialog.held });
    const call = $.tool.call({ tool: "Bash", command: "x", agentId: "a1" });
    await settled(sent, 1);
    await $.turn.start({ ...turn, text: "" });
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "needs-input", reason: "permission", tool: "Bash" }]);
    dialog.release();
    await call;
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
  });

  test("the main loop's turn ending drops its own dialog that never settled", async ($, on) => {
    const sent = record(on);
    const stuck = latch();
    tools($, on, { verdict: "ask", hold: () => stuck.held });
    const call = $.tool.call({ tool: "Bash", command: "x" });
    await settled(sent, 1);
    await $.turn.complete(answered);
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "idle", turnEnded: true },
    ]);
    stuck.release();
    await call;
  });

  test("a subagent's activity after the main turn ended resumes to idle", async ($, on) => {
    const sent = record(on);
    tools($, on, { stdout: "https://github.com/acme/app/pull/12\n" });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete(answered);
    await $.tool.call({ tool: "Bash", command: "gh pr create", agentId: "a1" });
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "busy" },
      { state: "idle", turnEnded: true },
      { state: "idle", prUrl: "https://github.com/acme/app/pull/12", turnEnded: true },
    ]);
  });

  test("a PR found while a dialog is open goes out with needs-input, which the daemon needs", async ($, on) => {
    const sent = record(on);
    const dialog = latch();
    let started = 0;
    tools($, on, {
      verdict: "ask",
      stdout: "https://github.com/acme/app/pull/12\n",
      hold: () => (started++ === 0 ? dialog.held : undefined),
    });
    const first = $.tool.call({ tool: "Bash", command: "x", agentId: "a1" });
    await settled(sent, 1);
    await $.tool.call({ tool: "Bash", command: "gh pr create" });
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "needs-input", reason: "permission" },
      { state: "needs-input", reason: "permission", tool: "Bash", prUrl: "https://github.com/acme/app/pull/12" },
    ]);
    dialog.release();
    await first;
  });

  test("a result of an unknown shape still reports busy", async ($, on) => {
    const sent = record(on);
    on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : "ask" }));
    on("tool.call", async (_$, e) => {
      await $.tool.check({ tool: e.tool, input: {}, tool_use_id: e.tool_use_id ?? "", approver: "person" });
      // `.stdout` on this throws, so only the guard keeps the busy.
      return { result: null };
    });
    await $.tool.call({ tool: "Bash", command: "gh pr create" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "needs-input", reason: "permission", tool: "Bash" },
      { state: "busy" },
    ]);
  });

  test("a wedged daemon queues one report, the latest, with the PR URL kept", async ($, on) => {
    const daemon = latch();
    const sent = record(on, { gate: daemon.held });
    tools($, on, { stdout: "https://github.com/acme/app/pull/12\n" });
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 1);
    await $.tool.call({ tool: "Bash", command: "gh pr create" });
    await $.turn.complete(answered);
    await $.turn.start({ ...turn, text: "again" });
    await $.turn.complete(answered);
    daemon.release();
    await settled(sent, 2);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "busy" },
      { state: "idle", prUrl: "https://github.com/acme/app/pull/12", turnEnded: true },
    ]);
  });

  test("ended carries the PR URL, in flight or pending", async ($, on) => {
    const url = "https://github.com/acme/app/pull/12";
    const daemon = latch();
    const sent = record(on, { gate: daemon.held });
    tools($, on, { stdout: `${url}\n` });
    // The busy report holds the daemon, so the PR report stays pending behind it.
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 1);
    await $.tool.call({ tool: "Bash", command: "gh pr create" });
    await end($, "prompt_input_exit");
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "ended", prUrl: url }]);
    daemon.release();
  });

  test("ended carries a PR URL whose report is already in flight", async ($, on) => {
    const url = "https://github.com/acme/app/pull/12";
    const daemon = latch();
    const sent = record(on, { gate: daemon.held });
    tools($, on, { stdout: `${url}\n` });
    await $.tool.call({ tool: "Bash", command: "gh pr create" });
    await settled(sent, 1);
    await end($, "prompt_input_exit");
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([
      { state: "busy", prUrl: url },
      { state: "ended", prUrl: url },
    ]);
    daemon.release();
  });

  test("ended does not wait behind a wedged daemon, and replaces what was queued", async ($, on) => {
    const daemon = latch();
    const sent = record(on, { gate: daemon.held });
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 1);
    await $.turn.complete(answered);
    await end($, "prompt_input_exit");
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "ended" }]);
    daemon.release();
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "ended" }]);
  });

  test("a turn ending on a question to the person reports its idle with asks, and only that bit of the text", async ($, on) => {
    const asked: ModelCompleteInput[] = [];
    const sent = record(on, {
      asked,
      verdict: () => Promise.resolve({ isAnswered: true, text: "ASKS", usage: NO_USAGE }),
    });
    const answer = `${"x".repeat(3_000)}All tests pass. Want me to commit and open a PR?`;
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete({ ...answered, answer });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "idle", turnEnded: true, asks: true }]);
    // The answer's tail only, to the small model, and none of it to the daemon.
    expect(asked.map((e) => e.model)).toEqual(["haiku"]);
    expect(asked[0]?.prompt).toContain("Want me to commit and open a PR?");
    expect(asked[0]?.prompt.length).toBeLessThan(answer.length);
    expect(JSON.stringify(sent)).not.toContain("open a PR");
    // The next turn takes it back.
    await $.turn.start({ ...turn, text: "yes" });
    await settled(sent, 3);
    expect(sent[2]?.report).toEqual({ state: "busy" });
  });

  test("a turn's end is plain idle when its answer asks nothing, the call fails or is refused, or it did not answer", async ($, on) => {
    const asked: ModelCompleteInput[] = [];
    const verdicts: (() => Promise<ModelCompleteResult>)[] = [
      () => Promise.resolve({ isAnswered: true, text: "DONE", usage: NO_USAGE }),
      () =>
        Promise.resolve({ isAnswered: false, reason: "api-error", status: 529, error: "overloaded", usage: NO_USAGE }),
      () => Promise.reject(new Error("model not allowed")),
    ];
    const sent = record(on, {
      asked,
      verdict: () => (verdicts.shift() ?? (() => Promise.reject(new Error("no more"))))(),
    });
    for (const [i, answer] of ["Done: the fix is in.", "Done.", "Done!"].entries()) {
      // oxlint-disable-next-line no-await-in-loop -- one turn after another
      await $.turn.start({ ...turn, text: "go" });
      // oxlint-disable-next-line no-await-in-loop -- one turn after another
      await $.turn.complete({ ...answered, answer });
      // oxlint-disable-next-line no-await-in-loop -- one turn after another
      await settled(sent, 2 * (i + 1));
    }
    // An interrupt, an error and a silent answer never reach the model.
    await $.turn.start({ ...turn, text: "go" });
    await $.turn.complete({ ...answered, reason: "aborted", isAborted: true, answer: "Should I go on?" });
    await settled(sent, 8);
    await $.turn.start({ ...turn, text: "go" });
    await $.turn.complete({ ...answered, answer: "  " });
    await settled(sent, 10);
    expect(asked).toHaveLength(3);
    expect(sent.map((s) => s.report)).toEqual(
      Array.from({ length: 5 }, () => [{ state: "busy" }, { state: "idle", turnEnded: true }]).flat(),
    );
  });

  test("the idle waits for the verdict, and a turn begun meanwhile drops it", async ($, on) => {
    const model = latch();
    let first = true;
    const sent = record(on, {
      verdict: async () => {
        if (first) {
          first = false;
          await model.held;
        }
        return { isAnswered: true, text: "ASKS", usage: NO_USAGE };
      },
    });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete({ ...answered, answer: "Shall I go on?" });
    await settled(sent, 1);
    // Still busy while the verdict is out: no idle without it, so no second turn end for the daemon.
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }]);
    await $.turn.start({ ...turn, text: "never mind, go on" });
    model.release();
    await $.turn.complete({ ...answered, answer: "Which of the two do you want?" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "idle", turnEnded: true, asks: true }]);
  });

  test("a /clear while the verdict is out reports the turn's end plain, at once", async ($, on) => {
    const model = latch();
    const sent = record(on, {
      verdict: async () => {
        await model.held;
        return { isAnswered: true, text: "ASKS", usage: NO_USAGE };
      },
    });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete({ ...answered, answer: "Shall I go on?" });
    await end($, "clear");
    await settled(sent, 2);
    model.release();
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "idle", turnEnded: true }]);
  });

  test("outside a tmux pane the classifier is never asked: its verdict could go nowhere", async ($, on) => {
    const asked: ModelCompleteInput[] = [];
    const sent = record(on, { env: {}, asked });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete({ ...answered, answer: "Want me to open a PR?" });
    await settled(sent, 1);
    expect(asked).toEqual([]);
    expect(sent).toEqual([]);
  });

  test("a /clear or a /resume is not an end", async ($, on) => {
    const sent = record(on);
    await end($, "clear");
    await end($, "resume");
    await end($, "logout");
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "ended" }]);
  });

  test("a session in no tmux pane sends nothing: the daemon could only answer unbound", async ($, on) => {
    const sent = record(on, { env: {} });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete(answered);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 1);
    expect(sent).toEqual([]);
  });

  test("bun missing costs the session nothing, and later reports still go", async ($, on) => {
    const sent = record(on, { fail: true });
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete(answered);
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, { state: "idle", turnEnded: true }]);
  });
});

/**
 * Core's part of the plan tools and of any other call, as Claude Code 2.1.337 answers them: `TaskCreate` numbers its
 * tasks from 1, `TaskUpdate` succeeds for a known id, `TaskList` lists them, `TodoWrite` echoes `newTodos`. The cwd
 * is `/repo`. `fails` names a tool whose call comes back errored; `denies` one whose call is denied.
 */
function planTools(
  on: On,
  { fails = "", denies = "" }: { readonly fails?: string; readonly denies?: string } = {},
): void {
  const tasks = new Map<string, { id: string; subject: string; status: string; blockedBy: string[] }>();
  on("session.cwd", () => ({ value: "/repo" }));
  on("tool.call", (_$, e) => {
    if (e.tool === denies) return { deny: "The user denied this call" };
    if (e.tool === fails) return { result: undefined, text: "failed", isError: true };
    if (e.tool === "TaskCreate") {
      const id = String(tasks.size + 1);
      tasks.set(id, { id, subject: e.subject, status: "pending", blockedBy: [] });
      return { result: { task: { id, subject: e.subject } } };
    }
    if (e.tool === "TaskUpdate") {
      const task = tasks.get(e.taskId);
      if (task === undefined) return { result: { success: false, taskId: e.taskId, updatedFields: [] } };
      if (e.status === "deleted") tasks.delete(e.taskId);
      else tasks.set(e.taskId, { ...task, ...(e.status === undefined ? {} : { status: e.status }) });
      return { result: { success: true, taskId: e.taskId, updatedFields: ["status"] } };
    }
    if (e.tool === "TaskList") return { result: { tasks: [...tasks.values()] } };
    if (e.tool === "TodoWrite") return { result: { oldTodos: [], newTodos: e.todos } };
    return { result: { stdout: "", stderr: "", interrupted: false } };
  });
}

/** The digests the mod sent, in order: each frame's own, state report or not. */
const digests = (sent: Sent): unknown[] =>
  sent.filter((s) => s.sessionDigest !== undefined).map((s) => s.sessionDigest);

describe("the session digest", () => {
  test("a plan rides the next state report, whole, its steps moving as the session moves them", async ($, on) => {
    mock.clock(on, { now: 1_000_000 });
    const sent = record(on);
    planTools(on);
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 1);
    await $.tool.call({ tool: "TaskCreate", subject: "Write\nthe tests", description: "secret detail" });
    await settled(sent, 2);
    await $.tool.call({ tool: "TaskCreate", subject: "Ship", description: "x" });
    await $.tool.call({ tool: "TaskUpdate", taskId: "1", status: "completed" });
    await $.tool.call({ tool: "TaskUpdate", taskId: "2", status: "in_progress" });
    await $.turn.complete(answered);
    await settled(sent, 3);
    expect(sent.map((s) => s.report)).toEqual([{ state: "busy" }, {}, { state: "idle", turnEnded: true }]);
    // The first change went out at once; the rest waited out the interval and rode the turn's end.
    expect(digests(sent)).toEqual([
      { plan: { steps: [{ text: "Write the tests", status: "pending" }] } },
      {
        plan: {
          steps: [
            { text: "Write the tests", status: "done" },
            { text: "Ship", status: "active" },
          ],
        },
      },
    ]);
    // Nothing of a task's description leaves the session.
    expect(JSON.stringify(sent)).not.toContain("secret detail");
  });

  test("a digest-only frame goes out at most once per interval, with one trailing send for the newest", async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 });
    const sent = record(on);
    planTools(on);
    await $.tool.call({ tool: "TaskCreate", subject: "a", description: "" });
    await settled(sent, 1);
    await $.tool.call({ tool: "TaskCreate", subject: "b", description: "" });
    await $.tool.call({ tool: "TaskCreate", subject: "c", description: "" });
    await clock.advance(9_999);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 2);
    expect(sent).toHaveLength(1);
    await clock.advance(1);
    await settled(sent, 2);
    // Neither frame carries a state: a repeated idle would read as a second turn end.
    expect(sent.map((s) => s.report)).toEqual([{}, {}]);
    expect(digests(sent)).toEqual([
      { plan: { steps: [{ text: "a", status: "pending" }] } },
      {
        plan: {
          steps: [
            { text: "a", status: "pending" },
            { text: "b", status: "pending" },
            { text: "c", status: "pending" },
          ],
        },
      },
    ]);
    // Unchanged since: the next interval sends nothing.
    await clock.advance(20_000);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 3);
    expect(sent).toHaveLength(2);
  });

  test("the last tool is named by its summary, never its input, with how it ended", async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 });
    const sent = record(on);
    planTools(on, { fails: "Read", denies: "Write" });
    /** One call, then the interval: its running reading went out at once or trails, and its end trails. */
    const call = async (input: Parameters<typeof $.tool.call>[0], count: number): Promise<unknown> => {
      await $.tool.call(input);
      await clock.advance(10_000);
      await settled(sent, count);
      return digests(sent).at(-1);
    };
    expect(
      await call({ tool: "Bash", command: "curl -H 'Authorization: token hunter2' x", description: "Fetch it" }, 2),
    ).toEqual({ tool: { name: "Bash", class: "shell", summary: "Fetch it", status: "ok" } });
    expect(digests(sent)[0]).toEqual({
      tool: { name: "Bash", class: "shell", summary: "Fetch it", status: "running" },
    });
    expect(await call({ tool: "Bash", command: "TOKEN=hunter2 gh pr checks 12" }, 3)).toEqual({
      tool: { name: "Bash", class: "shell", summary: "gh pr checks", status: "ok" },
    });
    expect(await call({ tool: "Read", file_path: "/repo/src/a.ts" }, 4)).toEqual({
      tool: { name: "Read", class: "read", summary: "src/a.ts", status: "error" },
    });
    expect(await call({ tool: "Write", file_path: "/etc/x", content: "hunter2" }, 5)).toEqual({
      tool: { name: "Write", class: "edit", summary: "/etc/x", status: "denied" },
    });
    expect(JSON.stringify(sent)).not.toContain("hunter2");
  });

  test("a plan tool is never the last tool, and a subagent's TodoWrite is not the session's plan", async ($, on) => {
    mock.clock(on, { now: 1_000_000 });
    const sent = record(on);
    planTools(on);
    // A subagent's TaskCreate writes the session's one task list.
    await $.tool.call({ tool: "TaskCreate", subject: "from a subagent", description: "", agentId: "a1" });
    await settled(sent, 1);
    await $.tool.call({
      tool: "TodoWrite",
      todos: [{ content: "its own list", status: "in_progress", activeForm: "x" }],
      agentId: "a1",
    });
    await $.turn.start({ ...turn, text: "hi" });
    await settled(sent, 2);
    expect(sent.map((s) => s.report)).toEqual([{}, { state: "busy" }]);
    expect(digests(sent)).toEqual([{ plan: { steps: [{ text: "from a subagent", status: "pending" }] } }]);
  });

  test("TaskList and the main loop's TodoWrite replace the plan; a failed call leaves it", async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 });
    const sent = record(on);
    planTools(on, { fails: "TaskUpdate" });
    await $.tool.call({
      tool: "TodoWrite",
      todos: [
        { content: "one", status: "completed", activeForm: "x" },
        { content: "two", status: "in_progress", activeForm: "x" },
      ],
    });
    await settled(sent, 1);
    await $.tool.call({ tool: "TaskUpdate", taskId: "todo-0", status: "pending" });
    await clock.advance(10_000);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 2);
    expect(sent).toHaveLength(1);
    expect(digests(sent)).toEqual([
      {
        plan: {
          steps: [
            { text: "one", status: "done" },
            { text: "two", status: "active" },
          ],
        },
      },
    ]);
    // TaskList is the session's whole task list: what TodoWrite left there is gone.
    await $.tool.call({ tool: "TaskCreate", subject: "three", description: "" });
    await $.tool.call({ tool: "TaskList" });
    await clock.advance(10_000);
    await settled(sent, 3);
    expect(digests(sent).at(-1)).toEqual({ plan: { steps: [{ text: "three", status: "pending" }] } });
  });

  test("past the cap, done steps go first, counted in more, as the daemon cuts them", async ($, on) => {
    mock.clock(on, { now: 1_000_000 });
    const sent = record(on);
    planTools(on);
    const todos = Array.from({ length: 30 }, (_, i) => ({
      content: `step ${i}`,
      status: i < 10 ? ("completed" as const) : ("pending" as const),
      activeForm: "x",
    }));
    await $.tool.call({ tool: "TodoWrite", todos });
    await settled(sent, 1);
    const sessionDigest = JSON.stringify(digests(sent)[0]);
    expect(digests(sent)[0]).toMatchObject({ plan: { more: 6 } });
    expect(sessionDigest).not.toContain('"step 5"');
    expect(sessionDigest).toContain('"step 6"');
    expect(sessionDigest).toContain('"step 29"');
  });

  test("ended carries no digest and nothing follows it; a /clear empties the plan and the last tool", async ($, on) => {
    const clock = mock.clock(on, { now: 1_000_000 });
    const sent = record(on);
    planTools(on);
    await $.tool.call({ tool: "TaskCreate", subject: "a", description: "" });
    await settled(sent, 1);
    await $.tool.call({ tool: "Bash", command: "ls", description: "List the files" });
    await end($, "clear");
    await clock.advance(10_000);
    await settled(sent, 2);
    expect(digests(sent).at(-1)).toEqual({ plan: { steps: [] } });
    // Inside the interval: this one would trail, and `ended` cancels it.
    await $.tool.call({ tool: "TaskCreate", subject: "b", description: "" });
    await end($, "prompt_input_exit");
    await settled(sent, 3);
    await clock.advance(10_000);
    // A non-event cannot be polled for: wait as long as a send takes to land above.
    await settled(sent, 4);
    expect(sent.map((s) => s.report)).toEqual([{}, {}, { state: "ended" }]);
    expect(sent.at(-1)?.sessionDigest).toBeUndefined();
  });
});

interface FeedChild {
  readonly argvs: readonly (readonly string[])[];
  /** Writes to the child's stdout, as one piece. */
  readonly say: (text: string) => void;
  readonly exit: (code: number | null) => void;
  /** The stream was left, as the engine does when it kills a child. */
  readonly killed: () => boolean;
  /** Resolves once the mod has read every line said so far: it asked for the next piece. */
  readonly heard: () => Promise<void>;
}

/** Stands in for the `seance session-feed` child: nothing is written until the test says, and it lives until it exits. */
function feedChild(on: On): FeedChild {
  const argvs: (readonly string[])[] = [];
  const queue: ({ readonly text: string } | { readonly exit: number | null })[] = [];
  let killed = false;
  let said = 0;
  let read = 0;
  let wake = (): void => {};
  const parked = (): Promise<void> =>
    new Promise<void>((resolve) => {
      wake = resolve;
    });
  on("process.spawn", async function* (_$, e) {
    argvs.push([...e.argv]);
    try {
      for (;;) {
        while (queue.length === 0) {
          // oxlint-disable-next-line no-await-in-loop -- parked until the test speaks
          await parked();
        }
        const item = queue.shift();
        if (item === undefined) continue;
        if ("exit" in item) return { value: { code: item.exit, signal: null } };
        yield { stream: "stdout" as const, text: item.text };
        // Resumed: the mod handled the piece (synchronously) before asking for the next.
        read += 1;
      }
    } finally {
      killed = true;
    }
  });
  return {
    argvs,
    killed: () => killed,
    heard: () => until(() => read >= said, "the mod to read the child's lines"),
    say: (text) => {
      said += 1;
      queue.push({ text });
      wake();
    },
    exit: (code) => {
      queue.push({ exit: code });
      wake();
    },
  };
}

async function until(done: () => boolean, what: string, ms = 3_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    // oxlint-disable-next-line no-await-in-loop -- a poll, one wait at a time
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
}

/** A non-event cannot be polled for: let anything that would follow get going. */
async function quiet(): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 50);
  });
}

const BOUND = `${JSON.stringify({ ok: true, viewers: 0 })}\n`;
const viewers = (n: number): string => `${JSON.stringify({ viewers: n })}\n`;

/** The level-2 batches the mod sent, in order. */
const batches = (sent: Sent): unknown[] =>
  sent.flatMap((s) => {
    const events: unknown =
      typeof s.report === "object" && s.report !== null ? Reflect.get(s.report, "events") : undefined;
    return events === undefined ? [] : [events];
  });

/** A session in a pane whose feed child is up, bound, and watched by `n` views. */
async function watched(
  $: Engine,
  on: On,
  n: number,
): Promise<{ readonly sent: Sent; readonly child: FeedChild; readonly clock: MockClock }> {
  const clock = mock.clock(on, { now: 1_000_000 });
  const sent = record(on);
  planTools(on);
  const child = feedChild(on);
  await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
  await until(() => child.argvs.length === 1, "the feed child to start");
  child.say(BOUND);
  if (n > 0) child.say(viewers(n));
  await child.heard();
  return { sent, child, clock };
}

describe("feedRestartDelay", () => {
  test("restarts soon after a bind, waits out unsupported and unbound, and backs off after a failure", () => {
    expect(feedRestartDelay(0, true, 8_000)).toEqual({ delayMs: 1_000, failureMs: 1_000 });
    expect(feedRestartDelay(2, false, 1_000)).toEqual({ delayMs: 1_000, failureMs: 2_000 });
    expect(feedRestartDelay(null, false, 8_000)).toEqual({ delayMs: 8_000, failureMs: 15_000 });
    expect(feedRestartDelay(3, false, 2_000)).toEqual({ delayMs: 300_000, failureMs: 2_000 });
    expect(feedRestartDelay(5, false, 2_000)).toEqual({ delayMs: 60_000, failureMs: 2_000 });
  });
});

describe("the live view", () => {
  test("in a pane, a start runs this checkout's `session-feed` command, once however often it starts", async ($, on) => {
    const { child } = await watched($, on, 0);
    await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
    await $.turn.start({ ...turn, text: "hi" });
    await quiet();
    expect(child.argvs).toHaveLength(1);
    const [argv] = child.argvs;
    expect(argv?.[0]).toBe("bun");
    expect(argv?.[1]?.endsWith("/daemon/src/main.ts")).toBe(true);
    expect(argv?.slice(2)).toEqual(["session-feed"]);
  });

  test("outside a tmux pane there is no feed child", async ($, on) => {
    record(on, { env: {} });
    const child = feedChild(on);
    await $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });
    await $.turn.start({ ...turn, text: "hi" });
    await quiet();
    expect(child.argvs).toEqual([]);
  });

  test("unwatched, a turn sends no level-2 events", async ($, on) => {
    const { sent, clock } = await watched($, on, 0);
    await $.turn.start({ ...turn, text: "hi" });
    await $.turn.complete(answered);
    await settled(sent, 2);
    await clock.advance(1_000);
    await quiet();
    expect(batches(sent)).toEqual([]);
  });

  test("watched, a turn goes out in batches: its start, the prompt, each tool, the plan, the answer and its end", async ($, on) => {
    const { sent, clock } = await watched($, on, 1);
    await $.turn.start({ ...turn, text: "fix the bug" });
    await $.tool.call({ tool: "Read", file_path: "/repo/src/a.ts", tool_use_id: "toolu_1" });
    await $.tool.call({ tool: "TaskCreate", subject: "Ship", description: "secret detail", tool_use_id: "toolu_2" });
    await $.turn.complete({ ...answered, answer: "Fixed it." });
    await quiet();
    // Nothing goes before the batch interval.
    expect(batches(sent)).toEqual([]);
    await clock.advance(500);
    await until(() => batches(sent).length === 1, "the batch");
    expect(batches(sent)[0]).toEqual([
      { kind: "turn-start", turn: "turn-1", seq: 0, at: 0 },
      { kind: "message", role: "user", text: "fix the bug", turn: "turn-1", part: "final", seq: 0, at: 0 },
      {
        kind: "tool",
        id: "toolu_1",
        name: "Read",
        class: "read",
        summary: "src/a.ts",
        status: "running",
        seq: 0,
        at: 0,
      },
      { kind: "tool", id: "toolu_1", name: "Read", class: "read", summary: "src/a.ts", status: "ok", seq: 0, at: 0 },
      { kind: "plan", steps: [{ text: "Ship", status: "pending" }], seq: 0, at: 0 },
      { kind: "message", role: "assistant", text: "Fixed it.", turn: "turn-1", part: "final", seq: 0, at: 0 },
      { kind: "turn-end", turn: "turn-1", status: "completed", seq: 0, at: 0 },
    ]);
    // A batch rides a frame of its own: never a state, a digest or a task's description.
    const frame = sent.find((s) => batches([s]).length === 1);
    expect(Object.keys(frame?.report ?? {})).toEqual(["events"]);
    expect(frame?.sessionDigest).toBeUndefined();
    expect(JSON.stringify(sent)).not.toContain("secret detail");
  });

  test("an interrupted turn ends interrupted, a refused or failed one failed, and neither sends an answer", async ($, on) => {
    const { sent, clock } = await watched($, on, 1);
    await $.turn.start({ ...turn, text: "" });
    await $.turn.complete({ turnId: "turn-1", answer: "half", durationMs: 1, isAborted: true, reason: "aborted" });
    await $.turn.start({ turnId: "turn-2", text: "" });
    await $.turn.complete({ turnId: "turn-2", answer: "", durationMs: 1, isAborted: false, reason: "error" });
    await clock.advance(500);
    await until(() => batches(sent).length === 1, "the batch");
    expect(batches(sent)[0]).toEqual([
      { kind: "turn-start", turn: "turn-1", seq: 0, at: 0 },
      { kind: "turn-end", turn: "turn-1", status: "interrupted", seq: 0, at: 0 },
      { kind: "turn-start", turn: "turn-2", seq: 0, at: 0 },
      { kind: "turn-end", turn: "turn-2", status: "failed", seq: 0, at: 0 },
    ]);
  });

  test("a subagent's turns are not the view's", async ($, on) => {
    const { sent, clock } = await watched($, on, 1);
    await $.turn.start({ ...turn, text: "sub", agentId: "a1" });
    await $.turn.complete({ ...answered, answer: "sub answer", agentId: "a1" });
    await clock.advance(500);
    await quiet();
    expect(batches(sent)).toEqual([]);
  });

  test("the last view closing drops what was held, and the next batch starts afresh", async ($, on) => {
    const { sent, child, clock } = await watched($, on, 1);
    await $.turn.start({ ...turn, text: "first" });
    child.say(viewers(0));
    await child.heard();
    await clock.advance(500);
    await quiet();
    expect(batches(sent)).toEqual([]);
    child.say(viewers(2));
    await child.heard();
    await $.turn.complete(answered);
    await clock.advance(500);
    await until(() => batches(sent).length === 1, "the batch");
    expect(batches(sent)[0]).toEqual([
      { kind: "message", role: "assistant", text: "done", turn: "turn-1", part: "final", seq: 0, at: 0 },
      { kind: "turn-end", turn: "turn-1", status: "completed", seq: 0, at: 0 },
    ]);
  });

  test("a child that exits counts as no views, and is started again after a second", async ($, on) => {
    const { sent, child, clock } = await watched($, on, 1);
    child.exit(0);
    await until(() => child.killed(), "the child to finish");
    await $.turn.start({ ...turn, text: "hi" });
    await clock.advance(500);
    await quiet();
    expect(batches(sent)).toEqual([]);
    // The backoff's own length is feedRestartDelay's; here only that one comes. Its sleep starts some time after
    // the exit, so the clock is driven until it has.
    const deadline = Date.now() + 3_000;
    while (child.argvs.length < 2 && Date.now() < deadline) {
      // oxlint-disable-next-line no-await-in-loop -- one step at a time
      await clock.advance(1_000);
      // oxlint-disable-next-line no-await-in-loop -- a poll, one wait at a time
      await quiet();
    }
    expect(child.argvs).toHaveLength(2);
  });

  test("an end for good leaves the child, and nothing follows it", async ($, on) => {
    const { sent, child, clock } = await watched($, on, 1);
    await $.turn.start({ ...turn, text: "hi" });
    await end($, "prompt_input_exit");
    // The fake child is parked on the test: a line wakes it to see the stream was left.
    child.say(viewers(1));
    await until(() => child.killed(), "the child to be left");
    await clock.advance(60_000);
    await quiet();
    expect(batches(sent)).toEqual([]);
    expect(child.argvs).toHaveLength(1);
  });
});
