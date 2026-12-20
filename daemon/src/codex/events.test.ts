import { describe, expect, test } from "bun:test";
import { runDirOf } from "./sessions.ts";
import { ASKS_TAIL, codexSignals, codexViewEvents, mayCarryDigest, nextTool, stateOfStatus } from "./events.ts";

const THREAD = "019a7f3e-5b2c-7d4e-8f6a-1b2c3d4e5f60";
const on = (method: string, params: unknown) => codexSignals({ method, params }, THREAD);

describe("codexSignals: the notifications table (docs/codex.md, State)", () => {
  test("a thread's status reads as the session's state", () => {
    expect(on("thread/status/changed", { threadId: THREAD, status: { type: "active", activeFlags: [] } })).toEqual([
      { kind: "state", state: "busy" },
    ]);
    expect(
      on("thread/status/changed", { threadId: THREAD, status: { type: "active", activeFlags: ["waitingOnApproval"] } }),
    ).toEqual([{ kind: "state", state: "needs-input", reason: "permission" }]);
    expect(
      on("thread/status/changed", {
        threadId: THREAD,
        status: { type: "active", activeFlags: ["waitingOnUserInput"] },
      }),
    ).toEqual([{ kind: "state", state: "needs-input", reason: "question" }]);
    // The status's idle is no turn's end: an idle after a `systemError` is one too.
    expect(on("thread/status/changed", { threadId: THREAD, status: { type: "idle" } })).toEqual([
      { kind: "state", state: "idle" },
    ]);
    expect(on("thread/closed", { threadId: THREAD })).toEqual([{ kind: "state", state: "ended" }]);
  });

  test("a turn's start names it for an interrupt, and its completion, however it ended, is the turn's end", () => {
    expect(on("turn/started", { threadId: THREAD, turn: { id: "turn-1", status: "inProgress" } })).toEqual([
      { kind: "turn", turn: "turn-1" },
    ]);
    // Only a completed turn's end may ask (`asks.ts`): an interrupted or failed one, or one naming no status, is plain.
    expect(on("turn/completed", { threadId: THREAD, turn: { id: "turn-1", status: "completed" } })).toEqual([
      { kind: "turn", turn: null },
      { kind: "state", state: "idle", turnEnded: true, completed: true },
    ]);
    for (const turn of [{ id: "turn-1", status: "interrupted" }, { id: "turn-1", status: "failed" }, null]) {
      expect(on("turn/completed", { threadId: THREAD, turn })).toEqual([
        { kind: "turn", turn: null },
        { kind: "state", state: "idle", turnEnded: true },
      ]);
    }
    // An id no interrupt could carry is no turn the daemon holds.
    expect(on("turn/started", { threadId: THREAD, turn: { id: "a b" } })).toEqual([{ kind: "turn", turn: null }]);
    expect(on("turn/started", { threadId: THREAD, turn: { id: "x".repeat(129) } })).toEqual([
      { kind: "turn", turn: null },
    ]);
  });

  test("an agent message's completion is its tail, for the turn-end classifier; no other message, and no delta", () => {
    const message = (text: unknown, type = "agentMessage") => ({
      threadId: THREAD,
      turnId: "t",
      item: { type, id: "m", text },
    });
    expect(on("item/completed", message("Want me to open a PR?"))).toEqual([
      { kind: "answer", tail: "Want me to open a PR?" },
    ]);
    const long = `${"a".repeat(ASKS_TAIL)}Shall I go on?`;
    expect(on("item/completed", message(long))).toEqual([{ kind: "answer", tail: long.slice(-ASKS_TAIL) }]);
    expect(on("item/started", message("Want me to open a PR?"))).toEqual([]);
    expect(on("item/completed", message("Want me to?", "userMessage"))).toEqual([]);
    expect(on("item/completed", message("  "))).toEqual([]);
    expect(on("item/completed", message(42))).toEqual([]);
    expect(on("item/completed", { ...message("Mine?"), threadId: "019a7f3e-5b2c-7d4e-8f6a-000000000000" })).toEqual([]);
  });

  test("bound by construction: another thread's notification, or one naming none, is dropped", () => {
    const other = "019a7f3e-5b2c-7d4e-8f6a-000000000000";
    expect(on("thread/status/changed", { threadId: other, status: { type: "active", activeFlags: [] } })).toEqual([]);
    expect(on("turn/completed", { threadId: other, turn: { id: "t" } })).toEqual([]);
    expect(on("thread/closed", {})).toEqual([]);
    expect(on("thread/closed", null)).toEqual([]);
  });

  test("the login's rate-limit nudge is the account's, whatever thread; everything else is nothing", () => {
    expect(on("account/rateLimits/updated", { rateLimits: {} })).toEqual([{ kind: "rateLimits" }]);
    expect(on("item/agentMessage/delta", { threadId: THREAD, delta: "text" })).toEqual([]);
    expect(on("thread/goal/cleared", { threadId: THREAD })).toEqual([]);
  });

  test("a status it does not know, or garbage, is no state", () => {
    expect(stateOfStatus({ type: "notLoaded" })).toBeNull();
    expect(stateOfStatus({ type: "systemError" })).toBeNull();
    expect(stateOfStatus({ type: "active" })).toBeNull();
    expect(stateOfStatus("idle")).toBeNull();
    expect(stateOfStatus(null)).toBeNull();
  });
});

describe("codexSignals: the session digest's level 1 (docs/session-events.md SE2, E3)", () => {
  const CWD = "/r/.claude/worktrees/x";
  const item = (started: boolean, value: Record<string, unknown>) =>
    codexSignals(
      { method: started ? "item/started" : "item/completed", params: { threadId: THREAD, turnId: "t", item: value } },
      THREAD,
      CWD,
    );

  test("a plan update is the whole plan, `inProgress` read as `active`, a step it does not know dropped alone", () => {
    const plan = [
      { step: "Read the spec", status: "completed" },
      { step: "Map the items", status: "inProgress" },
      { step: "Open the PR", status: "pending" },
      { step: "Mystery", status: "blocked" },
      { step: "   ", status: "pending" },
    ];
    expect(on("turn/plan/updated", { threadId: THREAD, turnId: "t", explanation: "why", plan })).toEqual([
      {
        kind: "plan",
        plan: {
          steps: [
            { text: "Read the spec", status: "done" },
            { text: "Map the items", status: "active" },
            { text: "Open the PR", status: "pending" },
          ],
        },
      },
    ]);
    // Held to the digest's caps: a long plan cut done-first and counted, a step's text one display line.
    const long = Array.from({ length: 30 }, (_, i) => ({ step: `step ${i}\nsecond line`, status: "completed" }));
    const [signal] = on("turn/plan/updated", { threadId: THREAD, plan: long });
    expect(signal).toMatchObject({ kind: "plan", plan: { more: 6 } });
    expect(signal?.kind === "plan" && signal.plan.steps.every((s) => !s.text.includes("\n"))).toBe(true);
    expect(on("turn/plan/updated", { threadId: THREAD, plan: "junk" })).toEqual([]);
    expect(on("turn/plan/updated", { threadId: "019a7f3e-5b2c-7d4e-8f6a-000000000000", plan: [] })).toEqual([]);
  });

  test("each tool item, started and completed, is the model's tool, summarised and never its raw input", () => {
    const secret = "curl -H 'Authorization: Bearer sk-123' https://x.example && git push origin main --force";
    expect(item(true, { type: "commandExecution", id: "c1", command: secret, cwd: CWD, status: "inProgress" })).toEqual(
      [
        {
          kind: "tool",
          id: "c1",
          reading: { name: "commandExecution", class: "shell", status: "running", summary: "curl && git push origin" },
        },
      ],
    );
    expect(item(false, { type: "commandExecution", id: "c1", command: "ls", status: "failed" })).toMatchObject([
      { reading: { status: "error", summary: "ls" } },
    ]);
    expect(item(false, { type: "commandExecution", id: "c1", command: "rm -rf x", status: "declined" })).toMatchObject([
      { reading: { status: "denied" } },
    ]);
    const changes = [
      { path: `${CWD}/daemon/src/a.ts`, kind: { type: "update" }, diff: "+secret" },
      { path: `${CWD}/b.ts`, kind: { type: "add" }, diff: "" },
    ];
    expect(item(false, { type: "fileChange", id: "f1", changes, status: "completed" })).toEqual([
      {
        kind: "tool",
        id: "f1",
        reading: { name: "fileChange", class: "edit", status: "ok", summary: "daemon/src/a.ts" },
      },
    ]);
    expect(
      item(true, { type: "mcpToolCall", id: "m1", server: "linear", tool: "get_issue", arguments: { q: "x" } }),
    ).toEqual([
      {
        kind: "tool",
        id: "m1",
        reading: { name: "mcpToolCall", class: "mcp", status: "running", summary: "linear/get_issue" },
      },
    ]);
    expect(
      item(false, { type: "dynamicToolCall", id: "d1", tool: "lookup", namespace: null, status: "completed" }),
    ).toEqual([
      { kind: "tool", id: "d1", reading: { name: "dynamicToolCall", class: "other", status: "ok", summary: "lookup" } },
    ]);
    // A web search's query is the session's text: the name alone says it.
    expect(item(false, { type: "webSearch", id: "w1", query: "my private question" })).toEqual([
      { kind: "tool", id: "w1", reading: { name: "webSearch", class: "web", status: "ok" } },
    ]);
    const collab = { type: "collabAgentToolCall", id: "a1", tool: "spawnAgent", prompt: "do x", status: "interrupted" };
    expect(item(false, collab)).toEqual([
      {
        kind: "tool",
        id: "a1",
        reading: { name: "collabAgentToolCall", class: "agent", status: "error", summary: "spawnAgent" },
      },
    ]);
    expect(item(true, { type: "imageView", id: "i1", path: "/elsewhere/shot.png" })).toEqual([
      {
        kind: "tool",
        id: "i1",
        reading: { name: "imageView", class: "read", status: "running", summary: "/elsewhere/shot.png" },
      },
    ]);
  });

  test("any other item, a malformed one, or another thread's, is no tool", () => {
    // No tool, but the turn-end classifier's answer (below).
    expect(item(false, { type: "agentMessage", id: "m", text: "hello" })).toEqual([{ kind: "answer", tail: "hello" }]);
    expect(item(false, { type: "reasoning", id: "r", summary: ["thinking"] })).toEqual([]);
    expect(item(false, { type: "userMessage", id: "u", content: [] })).toEqual([]);
    expect(item(true, { type: "commandExecution", id: "a b", command: "ls" })).toEqual([]);
    expect(item(true, { type: "commandExecution", command: "ls" })).toEqual([]);
    expect(item(true, "junk" as unknown as Record<string, unknown>)).toEqual([]);
    const other = { threadId: "019a7f3e-5b2c-7d4e-8f6a-000000000000", item: { type: "imageView", id: "i", path: "p" } };
    expect(codexSignals({ method: "item/started", params: other }, THREAD, CWD)).toEqual([]);
  });

  test("held before the thread is known: a plan and tool items, never a message or a reasoning", () => {
    const at = (method: string, value?: unknown) => mayCarryDigest({ method, params: { item: value } });
    expect(at("turn/plan/updated")).toBe(true);
    expect(at("item/started", { type: "commandExecution" })).toBe(true);
    expect(at("item/completed", { type: "webSearch" })).toBe(true);
    expect(at("item/completed", { type: "agentMessage", text: "hello" })).toBe(false);
    expect(at("item/started", { type: "reasoning" })).toBe(false);
    expect(at("item/started")).toBe(false);
    expect(at("item/agentMessage/delta")).toBe(false);
  });

  test("the last tool: any start, and a completion only of the item held or once nothing runs", () => {
    const tool = (id: string, status: "running" | "ok") => ({
      kind: "tool" as const,
      id,
      reading: { name: "commandExecution", class: "shell" as const, status },
    });
    const a = nextTool(null, tool("a", "running"));
    const b = nextTool(a, tool("b", "running"));
    expect(b?.id).toBe("b");
    // `a` finishing late, while `b` runs, never covers it.
    expect(nextTool(b, tool("a", "ok"))).toBe(b);
    const settled = nextTool(b, tool("b", "ok"));
    expect(settled).toEqual({ id: "b", reading: tool("b", "ok").reading });
    // Once nothing runs, the latest completion is the last tool.
    expect(nextTool(settled, tool("a", "ok"))?.id).toBe("a");
  });
});

describe("runDirOf: a Codex pane's run dir from its start command", () => {
  test("the launch's own command, with or without caffeinate", () => {
    expect(runDirOf("exec caffeinate -is /bin/sh '/tmp/seance-cx-AbC123/run.sh'")).toBe("/tmp/seance-cx-AbC123");
    expect(runDirOf("exec /bin/sh '/tmp/seance-cx-x9Y8z7/run.sh'")).toBe("/tmp/seance-cx-x9Y8z7");
  });

  test("anything else names none", () => {
    expect(runDirOf(undefined)).toBeNull();
    expect(runDirOf("claude")).toBeNull();
    expect(runDirOf("exec /bin/sh '/tmp/seance-cu-AbC123/run.sh'")).toBeNull();
    expect(runDirOf("exec /bin/sh '/tmp/seance-cx-../run.sh'")).toBeNull();
  });
});

describe("codexViewEvents", () => {
  const view = (method: string, params: Record<string, unknown>) =>
    codexViewEvents({ method, params: { threadId: THREAD, ...params } }, THREAD, "/work/repo");

  test("turns start and end with their id and status", () => {
    expect(view("turn/started", { turn: { id: "turn-1", status: "inProgress" } })).toEqual([
      { kind: "turn-start", turn: "turn-1" },
    ]);
    expect(view("turn/completed", { turn: { id: "turn-1", status: "interrupted" } })).toEqual([
      { kind: "turn-end", turn: "turn-1", status: "interrupted" },
    ]);
    expect(view("turn/completed", { turn: { id: "bad id" } })).toEqual([]);
  });

  test("the user's and the agent's completed messages, cleaned, under their turn; never a started one or a delta", () => {
    expect(
      view("item/completed", { turnId: "turn-1", item: { type: "agentMessage", id: "m", text: "done\u001B[0m" } }),
    ).toEqual([{ kind: "message", role: "assistant", text: "done[0m", turn: "turn-1", part: "final" }]);
    const content = [
      { type: "text", text: "fix it" },
      { type: "image", url: "x" },
      { type: "text", text: "please" },
    ];
    expect(view("item/completed", { turnId: "turn-1", item: { type: "userMessage", id: "u", content } })).toEqual([
      { kind: "message", role: "user", text: "fix it\nplease", turn: "turn-1", part: "final" },
    ]);
    expect(view("item/started", { turnId: "turn-1", item: { type: "agentMessage", id: "m", text: "x" } })).toEqual([]);
    expect(view("item/completed", { item: { type: "agentMessage", id: "m", text: "x" } })).toEqual([]);
    expect(view("item/completed", { turnId: "turn-1", item: { type: "reasoning", id: "r", summary: ["s"] } })).toEqual(
      [],
    );
    expect(view("item/agentMessage/delta", { turnId: "turn-1", delta: "x" })).toEqual([]);
  });

  test("a tool item and a plan, held to the digest's caps", () => {
    expect(
      view("item/started", { turnId: "t", item: { type: "commandExecution", id: "c1", command: "ls -la" } }),
    ).toEqual([{ kind: "tool", id: "c1", name: "commandExecution", class: "shell", status: "running", summary: "ls" }]);
    expect(view("turn/plan/updated", { plan: [{ step: "Write it", status: "inProgress" }] })).toEqual([
      { kind: "plan", steps: [{ text: "Write it", status: "active" }] },
    ]);
  });

  test("another thread's notification maps to nothing", () => {
    const other = { threadId: "019a7f3e-5b2c-7d4e-8f6a-000000000000", turn: { id: "turn-1" } };
    expect(codexViewEvents({ method: "turn/started", params: other }, THREAD)).toEqual([]);
  });
});
