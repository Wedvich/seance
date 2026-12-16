import { describe, expect, test } from "bun:test";
import {
  EVENT_BATCH_MAX,
  MESSAGE_TEXT_BYTES,
  messageText,
  parseSessionDigestClaim,
  parsePlan,
  parsePlanCounts,
  parseSessionDigestRequest,
  parseSessionDigestResponse,
  parseSessionEvents,
  parseSessionViewEvent,
  parseSessionViewRequest,
  parseSessionViewResponse,
} from "./session-events.ts";
import { PLAN_STEP_BYTES, PLAN_STEPS_MAX } from "./tool-summary.ts";

const bytes = (text: string): number => new TextEncoder().encode(text).length;

describe("parseSessionDigestClaim", () => {
  test("keeps a plan and a tool, each scrubbed to one line within its cap", () => {
    const claim = parseSessionDigestClaim({
      plan: {
        steps: [
          { text: "Write\nthe‮tests", status: "active" },
          { text: "Ship", status: "pending" },
        ],
      },
      tool: { name: "Bash", class: "shell", summary: "Run\ttests", status: "running" },
    });
    expect(claim).toEqual({
      plan: {
        steps: [
          { text: "Write the tests", status: "active" },
          { text: "Ship", status: "pending" },
        ],
      },
      tool: { name: "Bash", class: "shell", summary: "Run tests", status: "running" },
    });
  });

  test("drops each part alone, and is undefined when nothing is left", () => {
    expect(parseSessionDigestClaim({ plan: 3, tool: { name: "Bash", class: "shell", status: "ok" } })).toEqual({
      tool: { name: "Bash", class: "shell", status: "ok" },
    });
    expect(parseSessionDigestClaim({ tool: { name: "Bash", class: "nope", status: "ok" } })).toBeUndefined();
    expect(parseSessionDigestClaim({ tool: { name: " \u0000 ", class: "shell", status: "ok" } })).toBeUndefined();
    expect(parseSessionDigestClaim("x")).toBeUndefined();
  });

  test("an empty plan is a plan: every step was deleted", () => {
    expect(parseSessionDigestClaim({ plan: { steps: [] } })).toEqual({ plan: { steps: [] } });
  });
});

describe("parsePlan", () => {
  test("cuts each step on a code point to its byte cap", () => {
    const plan = parsePlan({ steps: [{ text: "é".repeat(100), status: "done" }] });
    const text = plan?.steps[0]?.text ?? "";
    expect(bytes(text)).toBeLessThanOrEqual(PLAN_STEP_BYTES);
    expect(text).toBe("é".repeat(60));
  });

  test("past the cap, done steps go first and are counted in `more`", () => {
    const steps = [
      ...Array.from({ length: 10 }, (_, i) => ({ text: `done ${i}`, status: "done" })),
      ...Array.from({ length: 20 }, (_, i) => ({ text: `todo ${i}`, status: "pending" })),
    ];
    const plan = parsePlan({ steps, more: 2 });
    expect(plan?.steps).toHaveLength(PLAN_STEPS_MAX);
    expect(plan?.more).toBe(2 + 6);
    expect(plan?.steps[0]).toEqual({ text: "done 6", status: "done" });
    expect(plan?.steps.at(-1)).toEqual({ text: "todo 19", status: "pending" });
    expect(plan?.moreOpen).toBeUndefined();
  });

  test("open steps cut from the end are counted in `moreOpen`, never as done", () => {
    const steps = Array.from({ length: 30 }, (_, i) => ({ text: `todo ${i}`, status: "pending" }));
    const plan = parsePlan({ steps, more: 1, moreOpen: 2 });
    expect(plan?.steps).toHaveLength(PLAN_STEPS_MAX);
    expect(plan?.steps.at(-1)).toEqual({ text: "todo 23", status: "pending" });
    expect(plan?.more).toBe(1);
    expect(plan?.moreOpen).toBe(2 + 6);
    expect(parsePlan({ steps: [], moreOpen: -1 })).toEqual({ steps: [] });
  });

  test("a step with an unknown status or no text is dropped alone", () => {
    expect(
      parsePlan({
        steps: [
          { text: "a", status: "in_progress" },
          { text: "", status: "done" },
          null,
          { text: "b", status: "done" },
        ],
      }),
    ).toEqual({ steps: [{ text: "b", status: "done" }] });
  });
});

describe("parseSessionEvents", () => {
  test("parses each kind into a fresh value, dropping a malformed one alone", () => {
    const events = parseSessionEvents([
      { seq: 1, at: 10, kind: "state", state: "needs-input", reason: "permission", tool: "Bash" },
      { seq: 2, at: 11, kind: "turn-start", turn: "t-1" },
      { seq: 3, at: 12, kind: "turn-end", turn: "t-1", status: "completed" },
      { seq: 4, at: 13, kind: "plan", steps: [{ text: "x", status: "done" }] },
      { seq: 5, at: 14, kind: "tool", id: "toolu_1", name: "Read", class: "read", status: "ok", summary: "a.ts" },
      { seq: 6, at: 15, kind: "message", role: "assistant", turn: "t-1", part: "final", text: "line 1\nline 2" },
      { seq: 7, at: 16, kind: "diff", files: 1, insertions: 2, deletions: 3, ahead: 4, dirty: 0 },
      { seq: 8, at: 17, kind: "state", state: "done" },
      { seq: 9, at: 18, kind: "turn-start", turn: "has space" },
      { seq: -1, at: 19, kind: "turn-start", turn: "t" },
      { seq: 10, at: 20, kind: "reasoning", text: "x" },
    ]);
    expect(events?.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(events?.[5]).toEqual({
      seq: 6,
      at: 15,
      kind: "message",
      role: "assistant",
      turn: "t-1",
      part: "final",
      text: "line 1\nline 2",
    });
  });

  test("refuses a batch past its caps", () => {
    const many = Array.from({ length: EVENT_BATCH_MAX + 1 }, (_, i) => ({
      seq: i,
      at: 1,
      kind: "turn-start",
      turn: "t",
    }));
    expect(parseSessionEvents(many)).toBeNull();
    const big = [{ seq: 1, at: 1, kind: "message", role: "user", turn: "t", part: "final", text: "x".repeat(40_000) }];
    expect(parseSessionEvents(big)).toBeNull();
    expect(parseSessionEvents({})).toBeNull();
  });
});

test("messageText keeps line breaks and tabs, drops other controls and bidi overrides, and marks a cut", () => {
  expect(messageText("a\nb\tc\u0007d‮e⁦f\u0085g")).toBe("a\nb\tcdefg");
  const cut = messageText("😀".repeat(2000));
  expect(bytes(cut)).toBeLessThanOrEqual(MESSAGE_TEXT_BYTES);
  expect(cut.endsWith(" […]")).toBe(true);
});

test("parseSessionDigestRequest takes exactly a pane id", () => {
  expect(parseSessionDigestRequest({ pane: "%12" })).toEqual({ pane: "%12" });
  expect(parseSessionDigestRequest({ pane: "%12", extra: 1 })).toBeNull();
  expect(parseSessionDigestRequest({ pane: "12" })).toBeNull();
  expect(parseSessionDigestRequest(null)).toBeNull();
});

test("parsePlanCounts takes [done, total] with done at most total", () => {
  expect(parsePlanCounts([2, 5])).toEqual([2, 5]);
  expect(parsePlanCounts([6, 5])).toBeUndefined();
  expect(parsePlanCounts([1])).toBeUndefined();
  expect(parsePlanCounts([1.5, 2])).toBeUndefined();
});

describe("parseSessionDigestResponse", () => {
  test("re-holds every part, dropping a malformed one alone", () => {
    const parsed = parseSessionDigestResponse({
      ok: true,
      sessionDigest: {
        at: 5,
        agent: "claude",
        plan: { steps: [{ text: "a\nb", status: "active" }], at: 3 },
        tool: { name: "Bash", class: "shell", status: "ok", at: 4 },
        git: { files: 1, insertions: 2, deletions: 3, ahead: 1, dirty: 0, at: 5 },
        background: { shell: 2, nope: 3, agent: 500 },
      },
    });
    expect(parsed).toEqual({
      ok: true,
      sessionDigest: {
        at: 5,
        agent: "claude",
        plan: { steps: [{ text: "a b", status: "active" }], at: 3 },
        tool: { name: "Bash", class: "shell", status: "ok", at: 4 },
        git: { files: 1, insertions: 2, deletions: 3, ahead: 1, dirty: 0, at: 5 },
        background: { shell: 2 },
      },
    });
    const partial = parseSessionDigestResponse({
      ok: true,
      sessionDigest: { at: 1, agent: "codex", git: { files: -1 } },
    });
    expect(partial).toEqual({ ok: true, sessionDigest: { at: 1, agent: "codex" } });
  });

  test("a code it does not know, or a digest with no agent, reads as a failure", () => {
    expect(parseSessionDigestResponse({ ok: false, code: "not_found", message: "gone" })).toEqual({
      ok: false,
      code: "not_found",
      message: "gone",
    });
    expect(parseSessionDigestResponse({ ok: false, code: "what", message: "x" })).toBeNull();
    expect(parseSessionDigestResponse({ ok: true, sessionDigest: { at: 1 } })).toBeNull();
  });
});

const LEASE = "0f6e1c2a-7b3d-4e5f-9a8b-1c2d3e4f5a6b";

describe("parseSessionViewRequest", () => {
  test("takes exactly a pane, an op and a lease id", () => {
    expect(parseSessionViewRequest({ pane: "%3", op: "open", lease: LEASE })).toEqual({
      pane: "%3",
      op: "open",
      lease: LEASE,
    });
    expect(parseSessionViewRequest({ pane: "%3", op: "renew", lease: LEASE })?.op).toBe("renew");
    expect(parseSessionViewRequest({ pane: "%3", op: "close", lease: LEASE })?.op).toBe("close");
  });

  test("refuses an unknown op, a malformed pane or lease, and any extra field", () => {
    expect(parseSessionViewRequest({ pane: "%3", op: "stream", lease: LEASE })).toBeNull();
    expect(parseSessionViewRequest({ pane: "3", op: "open", lease: LEASE })).toBeNull();
    expect(parseSessionViewRequest({ pane: "%3", op: "open", lease: "short" })).toBeNull();
    expect(parseSessionViewRequest({ pane: "%3", op: "open", lease: `${LEASE}/x` })).toBeNull();
    expect(parseSessionViewRequest({ pane: "%3", op: "open", lease: LEASE, task: "t" })).toBeNull();
    expect(parseSessionViewRequest(null)).toBeNull();
  });
});

describe("parseSessionViewResponse", () => {
  test("an open's answer keeps its seq and its digest as a digest read holds it", () => {
    expect(
      parseSessionViewResponse({
        ok: true,
        seq: 7,
        sessionDigest: { at: 2, agent: "claude", tool: { name: "Bash", class: "shell", status: "ok", at: 1 } },
      }),
    ).toEqual({
      ok: true,
      seq: 7,
      sessionDigest: { at: 2, agent: "claude", tool: { name: "Bash", class: "shell", status: "ok", at: 1 } },
    });
    expect(parseSessionViewResponse({ ok: true })).toEqual({ ok: true });
    expect(parseSessionViewResponse({ ok: true, seq: -1, sessionDigest: { at: 1 } })).toEqual({ ok: true });
  });

  test("a code it does not know reads as a failure", () => {
    expect(parseSessionViewResponse({ ok: false, code: "full", message: "too many" })).toEqual({
      ok: false,
      code: "full",
      message: "too many",
    });
    expect(parseSessionViewResponse({ ok: false, code: "what", message: "x" })).toBeNull();
    expect(parseSessionViewResponse("ok")).toBeNull();
  });
});

describe("parseSessionViewEvent", () => {
  test("keeps the lease, the pane and each well-formed event, its message text scrubbed", () => {
    const parsed = parseSessionViewEvent({
      lease: LEASE,
      pane: "%3",
      events: [
        { seq: 1, at: 10, kind: "turn-start", turn: "t1" },
        { seq: 2, at: 11, kind: "message", role: "user", part: "final", turn: "t1", text: "hi\u0007\nthere" },
        { seq: 3, at: 12, kind: "nonsense" },
      ],
    });
    expect(parsed).toEqual({
      lease: LEASE,
      pane: "%3",
      events: [
        { seq: 1, at: 10, kind: "turn-start", turn: "t1" },
        { seq: 2, at: 11, kind: "message", role: "user", part: "final", turn: "t1", text: "hi\nthere" },
      ],
    });
  });

  test("refuses a batch past its cap, or a frame with no lease", () => {
    const many = Array.from({ length: EVENT_BATCH_MAX + 1 }, (_, i) => ({
      seq: i,
      at: 1,
      kind: "turn-start",
      turn: "t",
    }));
    expect(parseSessionViewEvent({ lease: LEASE, pane: "%3", events: many })).toBeNull();
    expect(parseSessionViewEvent({ pane: "%3", events: [] })).toBeNull();
  });
});
