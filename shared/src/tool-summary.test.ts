import { describe, expect, test } from "bun:test";
import { commandSummary, fitBytes, toolClassOf, toolSummary, trimPlan } from "./tool-summary.ts";

describe("trimPlan", () => {
  const step = (status: "done" | "active" | "pending", i: number) => ({ status, i });

  test("cuts done steps first, oldest first, then open ones from the end, counting each kind", () => {
    const steps = [step("done", 0), step("done", 1), step("active", 2), step("pending", 3), step("pending", 4)];
    expect(trimPlan(steps, 5)).toEqual({ steps });
    expect(trimPlan(steps, 4)).toEqual({ steps: steps.slice(1), more: 1 });
    expect(trimPlan(steps, 2)).toEqual({ steps: [step("active", 2), step("pending", 3)], more: 2, moreOpen: 1 });
    expect(trimPlan(steps, 2, { more: 3, moreOpen: 4 })).toMatchObject({ more: 5, moreOpen: 5 });
  });
});

describe("commandSummary", () => {
  test.each([
    ["gh pr checks 512 --watch", "gh pr checks"],
    ['curl -H "Authorization: Bearer abc" https://x', "curl"],
    ["git status", "git status"],
    ["bun run test daemon/src/x.test.ts", "bun run test"],
    ["ls -la /etc", "ls"],
    ["/usr/bin/python3 -I script.py", "python3"],
    ["FOO=1 BAR=two make build", "make build"],
    ["env -u HOME FOO=1 git log --oneline", "git log"],
    ["sudo -u bob systemctl restart x", "systemctl"],
    ["timeout 30 bun test", "bun test"],
    ["nice -n 5 cargo build --release", "cargo build"],
    ["git add . && git commit -m 'msg; rm -rf /'", "git add && git commit"],
    ["cat a | grep b || echo none", "cat | grep || echo"],
    ["cd x; ls; pwd; whoami", "cd; ls; pwd …"],
    ["a\nb", "a; b"],
    ["git Push", "git"],
    ["git -C /tmp status", "git"],
  ])("%p is %p", (command, summary) => {
    expect(commandSummary(command)).toBe(summary);
  });

  test("nothing quoted, escaped or expanded survives, whatever separators it holds", () => {
    const secret = "hunter2";
    for (const command of [
      `echo "x; ${secret}"`,
      `echo 'a | ${secret} && b'`,
      `echo x\\;${secret}`,
      `"${secret}" --flag`,
      `$(${secret})`,
      `TOKEN=${secret} gh api user`,
      `curl -H "Authorization: token ${secret}" -d '{"a":"b|${secret}"}' https://h`,
    ]) {
      expect(commandSummary(command)).not.toContain(secret);
    }
  });

  test("an unbalanced quote swallows the rest rather than splitting it", () => {
    expect(commandSummary(`echo "unterminated && rm -rf / ; secret`)).toBe("echo");
  });

  test("a command that names no program summarises to nothing", () => {
    expect(commandSummary(`"quoted" && $(x)`)).toBe("");
    expect(commandSummary("")).toBe("");
  });
});

describe("toolSummary", () => {
  const cwd = "/home/u/repo";

  test("Bash: its own description first, the grammar as the fallback", () => {
    expect(toolSummary("Bash", { command: "gh pr view 3", description: "Show the PR" }, cwd)).toBe("Show the PR");
    expect(toolSummary("Bash", { command: "gh pr view 3", description: "  " }, cwd)).toBe("gh pr view");
    expect(toolSummary("Bash", { command: '"x"' }, cwd)).toBeUndefined();
  });

  test("a path is relative to the cwd inside it, kept whole outside it, its tail kept past the cap", () => {
    expect(toolSummary("Edit", { file_path: "/home/u/repo/src/a.ts" }, cwd)).toBe("src/a.ts");
    expect(toolSummary("Read", { file_path: "/etc/hosts" }, cwd)).toBe("/etc/hosts");
    expect(toolSummary("Write", { file_path: "/home/u/repository/x" }, cwd)).toBe("/home/u/repository/x");
    const long = toolSummary("Read", { file_path: `/home/u/repo/${"d/".repeat(80)}file.ts` }, cwd) ?? "";
    expect(new TextEncoder().encode(long).length).toBeLessThanOrEqual(120);
    expect(long.startsWith("…")).toBe(true);
    expect(long.endsWith("file.ts")).toBe(true);
  });

  test("a subagent call is its type; any other tool has none", () => {
    expect(toolSummary("Agent", { subagent_type: "Explore", prompt: "secret" }, cwd)).toBe("Explore");
    expect(toolSummary("Grep", { pattern: "secret" }, cwd)).toBeUndefined();
    expect(toolSummary("mcp__x__y", { q: "secret" }, cwd)).toBeUndefined();
  });
});

test("toolClassOf classes both agents' names, and MCP by prefix", () => {
  expect(toolClassOf("Bash")).toBe("shell");
  expect(toolClassOf("commandExecution")).toBe("shell");
  expect(toolClassOf("fileChange")).toBe("edit");
  expect(toolClassOf("Glob")).toBe("search");
  expect(toolClassOf("mcp__seance__get_queue")).toBe("mcp");
  expect(toolClassOf("collabAgentToolCall")).toBe("agent");
  expect(toolClassOf("Something")).toBe("other");
  expect(toolClassOf("constructor")).toBe("other");
});

test("fitBytes cuts on a code point, from either end", () => {
  expect(fitBytes("ééé", 5)).toBe("éé");
  expect(fitBytes("abc😀", 5)).toBe("abc");
  expect(fitBytes("abcdef", 5, true)).toBe("…ef");
});

test("the session-events mod's copy is this file, byte for byte", async () => {
  const here = await Bun.file(new URL("./tool-summary.ts", import.meta.url)).text();
  const mod = await Bun.file(new URL("../../claude-mods/session-events/hooks/tool-summary.ts", import.meta.url)).text();
  expect(mod).toBe(here);
});
