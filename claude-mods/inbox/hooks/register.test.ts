import { describe, expect, mock, test } from "claude-code/testing";
import type { Engine, MockClock } from "claude-code/testing";
import type { On, ToolCheckDecision } from "claude-code";
import { daemonMain, restartDelay } from "./register.ts";

// The mod itself never names a timer (a hot reload does not cancel one); these tests poll with real ones. The kit's
// type root (es2023, no DOM or node) declares none, and a declaration here stays out of register.ts's scope.
declare function setTimeout(handler: () => void, ms: number): unknown;

const KEEP = { messages: 32, bytes: 262_144 };
const ACK = `${JSON.stringify({ ok: true, keep: KEEP })}\n`;
const READ = "mcp__inbox__read_messages";

const line = (id: string, messageKind: string, push: string, body?: string, wake?: unknown): string =>
  `${JSON.stringify({ v: 1, id, messageKind, push, ...(body === undefined ? {} : { body }), ...(wake === undefined ? {} : { wake }) })}\n`;

interface Child {
  readonly argvs: readonly (readonly string[])[];
  /** Writes to the child's stdout, as one piece. */
  readonly say: (text: string) => void;
  /** The child exits. */
  readonly exit: (code: number | null) => void;
  /** The stream was left, as the engine does when it kills a child. */
  readonly killed: () => boolean;
}

/** Stands in for the `seance inbox` child: nothing is written until the test says, and it lives until it exits. */
function fakeChild(on: On): Child {
  const argvs: (readonly string[])[] = [];
  const queue: ({ readonly text: string } | { readonly exit: number | null })[] = [];
  let killed = false;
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
      }
    } finally {
      killed = true;
    }
  });
  return {
    argvs,
    killed: () => killed,
    say: (text) => {
      queue.push({ text });
      wake();
    },
    exit: (code) => {
      queue.push({ exit: code });
      wake();
    },
  };
}

interface Delivered {
  readonly submitted: string[];
  readonly appended: () => string[];
}

/** Records what reaches the session: prompts submitted, and rows appended (the kit's own record). */
function session(on: On, refusing: () => boolean = () => false): Delivered {
  const submitted: string[] = [];
  const rows = mock.session(on);
  on("prompt.submit", (_$, e) => {
    if (refusing()) return { drop: "a Stop stands" };
    submitted.push(e.text);
    return { text: e.text };
  });
  on("session.start", (_$, e) => ({ cwd: e.cwd }));
  on("session.end", (_$, e) => ({ sessionId: e.sessionId }));
  on("turn.start", (_$, e) => ({ turnId: e.turnId }));
  on("turn.complete", (_$, e) => ({ text: e.answer }));
  return {
    submitted,
    appended: () =>
      rows
        .appended()
        .flatMap((row) => row.message.content)
        .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : [])),
  };
}

/** A registered `tool.register` call, answered as the engine does. */
function tools(on: On): string[] {
  const registered: string[] = [];
  on("tool.register", (_$, e) => {
    registered.push(e.name);
    return { value: { tool: `mcp__inbox__${e.name}` } };
  });
  return registered;
}

/** Polls: the reader is unawaited by design, so a test waits for its effect rather than for a hook. */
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

/** Core's part of a tool call, as in session-events' tests: decided by `verdict`, held until `hold` resolves. */
function core(
  $: Engine,
  on: On,
  { verdict = "allow", hold }: { readonly verdict?: ToolCheckDecision; readonly hold?: Promise<void> } = {},
): void {
  on("tool.check", (_$, e) => ({ decision: e.approver === undefined ? "allow" : verdict }));
  on("tool.call", async (_$, e) => {
    await $.tool.check({
      tool: e.tool,
      input: {},
      ...(e.tool_use_id === undefined ? {} : { tool_use_id: e.tool_use_id }),
      approver: "person",
    });
    await hold;
    return { result: { stdout: "", stderr: "", interrupted: false } };
  });
}

function latch(): { readonly release: () => void; readonly held: Promise<void> } {
  let release = (): void => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { release, held };
}

const start = ($: Engine): Promise<unknown> =>
  $.session.start({ cwd: "/repo", surface: "terminal", isInteractive: true });

async function readMessages(
  $: Engine,
  args: { readonly all?: boolean; readonly agentId?: string } = {},
): Promise<string> {
  const read = await $.tool.call({ tool: READ, tool_use_id: "read-1", ...args });
  return typeof read.result === "string" ? read.result : JSON.stringify(read);
}

/** A session in a pane, its child up and acked; the clock is the test's, so a backoff waits for `clock.advance`. */
async function acked(
  $: Engine,
  on: On,
  ack = ACK,
  refusing?: () => boolean,
): Promise<Child & Delivered & { readonly clock: MockClock }> {
  mock.env(on, { TMUX_PANE: "%7" });
  const clock = mock.clock(on);
  const delivered = session(on, refusing);
  tools(on);
  const child = fakeChild(on);
  await start($);
  await until(() => child.argvs.length === 1, "the child to start");
  child.say(ack);
  return { ...child, ...delivered, clock };
}

describe("daemonMain", () => {
  test("maps a plugin root to the checkout's daemon, tolerating a trailing slash", () => {
    expect(daemonMain("/r/seance/claude-mods/inbox")).toBe("/r/seance/daemon/src/main.ts");
    expect(daemonMain("/r/seance/claude-mods/inbox/")).toBe("/r/seance/daemon/src/main.ts");
  });
});

describe("restartDelay", () => {
  test("restarts soon after an ack, backs off after a failure, and waits out an explicit refusal", () => {
    expect(restartDelay(0, true, 8_000)).toEqual({ delayMs: 1_000, failureMs: 1_000 });
    expect(restartDelay(2, false, 1_000)).toEqual({ delayMs: 1_000, failureMs: 2_000 });
    expect(restartDelay(null, false, 8_000)).toEqual({ delayMs: 8_000, failureMs: 15_000 });
    expect(restartDelay(2, false, 15_000)).toEqual({ delayMs: 15_000, failureMs: 15_000 });
    expect(restartDelay(3, false, 2_000)).toEqual({ delayMs: 300_000, failureMs: 2_000 });
    expect(restartDelay(4, false, 2_000)).toEqual({ delayMs: 300_000, failureMs: 2_000 });
    expect(restartDelay(5, false, 2_000)).toEqual({ delayMs: 60_000, failureMs: 2_000 });
  });
});

describe("starting", () => {
  test("outside a tmux pane there is no child and no tool", async ($, on) => {
    mock.env(on, {});
    session(on);
    const registered = tools(on);
    const child = fakeChild(on);
    await start($);
    // A non-event cannot be polled for: let anything a start would launch get going.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(child.argvs).toEqual([]);
    expect(registered).toEqual([]);
  });

  test("in a pane it runs this checkout's `inbox` command and registers read_messages, once however often it starts", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    session(on);
    const registered = tools(on);
    const child = fakeChild(on);
    await start($);
    await start($);
    await until(() => child.argvs.length > 0, "the child to start");
    expect(child.argvs).toHaveLength(1);
    const [argv] = child.argvs;
    expect(argv?.[0]).toBe("bun");
    expect(argv?.[1]?.endsWith("/daemon/src/main.ts")).toBe(true);
    expect(argv?.[2]).toBe("inbox");
    expect(argv).toHaveLength(3);
    expect(registered).toEqual(["read_messages"]);
  });

  test("a child that exited after an ack is started again after a second, and a session that ended is not", async ($, on) => {
    const child = await acked($, on);
    child.exit(0);
    await until(() => child.argvs.length === 1 && !child.killed(), "the child to finish");
    await child.clock.advance(999);
    expect(child.argvs).toHaveLength(1);
    await child.clock.advance(1);
    await until(() => child.argvs.length === 2, "the restart after an ack");
    child.say(ACK);
    await end($, "prompt_input_exit");
    child.exit(0);
    await child.clock.advance(60_000);
    // A non-event cannot be polled for: let anything a restart would launch get going.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(child.argvs).toHaveLength(2);
  });

  test("an explicit refusal (exit 3, unsupported; exit 4, an unbindable or untasked pane) is waited out for five minutes, however often the child is refused", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    const clock = mock.clock(on);
    session(on);
    tools(on);
    const child = fakeChild(on);
    await start($);
    await until(() => child.argvs.length === 1, "the child to start");
    for (const [code, starts] of [
      [3, 2],
      [4, 3],
    ] as const) {
      child.exit(code);
      // oxlint-disable-next-line no-await-in-loop -- ordered rounds
      await clock.advance(299_999);
      // oxlint-disable-next-line no-await-in-loop -- a non-event cannot be polled for
      await new Promise<void>((resolve) => {
        setTimeout(resolve, 30);
      });
      expect(child.argvs).toHaveLength(starts - 1);
      // oxlint-disable-next-line no-await-in-loop -- ordered rounds
      await clock.advance(1);
      // oxlint-disable-next-line no-await-in-loop -- ordered rounds
      await until(() => child.argvs.length === starts, `the restart after exit ${code}`);
    }
  });

  test("an unbindable pane (exit 5) is retried after a minute, inside the daemon's two-minute listener grace", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    const clock = mock.clock(on);
    session(on);
    tools(on);
    const child = fakeChild(on);
    await start($);
    await until(() => child.argvs.length === 1, "the child to start");
    child.exit(5);
    await clock.advance(59_999);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(child.argvs).toHaveLength(1);
    await clock.advance(1);
    await until(() => child.argvs.length === 2, "the restart after a minute");
  });

  test("any other failure backs off from one second, doubling", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    const clock = mock.clock(on);
    session(on);
    tools(on);
    const child = fakeChild(on);
    await start($);
    await until(() => child.argvs.length === 1, "the child to start");
    child.exit(2);
    await clock.advance(1_000);
    await until(() => child.argvs.length === 2, "the first retry, after a second");
    child.exit(2);
    await clock.advance(1_999);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(child.argvs).toHaveLength(2);
    await clock.advance(1);
    await until(() => child.argvs.length === 3, "the second retry, after two");
  });

  test("a backoff wait refused once is tried again, and refused twice it is given up until the next turn starts a fresh loop", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    // The clock under a plugin that refuses some waits: the rest resolve at once.
    let refused = 1;
    on("clock.sleep", () => {
      if (refused <= 0) return { value: undefined };
      refused -= 1;
      throw new Error("refused");
    });
    const logged: string[] = [];
    on("ui.log", (_$, e) => {
      logged.push(e.text);
      return { value: undefined };
    });
    session(on);
    tools(on);
    const child = fakeChild(on);
    await start($);
    await until(() => child.argvs.length === 1, "the child to start");
    child.exit(2);
    await until(() => child.argvs.length === 2, "the retry after one refused wait");

    refused = 2;
    child.exit(2);
    await until(() => refused === 0, "both tries at the wait to be refused");
    // A non-event cannot be polled for: the loop has given up, so nothing starts.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(child.argvs).toHaveLength(2);
    expect(logged).toHaveLength(1);
    await $.turn.start({ turnId: "t1", text: "work" });
    await until(() => child.argvs.length === 3, "a fresh loop at the next turn");
  });

  test("a loop that ended with its session is not begun again by a later turn", async ($, on) => {
    const child = await acked($, on);
    await end($, "logout");
    await until(() => child.killed(), "the child to be left");
    await $.turn.start({ turnId: "t1", text: "work" });
    // A non-event cannot be polled for.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 30);
    });
    expect(child.argvs).toHaveLength(1);
  });

  test("a session that ended for good stops its child, and a later session.start in the same process starts a fresh one", async ($, on) => {
    const child = await acked($, on);
    await end($, "logout");
    await until(() => child.killed(), "the child to be left");
    await start($);
    await until(() => child.argvs.length === 2, "a fresh child");
  });

  test("a session that continues in the same process (/clear, /resume) keeps its child, with or without a session.start after", async ($, on) => {
    const child = await acked($, on);
    await end($, "clear");
    await end($, "resume");
    await start($);
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(child.argvs).toHaveLength(1);
    expect(child.killed()).toBe(false);
  });
});

function end($: Engine, reason: "clear" | "resume" | "logout" | "prompt_input_exit"): Promise<unknown> {
  return $.session.end({ reason, sessionId: "s1", resume: { id: "s1" } });
}

describe("delivery", () => {
  test("a question and a request are submitted as the daemon rendered them, verbatim", async ($, on) => {
    const child = await acked($, on);
    child.say(line("m1", "question", "A question from another Séance session: what file?"));
    child.say(line("m2", "request", "A teammate session asks you to do the following: make hello.txt"));
    await until(() => child.submitted.length === 2, "both prompts");
    expect(child.submitted).toEqual([
      "A question from another Séance session: what file?",
      "A teammate session asks you to do the following: make hello.txt",
    ]);
    expect(child.appended()).toEqual([]);
  });

  test("a note is appended as a row, never submitted, so it does not wake the session", async ($, on) => {
    const child = await acked($, on);
    child.say(line("m1", "note", "A note: schema v2 landed"));
    await until(() => child.appended().length === 1, "the appended note");
    expect(child.appended()).toEqual(["A note: schema v2 landed"]);
    expect(child.submitted).toEqual([]);
  });

  test("a note the daemon marked wake is submitted, since it answers a question this session sent; any other value of the mark is not one", async ($, on) => {
    const child = await acked($, on);
    child.say(line("m1", "note", "A note: it is src/a.ts", undefined, true));
    await until(() => child.submitted.length === 1, "the woken note");
    expect(child.submitted).toEqual(["A note: it is src/a.ts"]);
    expect(child.appended()).toEqual([]);
    for (const [id, wake] of [
      ["m2", false],
      ["m3", "true"],
      ["m4", 1],
    ] as const) {
      child.say(line(id, "note", `A note: ${id}`, undefined, wake));
    }
    await until(() => child.appended().length === 3, "the plain notes");
    expect(child.submitted).toHaveLength(1);
  });

  test("a note mid-turn is appended at once too", async ($, on) => {
    const child = await acked($, on);
    await $.turn.start({ turnId: "t1", text: "work" });
    child.say(line("m1", "note", "A note: mid-turn"));
    await until(() => child.appended().length === 1, "the appended note");
    expect(child.submitted).toEqual([]);
  });

  test("a note while a permission dialog is open waits for the call to settle, in order", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    const delivered = session(on);
    tools(on);
    const child = fakeChild(on);
    const dialog = latch();
    core($, on, { verdict: "ask", hold: dialog.held });
    await start($);
    await until(() => child.argvs.length === 1, "the child to start");
    child.say(ACK);

    const call = $.tool.call({ tool: "Bash", command: "rm -r build", tool_use_id: "b1" });
    // The dialog is open once the ask has been decided; a note then must wait.
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    child.say(line("m1", "note", "first"));
    child.say(line("m2", "note", "second"));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(delivered.appended()).toEqual([]);

    dialog.release();
    await call;
    await until(() => delivered.appended().length === 2, "the held notes");
    expect(delivered.appended()).toEqual(["first", "second"]);
  });

  test("a line split across two pieces is reassembled, and garbage and unknown kinds are ignored", async ($, on) => {
    const child = await acked($, on);
    const whole = line("m1", "question", "A question: split");
    child.say("not json\n");
    child.say(`${JSON.stringify({ v: 1, id: "x", messageKind: "shout", push: "p" })}\n`);
    child.say(`${JSON.stringify({ v: 2, id: "x", messageKind: "note", push: "p" })}\n`);
    child.say(`${JSON.stringify({ v: 1, id: "x", messageKind: "note" })}\n`);
    child.say(whole.slice(0, 20));
    child.say(whole.slice(20));
    await until(() => child.submitted.length === 1, "the reassembled question");
    expect(child.submitted).toEqual(["A question: split"]);
    expect(child.appended()).toEqual([]);
    expect(await readMessages($, { all: true })).toContain("A question: split");
  });

  test("a refusal line is not a message, and a message after it is still delivered", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    const delivered = session(on);
    tools(on);
    const child = fakeChild(on);
    await start($);
    await until(() => child.argvs.length === 1, "the child to start");
    child.say(`${JSON.stringify({ ok: false, code: "unsupported" })}\n`);
    child.say(line("m1", "note", "after a refusal"));
    await until(() => delivered.appended().length === 1, "the note");
  });
});

const turn = ($: Engine, turnId: string): Promise<unknown> => $.turn.start({ turnId, text: "work" });
const turnEnd = ($: Engine, turnId: string, reason: "answer" | "aborted" = "answer"): Promise<unknown> =>
  $.turn.complete({ turnId, answer: "done", reason, isAborted: reason === "aborted", durationMs: 1 });

/** A plain note is appended at once, so its row says every line before it has been handled. */
async function handled(child: Child & Delivered): Promise<void> {
  const before = child.appended().length;
  child.say(line(`mark-${before}`, "note", "mark"));
  await until(() => child.appended().length > before, "the lines before the mark");
}

describe("while a turn runs", () => {
  test("questions and woken notes wait for its end and go as one prompt, in order, each as rendered", async ($, on) => {
    const child = await acked($, on);
    await turn($, "t1");
    child.say(line("m1", "question", "Q one"));
    child.say(line("m2", "note", "watch note", undefined, true));
    child.say(line("m3", "question", "Q two"));
    await handled(child);
    expect(child.submitted).toEqual([]);
    await turnEnd($, "t1");
    await until(() => child.submitted.length > 0, "the one prompt");
    expect(child.submitted).toEqual(["Q one\n\n---\n\nwatch note\n\n---\n\nQ two"]);
    await turn($, "t2");
    await turnEnd($, "t2");
    await handled(child);
    expect(child.submitted).toHaveLength(1);
  });

  test("a request goes to the engine at once and alone", async ($, on) => {
    const child = await acked($, on);
    await turn($, "t1");
    child.say(line("m1", "question", "Q one"));
    child.say(line("m2", "request", "do this"));
    await until(() => child.submitted.length === 1, "the request");
    expect(child.submitted).toEqual(["do this"]);
    await turnEnd($, "t1");
    await until(() => child.submitted.length === 2, "the question");
    expect(child.submitted).toEqual(["do this", "Q one"]);
  });

  test("a subagent's turn neither holds nor releases anything", async ($, on) => {
    const child = await acked($, on);
    await $.turn.start({ turnId: "s1", text: "work", agentId: "a1" });
    child.say(line("m1", "question", "while only a subagent runs"));
    await until(() => child.submitted.length === 1, "the question");
    await turn($, "t1");
    child.say(line("m2", "question", "held"));
    await handled(child);
    await $.turn.complete({
      turnId: "s1",
      answer: "",
      reason: "answer",
      isAborted: false,
      durationMs: 1,
      agentId: "a1",
    });
    await handled(child);
    expect(child.submitted).toHaveLength(1);
  });

  test("what read_messages returned is not delivered again; what came after it is", async ($, on) => {
    const child = await acked($, on);
    await turn($, "t1");
    child.say(line("m1", "question", "read early"));
    child.say(line("m2", "question", "a stub", "the stub's body"));
    await handled(child);
    expect(await readMessages($)).toBe("2 new message(s), oldest first:\n\nread early\n\n---\n\nthe stub's body");
    expect(await readMessages($)).toContain("No new messages. 3 already shown");
    child.say(line("m3", "question", "later"));
    await handled(child);
    await turnEnd($, "t1");
    await until(() => child.submitted.length > 0, "the later one");
    expect(child.submitted).toEqual(["later"]);
  });

  test("a subagent's read cancels nothing", async ($, on) => {
    const child = await acked($, on);
    await turn($, "t1");
    child.say(line("m1", "question", "for the main loop"));
    await handled(child);
    expect(await readMessages($, { agentId: "a1" })).toContain("for the main loop");
    await turnEnd($, "t1");
    await until(() => child.submitted.length > 0, "the question");
    expect(child.submitted).toEqual(["for the main loop"]);
  });

  test("more than 32 KiB of pushes is split over prompts, none dropped", async ($, on) => {
    const child = await acked($, on);
    await turn($, "t1");
    const push = (n: number): string => `${n}`.repeat(8_000);
    for (const n of [1, 2, 3, 4, 5]) child.say(line(`m${n}`, "question", push(n)));
    await handled(child);
    await turnEnd($, "t1");
    await until(() => child.submitted.length === 2, "both prompts");
    expect(child.submitted).toEqual([[1, 2, 3, 4].map(push).join("\n\n---\n\n"), push(5)]);
  });
});

describe("nothing held is lost", () => {
  test("a prompt the engine dropped stays readable and is tried again at the next turn's end", async ($, on) => {
    let refusing = true;
    const child = await acked($, on, ACK, () => refusing);
    await turn($, "t1");
    child.say(line("m1", "question", "Q one"));
    await handled(child);
    await turnEnd($, "t1", "aborted");
    await handled(child);
    expect(child.submitted).toEqual([]);
    refusing = false;
    await turn($, "t2");
    await turnEnd($, "t2");
    await until(() => child.submitted.length > 0, "the second try");
    expect(child.submitted).toEqual(["Q one"]);
  });

  test("a fresh copy of the module delivers what the last one left waiting, and clears it", async ($, on) => {
    let kept: unknown = [
      { id: "m1", push: "Q one" },
      { id: "m2", push: "a stub", body: "the stub's body" },
    ];
    on("state.get", () => ({ value: { value: kept, version: 1 } }));
    on("state.set", (_$, e) => {
      kept = e.value;
      return { value: { isSet: true, version: 2 } };
    });
    const child = await acked($, on);
    await until(() => child.submitted.length > 0, "what was left");
    expect(child.submitted).toEqual(["Q one\n\n---\n\na stub"]);
    await until(() => Array.isArray(kept) && kept.length === 0, "the copy to be cleared");
    expect(await readMessages($)).toBe("1 new message(s), oldest first:\n\nthe stub's body");
  });

  test("what waits is copied to $.state while it waits", async ($, on) => {
    const writes: unknown[] = [];
    on("state.set", (_$, e) => {
      writes.push(e.value);
      return { value: { isSet: true, version: writes.length } };
    });
    const child = await acked($, on);
    await turn($, "t1");
    child.say(line("m1", "question", "Q one"));
    await until(() => writes.length === 1, "the copy");
    expect(writes).toEqual([[{ id: "m1", push: "Q one" }]]);
    await readMessages($);
    await until(() => writes.length === 2, "the copy after a read");
    expect(writes[1]).toEqual([]);
  });

  test("the cap drops what was shown before what was not", async ($, on) => {
    const child = await acked($, on, `${JSON.stringify({ ok: true, keep: { messages: 2, bytes: 1_000_000 } })}\n`);
    await turn($, "t1");
    child.say(line("m1", "question", "a stub", "unread body"));
    child.say(line("m2", "note", "shown one"));
    await until(() => child.appended().length === 1, "the first row");
    child.say(line("m3", "note", "shown two"));
    await until(() => child.appended().length === 2, "the second row");
    expect(await readMessages($)).toContain("unread body");
  });
});

describe("read_messages", () => {
  test("answers that nothing has come when nothing has", async ($, on) => {
    await acked($, on);
    expect(await readMessages($)).toContain("No messages yet.");
  });

  test("a stub's body is what it returns, oldest first, after the notes that arrived whole", async ($, on) => {
    const child = await acked($, on);
    child.say(line("m1", "note", "A note: short"));
    child.say(line("m2", "note", "A note, 9001 bytes; call read_messages to read it.", "FULL BODY ".repeat(10)));
    await until(() => child.appended().length === 2, "both rows");
    // The short note was shown whole when it arrived; only the stub's body is new.
    expect(await readMessages($)).toBe(`1 new message(s), oldest first:\n\n${"FULL BODY ".repeat(10)}`);
    const text = await readMessages($, { all: true });
    expect(text.startsWith("2 message(s) this session has received, oldest first:")).toBe(true);
    expect(text).toContain("A note: short\n\n---\n\nFULL BODY FULL BODY");
    expect(text).not.toContain("call read_messages to read it");
  });

  test("keeps only what the daemon's ack says to, dropping the oldest", async ($, on) => {
    const child = await acked($, on, `${JSON.stringify({ ok: true, keep: { messages: 2, bytes: 1_000_000 } })}\n`);
    for (const n of ["one", "two", "three"]) child.say(line(n, "note", n));
    await until(() => child.appended().length === 3, "three rows");
    const text = await readMessages($, { all: true });
    expect(text.startsWith("2 message(s)")).toBe(true);
    expect(text).not.toContain("one");
    expect(text).toContain("two\n\n---\n\nthree");
  });

  test("reading while a note waits for a dialog means the note is not appended again afterwards", async ($, on) => {
    mock.env(on, { TMUX_PANE: "%7" });
    const delivered = session(on);
    tools(on);
    const child = fakeChild(on);
    const dialog = latch();
    core($, on, { verdict: "ask", hold: dialog.held });
    await start($);
    await until(() => child.argvs.length === 1, "the child to start");
    child.say(ACK);

    const call = $.tool.call({ tool: "Bash", command: "rm -r build", tool_use_id: "b1" });
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    child.say(line("m1", "note", "waiting"));
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(await readMessages($)).toContain("waiting");
    dialog.release();
    await call;
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 50);
    });
    expect(delivered.appended()).toEqual([]);
  });
});
