import { describe, expect, test } from "bun:test";
import { CLAUDE_LINK_MAX_LENGTH, CLAUDE_LINK_REFUSALS, parseClaudeLink } from "./claude-link.ts";
import { isRemoteSessionId } from "./parse.ts";

// Shaped as Claude Code mints them; neither names a real session.
const BODY = "01MU7dw9PQHZ96pN87JEQ3Yf";
const SECRET = "PjUi7LMdgjSDT7NDc98JsR";
const SHARE_KEY = `cshk_${BODY}${SECRET}`;
const SESSION = "session_01UKkrGmARZNrBWFcMpu615a";

describe("parseClaudeLink", () => {
  test("a session_ link, bare id, schemeless link, trailing slash, query and fragment all name the id", () => {
    for (const input of [
      `https://claude.ai/code/${SESSION}`,
      SESSION,
      `  claude.ai/code/${SESSION}\n`,
      `https://claude.ai/code/${SESSION}/`,
      `https://claude.ai/code/${SESSION}?tab=1#end`,
    ]) {
      expect(parseClaudeLink(input)).toEqual({ ok: true, remote: SESSION, form: "session" });
    }
  });

  test("a cshk_ key names session_ with its body, and its secret is dropped", () => {
    for (const input of [
      `https://claude.ai/code/${SHARE_KEY}`,
      SHARE_KEY,
      `https://claude.ai/code/cshk%5f${BODY}${SECRET}`,
    ]) {
      const link = parseClaudeLink(input);
      expect(link).toEqual({ ok: true, remote: `session_${BODY}`, form: "share-key" });
      expect(JSON.stringify(link)).not.toContain(SECRET);
    }
  });

  test("what it returns passes isRemoteSessionId", () => {
    const link = parseClaudeLink(SHARE_KEY);
    expect(link.ok && isRemoteSessionId(link.remote)).toBe(true);
  });

  test("a cshk_ key of another shape, or a session_ id outside base62, is a form it cannot map", () => {
    for (const input of [
      `cshk_abc_${BODY}${SECRET}`, // tagged body: Claude Code's pattern allows it, no session_ id holds it
      `cshk_${BODY}${SECRET.slice(1)}`, // secret one short
      `cshk_${BODY}${SECRET}x`,
      `cshk_02${BODY.slice(2)}${SECRET}`,
      `cshk_${BODY.slice(0, 10)}0${BODY.slice(11)}${SECRET}`, // 0 is not base58
      "session_has/slash",
      `session_${"a".repeat(65)}`,
      "https://claude.ai/code/routines",
    ]) {
      expect(parseClaudeLink(input)).toEqual({ ok: false, code: "unknown_form" });
    }
  });

  test("any other host, scheme, path or credential is not a claude link", () => {
    for (const input of [
      `http://claude.ai/code/${SESSION}`,
      `https://evil.example/code/${SESSION}`,
      `https://claude.ai.evil.example/code/${SESSION}`,
      `https://claude.ai:8443/code/${SESSION}`,
      `https://user:pw@claude.ai/code/${SESSION}`,
      `https://claude.ai/chat/${SESSION}`,
      `https://claude.ai/code/artifact/${SESSION}`,
      `javascript:${SESSION}`,
      "c0ffee00-0000-4000-8000-000000000000",
      "",
    ]) {
      expect(parseClaudeLink(input)).toEqual({ ok: false, code: "not_claude" });
    }
  });

  test("past the length bound nothing is parsed", () => {
    expect(parseClaudeLink(`${SESSION}${" ".repeat(CLAUDE_LINK_MAX_LENGTH)}x`)).toEqual({
      ok: false,
      code: "too_long",
    });
  });

  test("no refusal text can carry the input", () => {
    for (const text of Object.values(CLAUDE_LINK_REFUSALS)) expect(text).not.toContain("cshk_0");
  });
});
