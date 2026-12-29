import { describe, expect, test } from "bun:test";
import { isSessionAddressId, parseSessionAddressInput } from "./session-address.ts";

const CONVERSATION = "0b3f5e0a-1c2d-4e5f-8a9b-0c1d2e3f4a5b";
const REMOTE = "session_01MU7dw9PQHZ96pN87JEQ3Yf";
const SECRET = "PjUi7LMdgjSDT7NDc98JsR";

describe("a session's own id", () => {
  test("is a whole conversation id or a whole remote session id, and nothing else", () => {
    expect(isSessionAddressId(CONVERSATION)).toBe(true);
    expect(isSessionAddressId(REMOTE)).toBe(true);
    for (const other of [CONVERSATION.slice(0, 13), "session_", "%0", "secops-coordinator", `cshk_01${SECRET}`, null]) {
      expect(isSessionAddressId(other)).toBe(false);
    }
  });

  test("is written as session:<conversation id>, a link, or the link's bare id", () => {
    expect(parseSessionAddressInput(` session:${CONVERSATION} `)).toEqual({
      ok: true,
      id: CONVERSATION,
      kind: "conversation",
    });
    const share = `cshk_${REMOTE.slice("session_".length)}${SECRET}`;
    for (const link of [REMOTE, `https://claude.ai/code/${REMOTE}`, share, `claude.ai/code/${share}?x=1`]) {
      expect(parseSessionAddressInput(link)).toEqual({ ok: true, id: REMOTE, kind: "link" });
    }
  });

  test("a bare UUID is left for the caller, since a task id is one too; so is any other word", () => {
    for (const other of [CONVERSATION, "secops-coordinator", "adapter:tg", ""]) {
      expect(parseSessionAddressInput(other)).toEqual({ ok: false });
    }
  });

  test("one meant as an address and unreadable is refused, never read as a name and never echoed", () => {
    for (const bad of [
      `session:${CONVERSATION.slice(0, 8)}`,
      "session:secops-coordinator",
      `cshk_abc_${SECRET}`,
      `see cshk_01${SECRET}`,
      `https://evil.example/code/${REMOTE}`,
    ]) {
      const address = parseSessionAddressInput(bad);
      expect(address.ok).toBe(false);
      if (address.ok) continue;
      expect(address.refused).toBeString();
      expect(address.refused).not.toContain(SECRET);
    }
  });
});
