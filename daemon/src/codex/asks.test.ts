import { describe, expect, test } from "bun:test";
import { askCodex, ASKS_TIMEOUT_MS, readsAsAsking } from "./asks.ts";
import type { CodexAnswer, CodexConnection, CodexMethod } from "./client.ts";

const THREAD = "019a7f3e-5b2c-7d4e-8f6a-1b2c3d4e5f60";
const OTHER = "019a7f3e-5b2c-7d4e-8f6a-000000000000";

interface Call {
  readonly method: CodexMethod;
  readonly params: Readonly<Record<string, unknown>>;
}

/** A connection whose answers the test releases: each request waits until `answer` names its method. */
function fakeConnection(): {
  readonly connection: CodexConnection;
  readonly calls: Call[];
  readonly answer: (method: CodexMethod, value: CodexAnswer) => Promise<void>;
} {
  const calls: Call[] = [];
  const pending = new Map<CodexMethod, (answer: CodexAnswer) => void>();
  const connection: CodexConnection = {
    request: async (method, params) => {
      calls.push({ method, params });
      // Clean-up's acts are answered at once: nothing waits on them.
      if (method === "turn/interrupt" || method === "thread/unsubscribe") return { kind: "result", value: {} };
      return new Promise<CodexAnswer>((resolve) => {
        pending.set(method, resolve);
      });
    },
    notify: () => undefined,
    // Never closes: a test that wants a close cancels the call instead.
    closed: new Promise<void>(() => {}),
    close: () => undefined,
  };
  return {
    connection,
    calls,
    answer: async (method, value) => {
      for (let i = 0; i < 50 && !pending.has(method); i++) await Promise.resolve();
      const resolve = pending.get(method);
      if (resolve === undefined) throw new Error(`no ${method} pending`);
      pending.delete(method);
      resolve(value);
      // Let the call's continuation run.
      for (let i = 0; i < 10; i++) await Promise.resolve();
    },
  };
}

/** A deadline the test fires by hand. */
function manualDeadline(): {
  readonly after: (ms: number, fn: () => void) => () => void;
  readonly fire: () => void;
  readonly ms: () => number | null;
} {
  let pending: (() => void) | null = null;
  let asked: number | null = null;
  return {
    after: (ms, fn) => {
      asked = ms;
      pending = fn;
      return () => {
        pending = null;
      };
    },
    fire: () => pending?.(),
    ms: () => asked,
  };
}

const started = { kind: "result", value: { thread: { id: THREAD, ephemeral: true } } } as const;
const turned = { kind: "result", value: { turn: { id: "turn-c", status: "inProgress" } } } as const;
const message = (thread: string, text: string) => ({
  method: "item/completed",
  params: { threadId: thread, turnId: "turn-c", item: { type: "agentMessage", id: "m", text } },
});
const completed = (thread: string, status = "completed") => ({
  method: "turn/completed",
  params: { threadId: thread, turn: { id: "turn-c", status } },
});

describe("askCodex: the turn-end classifier on the session's own server", () => {
  test("an ASKS label is true: one ephemeral thread that cannot act, the tail fenced, then the thread let go", async () => {
    const { connection, calls, answer } = fakeConnection();
    const deadline = manualDeadline();
    const call = askCodex(connection, "Want me to open a PR?", { cwd: "/run/dir", after: deadline.after });
    expect(deadline.ms()).toBe(ASKS_TIMEOUT_MS);
    await answer("thread/start", started);
    await answer("turn/start", turned);
    // Another thread's notifications, the session's own included, are not this call's.
    call.hear(message(OTHER, '{"label":"DONE"}'));
    call.hear(completed(OTHER));
    call.hear(message(THREAD, '{"label":"ASKS"}'));
    call.hear(completed(THREAD));
    expect(await call.verdict).toBe(true);
    expect(calls.map((c) => c.method)).toEqual(["thread/start", "turn/start", "thread/unsubscribe"]);
    expect(calls[0]?.params).toMatchObject({
      ephemeral: true,
      sandbox: "read-only",
      approvalPolicy: "never",
      cwd: "/run/dir",
      config: {
        "mcp_servers.seance.enabled": false,
        "mcp_servers.seance.command": "false",
        "features.shell_tool": false,
      },
    });
    expect(calls[1]?.params).toMatchObject({
      threadId: THREAD,
      effort: "low",
      input: [{ type: "text", text: "<message>\nWant me to open a PR?\n</message>", text_elements: [] }],
    });
    expect(calls[2]?.params).toEqual({ threadId: THREAD });
    // Settled once: a late timer or notification changes nothing.
    deadline.fire();
    call.hear(completed(THREAD));
    expect(calls).toHaveLength(3);
  });

  test("DONE, garbage, or a turn that did not complete is false", async () => {
    for (const [reply, status] of [
      ['{"label":"DONE"}', "completed"],
      ["I think it asks", "completed"],
      ['{"label":"ASKS"}', "failed"],
    ] as const) {
      const { connection, answer } = fakeConnection();
      const call = askCodex(connection, "tail", { cwd: "/run/dir", after: manualDeadline().after });
      await answer("thread/start", started);
      await answer("turn/start", turned);
      call.hear(message(THREAD, reply));
      call.hear(completed(THREAD, status));
      expect(await call.verdict).toBe(false);
    }
  });

  test("a refused thread is false and asks nothing more", async () => {
    const { connection, calls, answer } = fakeConnection();
    const call = askCodex(connection, "tail", { cwd: "/run/dir", after: manualDeadline().after });
    await answer("thread/start", { kind: "error", code: -32_600 });
    expect(await call.verdict).toBe(false);
    expect(calls.map((c) => c.method)).toEqual(["thread/start"]);
  });

  test("past the deadline it is false, and the running turn is interrupted and its thread let go", async () => {
    const { connection, calls, answer } = fakeConnection();
    const deadline = manualDeadline();
    const call = askCodex(connection, "tail", { cwd: "/run/dir", after: deadline.after });
    await answer("thread/start", started);
    await answer("turn/start", turned);
    deadline.fire();
    expect(await call.verdict).toBe(false);
    expect(calls.slice(2)).toEqual([
      { method: "turn/interrupt", params: { threadId: THREAD, turnId: "turn-c" } },
      { method: "thread/unsubscribe", params: { threadId: THREAD } },
    ]);
    // A late ASKS is no verdict.
    call.hear(message(THREAD, '{"label":"ASKS"}'));
    call.hear(completed(THREAD));
    expect(calls).toHaveLength(4);
  });

  test("cancelled before its thread answers: false at once, and the thread is let go when it does, never a turn", async () => {
    const { connection, calls, answer } = fakeConnection();
    const call = askCodex(connection, "tail", { cwd: "/run/dir", after: manualDeadline().after });
    call.cancel();
    expect(await call.verdict).toBe(false);
    await answer("thread/start", started);
    expect(calls.map((c) => c.method)).toEqual(["thread/start", "thread/unsubscribe"]);
  });

  test("cancelled while its turn starts: the turn is interrupted once its id is known", async () => {
    const { connection, calls, answer } = fakeConnection();
    const call = askCodex(connection, "tail", { cwd: "/run/dir", after: manualDeadline().after });
    await answer("thread/start", started);
    call.cancel();
    expect(await call.verdict).toBe(false);
    await answer("turn/start", turned);
    expect(calls.map((c) => c.method)).toEqual(["thread/start", "turn/start", "thread/unsubscribe", "turn/interrupt"]);
  });
});

describe("readsAsAsking", () => {
  test("the schema's ASKS label, or the bare word from a model that ignored the schema", () => {
    expect(readsAsAsking('{"label":"ASKS"}')).toBe(true);
    expect(readsAsAsking('{ "label": "ASKS" }')).toBe(true);
    expect(readsAsAsking("ASKS")).toBe(true);
    expect(readsAsAsking('{"label":"DONE"}')).toBe(false);
    expect(readsAsAsking('{"label":"asks"}')).toBe(false);
    expect(readsAsAsking('{"other":"ASKS"}')).toBe(false);
    expect(readsAsAsking("DONE")).toBe(false);
    expect(readsAsAsking("")).toBe(false);
    expect(readsAsAsking("ASKSX")).toBe(false);
  });
});
