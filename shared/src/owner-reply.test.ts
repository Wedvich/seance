import { describe, expect, test } from "bun:test";
import { parseOwnerReplyRequest, parseOwnerReplyResponse } from "./owner-reply.ts";

const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";
const SESSION = "1a2b3c4d-1c2d-4e5f-8a9b-0c1d2e3f4a5b";

describe("parseOwnerReplyRequest", () => {
  test("a task or a pane and conversation, exactly, with text", () => {
    expect(parseOwnerReplyRequest({ id: ID, target: { task: "t-1" }, text: "go" })).toEqual({
      id: ID,
      target: { task: "t-1" },
      text: "go",
    });
    expect(parseOwnerReplyRequest({ id: ID, target: { pane: "%12", session: SESSION }, text: " ok " })).toEqual({
      id: ID,
      target: { pane: "%12", session: SESSION },
      text: " ok ",
    });
  });

  test("anything else is null, and a long text is the daemon's to answer", () => {
    const good = { id: ID, target: { task: "t-1" }, text: "go" };
    for (const bad of [
      null,
      "go",
      { ...good, id: "t-1" },
      { ...good, id: undefined },
      { ...good, target: "t-1" },
      { ...good, target: {} },
      { ...good, target: { task: "t-1", pane: "%1" } },
      { ...good, target: { pane: "%1" } },
      { ...good, target: { pane: "1", session: SESSION } },
      { ...good, target: { pane: "%1", session: "nope" } },
      { ...good, target: { pane: "%1", session: SESSION, task: "t-1" } },
      { ...good, text: "" },
      { ...good, text: " \n\t" },
      { ...good, text: ["go"] },
      { ...good, from: "app" },
    ]) {
      expect(parseOwnerReplyRequest(bad)).toBeNull();
    }
    expect(parseOwnerReplyRequest({ ...good, text: "x".repeat(100_000) })).not.toBeNull();
  });

  test("the parsed value is fresh, not the payload", () => {
    const target = { task: "t-1" };
    const parsed = parseOwnerReplyRequest({ id: ID, target, text: "go" });
    expect(parsed?.target).not.toBe(target);
  });
});

describe("parseOwnerReplyResponse", () => {
  test("an outcome with or without waiting, or a known code with its message", () => {
    expect(parseOwnerReplyResponse({ ok: true, outcome: "delivered" })).toEqual({ ok: true, outcome: "delivered" });
    expect(parseOwnerReplyResponse({ ok: true, outcome: "sent", waiting: "question" })).toEqual({
      ok: true,
      outcome: "sent",
      waiting: "question",
    });
    expect(parseOwnerReplyResponse({ ok: false, code: "ended", message: "m", reason: "nolistener" })).toEqual({
      ok: false,
      code: "ended",
      message: "m",
      reason: "nolistener",
    });
    expect(parseOwnerReplyResponse({ ok: false, code: "internal_error", message: "m", reason: "x" })).toEqual({
      ok: false,
      code: "internal_error",
      message: "m",
    });
  });

  test("an outcome, waiting or code it does not know is null", () => {
    for (const bad of [
      null,
      { ok: true, outcome: "queued" },
      { ok: true, outcome: "sent", waiting: "plan" },
      { ok: false, code: "nope", message: "m" },
      { ok: false, code: "ended" },
      { ok: "yes", outcome: "sent" },
    ]) {
      expect(parseOwnerReplyResponse(bad)).toBeNull();
    }
  });
});
