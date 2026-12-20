import { describe, expect, test } from "bun:test";
import { droppedNotice, INBOX_MAX_MESSAGES, type MessageKind } from "@seance/shared";
import type { InboxLine } from "../message-frame.ts";
import type { CodexAnswer, CodexConnection, CodexMethod } from "./client.ts";
import { createCodexDelivery } from "./delivery.ts";

/**
 * The delivery's choices against a server double (the server is an external boundary): which method carries a message,
 * into which turn, and what waits for the next one.
 */

const THREAD = "019a0000-0000-7000-8000-00000000aaaa";

interface Call {
  readonly method: CodexMethod;
  readonly params: Readonly<Record<string, unknown>>;
}

/**
 * A server whose turn the test sets; a steer is taken only into its running turn, a start only while idle, an inject
 * whenever `injects` (as the server takes one into an idle thread, spike 2026-12-01).
 */
function server(): {
  readonly connection: CodexConnection;
  readonly calls: Call[];
  turn: string | null;
  open: boolean;
  injects: boolean;
  /** Called before a request is answered: a turn that starts or ends under it. */
  before: ((call: Call) => void) | null;
} {
  const calls: Call[] = [];
  const state = {
    turn: null as string | null,
    open: true,
    injects: true,
    before: null as ((call: Call) => void) | null,
    calls,
    connection: {
      request: async (method: CodexMethod, params: Readonly<Record<string, unknown>>): Promise<CodexAnswer> => {
        const call = { method, params };
        calls.push(call);
        state.before?.(call);
        if (!state.open) return { kind: "closed" };
        if (method === "turn/steer") {
          return state.turn !== null && params["expectedTurnId"] === state.turn
            ? { kind: "result", value: { turnId: state.turn } }
            : { kind: "error", code: -32600 };
        }
        if (method === "thread/inject_items") {
          return state.injects ? { kind: "result", value: {} } : { kind: "error", code: -32603 };
        }
        if (method === "turn/start") {
          if (state.turn !== null) return { kind: "error", code: -32600 };
          state.turn = "turn-new";
          return { kind: "result", value: { turn: { id: state.turn, status: "inProgress" } } };
        }
        return { kind: "error", code: -32601 };
      },
      notify: () => undefined,
      closed: new Promise<void>(() => {}),
      close: () => undefined,
    } satisfies CodexConnection,
  };
  return state;
}

function delivery(s: ReturnType<typeof server>, known?: { turn: string | null }) {
  const refusals: string[] = [];
  const d = createCodexDelivery({
    thread: THREAD,
    connection: () => (s.open ? s.connection : null),
    turn: () => known?.turn ?? null,
    refused: (method) => void refusals.push(method),
  });
  return { d, refusals };
}

const line = (messageKind: MessageKind, push: string, extra: Partial<InboxLine> = {}): InboxLine => ({
  v: 1,
  id: `id-${push}`,
  messageKind,
  push,
  ...extra,
});

/** The texts each call carried, by method: a turn's input items, or an inject's user messages. */
const sent = (calls: readonly Call[]): (readonly [string, readonly string[]])[] =>
  calls.map((c) => {
    const input = c.params["input"];
    if (Array.isArray(input)) return [c.method, input.map((item: { text: string }) => item.text)] as const;
    const items = c.params["items"];
    const texts = Array.isArray(items)
      ? items.map((item: { role: string; content: { type: string; text: string }[] }) =>
          item.role === "user" && item.content[0]?.type === "input_text" ? item.content[0].text : "",
        )
      : [];
    return [c.method, texts] as const;
  });

const settle = (): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, 0);
  });

describe("a message into a Codex session", () => {
  test("into a running turn every kind is steered, naming that turn; nothing starts a turn", async () => {
    const s = server();
    s.turn = "turn-7";
    const { d } = delivery(s, { turn: "turn-7" });
    for (const kind of ["note", "question", "request"] as const) expect(d.take(line(kind, kind))).toBe(true);
    await settle();
    expect(sent(s.calls)).toEqual([
      ["turn/steer", ["note"]],
      ["turn/steer", ["question"]],
      ["turn/steer", ["request"]],
    ]);
    expect(s.calls.every((c) => c.params["expectedTurnId"] === "turn-7" && c.params["threadId"] === THREAD)).toBe(true);
  });

  test("an idle session is woken by a question, a request or a note marked wake, never by a plain note", async () => {
    const s = server();
    const { d } = delivery(s);
    d.take(line("note", "fyi"));
    await settle();
    // Into the thread's history, which the next turn reads: the server keeps it, so a daemon restart cannot lose it.
    expect(sent(s.calls)).toEqual([["thread/inject_items", ["fyi"]]]);
    expect(s.calls[0]?.params["threadId"]).toBe(THREAD);
    expect(d.held()).toBe(0);
    d.take(line("request", "do it"));
    await settle();
    expect(sent(s.calls).slice(1)).toEqual([["turn/start", ["do it"]]]);

    const t = server();
    const woken = delivery(t);
    woken.d.take(line("note", "answer", { wake: true }));
    await settle();
    expect(sent(t.calls)).toEqual([["turn/start", ["answer"]]]);
  });

  test("notes the server would not inject are held, in order, and steered into the next turn, whoever started it", async () => {
    const s = server();
    s.injects = false;
    const known = { turn: null as string | null };
    const { d } = delivery(s, known);
    d.take(line("note", "one"));
    d.take(line("note", "two"));
    await settle();
    expect(d.held()).toBe(2);
    // The second inject carried the first ahead of it: order holds across a refusal.
    expect(sent(s.calls)).toEqual([
      ["thread/inject_items", ["one"]],
      ["thread/inject_items", ["one", "two"]],
    ]);
    s.calls.length = 0;
    s.turn = "turn-owner";
    known.turn = "turn-owner";
    d.turnStarted("turn-owner");
    await settle();
    expect(sent(s.calls)).toEqual([["turn/steer", ["one", "two"]]]);
    expect(s.calls[0]?.params["expectedTurnId"]).toBe("turn-owner");
    expect(d.held()).toBe(0);
  });

  test("held notes a stale turn's steer missed wait for the turn now running, never injected under it", async () => {
    const s = server();
    s.injects = false;
    const known = { turn: null as string | null };
    const { d } = delivery(s, known);
    d.take(line("note", "one"));
    await settle();
    expect(d.held()).toBe(1);
    s.calls.length = 0;
    s.injects = true;
    // Turn A ended and B began before A's steer ran.
    s.turn = "turn-b";
    known.turn = "turn-b";
    d.turnStarted("turn-a");
    d.turnStarted("turn-b");
    await settle();
    expect(sent(s.calls)).toEqual([
      ["turn/steer", ["one"]],
      ["turn/steer", ["one"]],
    ]);
    expect(s.calls.map((c) => c.params["expectedTurnId"])).toEqual(["turn-a", "turn-b"]);
    expect(d.held()).toBe(0);
  });

  test("a held note rides ahead of the next waking message", async () => {
    const s = server();
    s.injects = false;
    const { d } = delivery(s);
    d.take(line("note", "fyi"));
    await settle();
    s.calls.length = 0;
    d.take(line("request", "do it"));
    await settle();
    expect(sent(s.calls)).toEqual([["turn/start", ["fyi", "do it"]]]);
    expect(d.held()).toBe(0);
  });

  test("a turn that ends under its steer: the note waits for the next turn, and the request after it starts one", async () => {
    const s = server();
    const known = { turn: "turn-1" as string | null };
    const { d } = delivery(s, known);
    // The server has already ended the turn the daemon still holds.
    d.take(line("note", "late note"));
    d.take(line("request", "late request"));
    s.before = (call) => {
      if (call.method === "turn/steer") known.turn = null;
    };
    await settle();
    await settle();
    expect(sent(s.calls)).toEqual([
      ["turn/steer", ["late note"]],
      ["thread/inject_items", ["late note"]],
      ["turn/start", ["late request"]],
    ]);
  });

  test("a turn that starts under its start: the message is steered into it instead", async () => {
    const s = server();
    const known = { turn: null as string | null };
    const { d, refusals } = delivery(s, known);
    s.before = (call) => {
      if (call.method === "turn/start") {
        s.turn = "turn-owner";
        known.turn = "turn-owner";
      }
    };
    d.take(line("question", "q"));
    await settle();
    await settle();
    expect(sent(s.calls)).toEqual([
      ["turn/start", ["q"]],
      ["turn/steer", ["q"]],
    ]);
    expect(refusals).toEqual([]);
  });

  test("a message after the daemon's own start joins that turn before the server names it", async () => {
    const s = server();
    const { d } = delivery(s);
    d.take(line("request", "first"));
    d.take(line("note", "second"));
    await settle();
    await settle();
    expect(sent(s.calls)).toEqual([
      ["turn/start", ["first"]],
      ["turn/steer", ["second"]],
    ]);
    expect(s.calls[1]?.params["expectedTurnId"]).toBe("turn-new");
  });

  test("the full body goes, never the stub: Codex has no read_messages", async () => {
    const s = server();
    const { d } = delivery(s);
    d.take(line("question", "stub: call read_messages", { body: "the whole question" }));
    await settle();
    expect(sent(s.calls)).toEqual([["turn/start", ["the whole question"]]]);
  });

  test("no connection takes nothing, so messaging holds the line for the reconnect", () => {
    const s = server();
    s.open = false;
    const { d } = delivery(s);
    expect(d.take(line("request", "r"))).toBe(false);
    expect(s.calls).toEqual([]);
  });

  test("a waking message whose turn is refused is reported by method, and its text goes into the history", async () => {
    const s = server();
    const { d, refusals } = delivery(s);
    s.before = (call) => {
      if (call.method === "turn/start") s.turn = "turn-other";
    };
    // The server refuses the start (a turn of another thread's is running) and the steer (not this thread's turn).
    d.take(line("request", "kept"));
    await settle();
    await settle();
    expect(refusals).toEqual(["turn/start"]);
    expect(sent(s.calls)).toEqual([
      ["turn/start", ["kept"]],
      ["thread/inject_items", ["kept"]],
    ]);
    expect(d.held()).toBe(0);
  });

  test("a message whose connection goes under it is held for the next request, never dropped", async () => {
    const s = server();
    const { d } = delivery(s);
    s.before = () => {
      s.open = false;
    };
    d.take(line("request", "kept"));
    await settle();
    await settle();
    expect(d.held()).toBe(1);
    s.open = true;
    s.before = null;
    s.calls.length = 0;
    d.take(line("question", "next"));
    await settle();
    expect(sent(s.calls)).toEqual([["turn/start", ["kept", "next"]]]);
  });

  test("a request held for want of a connection keeps its wake: a plain note after it starts a turn, not an inject", async () => {
    const s = server();
    const { d, refusals } = delivery(s);
    s.before = () => {
      s.open = false;
    };
    d.take(line("request", "kept"));
    await settle();
    expect(d.held()).toBe(1);
    // A connection that closed is no refusal: nothing is reported, and the wake is not lost.
    expect(refusals).toEqual([]);
    s.open = true;
    s.before = null;
    s.calls.length = 0;
    d.take(line("note", "fyi"));
    await settle();
    expect(sent(s.calls)).toEqual([["turn/start", ["kept", "fyi"]]]);
    expect(d.held()).toBe(0);
  });

  test("what is held goes when the connection is held again, without waiting for the next message", async () => {
    const s = server();
    const known = { turn: null as string | null };
    const { d } = delivery(s, known);
    // Taken while the connection was there, then lost under the request.
    s.before = () => {
      s.open = false;
    };
    d.take(line("request", "kept"));
    d.take(line("note", "fyi"));
    await settle();
    expect(d.held()).toBe(2);
    s.open = true;
    s.before = null;
    s.calls.length = 0;
    d.resumed();
    await settle();
    expect(sent(s.calls)).toEqual([["turn/start", ["kept", "fyi"]]]);
    expect(d.held()).toBe(0);

    // Rejoined under a running turn: steered into it instead.
    const t = server();
    const busy = { turn: null as string | null };
    const again = delivery(t, busy);
    t.before = () => {
      t.open = false;
    };
    again.d.take(line("request", "kept"));
    await settle();
    t.open = true;
    t.before = null;
    t.turn = "turn-owner";
    busy.turn = "turn-owner";
    t.calls.length = 0;
    again.d.resumed();
    await settle();
    expect(sent(t.calls)).toEqual([["turn/steer", ["kept"]]]);
    expect(again.d.held()).toBe(0);
  });

  test("a held request whose turn the server then refuses is injected, and holds no later note behind it", async () => {
    const s = server();
    const { d, refusals } = delivery(s);
    s.before = () => {
      s.open = false;
    };
    d.take(line("request", "kept"));
    await settle();
    expect(d.held()).toBe(1);
    s.open = true;
    // A turn this daemon never heard of is running, so the server refuses the start.
    s.before = (call) => {
      if (call.method === "turn/start") s.turn = "turn-other";
    };
    s.calls.length = 0;
    d.resumed();
    await settle();
    expect(refusals).toEqual(["turn/start"]);
    expect(sent(s.calls)).toEqual([
      ["turn/start", ["kept"]],
      ["thread/inject_items", ["kept"]],
    ]);
    expect(d.held()).toBe(0);
    s.before = null;
    s.calls.length = 0;
    d.take(line("note", "fyi"));
    await settle();
    expect(sent(s.calls)).toEqual([["thread/inject_items", ["fyi"]]]);
  });

  test("held notes past the inbox's cap drop the oldest, and the next delivery says how many", async () => {
    const s = server();
    s.injects = false;
    const { d } = delivery(s);
    for (let i = 0; i <= INBOX_MAX_MESSAGES; i += 1) d.take(line("note", `n${i}`));
    await settle();
    expect(d.held()).toBe(INBOX_MAX_MESSAGES);
    s.calls.length = 0;
    d.take(line("request", "go"));
    await settle();
    const [, texts] = sent(s.calls)[0] ?? ["", []];
    expect(texts[0]).toBe(`${droppedNotice(1)}\n\nn1`);
    expect(texts.at(-1)).toBe("go");
  });
});
