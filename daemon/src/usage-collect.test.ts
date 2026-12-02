import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFile,
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { RepoEntry, UsageRow } from "@seance/shared";
import { startUsageCollector, type UsageCollector } from "./usage-collect.ts";
import { UsageStore } from "./usage-store.ts";

/**
 * The collector over a made-up home: which transcripts it reads and under which source, what a later round adds as
 * files grow, are copied or replaced, and what it logs when a read fails, never a path.
 */

const MINUTE = 60_000;

let home = "";
let store: UsageStore;
let collector: UsageCollector | null = null;
let shift = 0;
let lines: string[] = [];
let n = 0;

const repo = (): RepoEntry => ({
  name: "repo",
  path: join(home, "code", "repo"),
  defaultBranch: "main",
  origin: "github.com/o/repo",
});

/** A recent time: past the 90-day horizon a later prune sets, nothing would count. */
const recent = (): string => new Date(Date.now() - 30 * MINUTE + n * 1000).toISOString();

function claudeLine(session: string, cwd = join(home, "code", "repo")): string {
  n++;
  return JSON.stringify({
    type: "assistant",
    timestamp: recent(),
    sessionId: session,
    cwd,
    entrypoint: "cli",
    requestId: `req_${n}`,
    uuid: `u${n}`,
    message: { id: `msg_${n}`, model: "claude-opus-5-5", usage: { input_tokens: 10, output_tokens: 1 } },
  });
}

const codexLine = (type: string, payload: Record<string, unknown>): string =>
  JSON.stringify({ type, timestamp: recent(), payload });

function codexLog(session: string, creator: Record<string, string>): string {
  n++;
  return [
    codexLine("session_meta", { id: session, cwd: join(home, "code", "repo"), originator: "codex_cli_rs", ...creator }),
    codexLine("turn_context", { model: "gpt-6-luna" }),
    codexLine("token_usage_record", {
      response_id: `resp_${n}`,
      usage: { input_tokens: 10, cached_input_tokens: 0, output_tokens: 1 },
    }),
    "",
  ].join("\n");
}

async function put(rel: string, text: string): Promise<string> {
  const path = join(home, rel);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, text);
  return path;
}

const account = (org: string, acct: string): string =>
  JSON.stringify({ oauthAccount: { organizationUuid: org, accountUuid: acct, emailAddress: "never@read.example" } });

/** Requests per source, account and project. */
function totals(): Record<string, number> {
  const out: Record<string, number> = {};
  for (const row of store.page(0).rows satisfies readonly UsageRow[]) {
    const key = `${row.ag}|${row.x}|${row.ac}|${row.p}`;
    out[key] = (out[key] ?? 0) + row.req;
  }
  return out;
}

const requests = (): number => store.page(0).rows.reduce((sum, row) => sum + row.req, 0);

function start(): UsageCollector {
  collector = startUsageCollector({
    store,
    home,
    stateDir: join(home, ".local", "state", "seance"),
    codexHome: join(home, "codex-seance"),
    codexAccount: () => "codex:probed",
    repos: () => [repo()],
    exclaveRoots: () => [],
    startDelayMs: 3_600_000,
    now: () => Date.now() + shift,
    log: { info: (line) => lines.push(`info ${line}`), warn: (line) => lines.push(`warn ${line}`) },
  });
  return collector;
}

beforeEach(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "usage-collect-")));
  store = UsageStore.memory();
  shift = 0;
  lines = [];
});

afterEach(async () => {
  await collector?.stop();
  collector = null;
  store.close();
  await rm(home, { recursive: true, force: true });
});

describe("usage collector", () => {
  test("the first round reads every config dir's and both Codex homes' transcripts, each under its account", async () => {
    await put(".claude.json", account("org", "a1"));
    await put(".claude/projects/-code-repo/s1.jsonl", `${claudeLine("s1")}\n${claudeLine("s1")}\n`);
    await put(".claude-work/.claude.json", account("org", "a2"));
    await put(".claude-work/projects/-code-repo/s2.jsonl", `${claudeLine("s2", home)}\n`);
    // Not config dirs: a name no exclave may have, and the default exclave's under another name.
    await put(".claude-Bad_Name/projects/p/s.jsonl", `${claudeLine("s3")}\n`);
    await put(".claude-default/projects/p/s.jsonl", `${claudeLine("s4")}\n`);
    await put(
      ".codex/sessions/2026/12/01/rollout-a.jsonl",
      codexLog("c1", { creator_account_id: "acct", creator_user_id: "u" }),
    );
    await put(".codex/auth.json", "never opened");
    await put("codex-seance/sessions/2026/12/01/rollout-b.jsonl", codexLog("c2", {}));
    await start().round();
    expect(totals()).toEqual({
      "claude|default|org:a1|github.com/o/repo": 2,
      "claude|work|org:a2|(home)": 1,
      "codex||codex:acct:u|github.com/o/repo": 1,
      "codex||codex:probed|github.com/o/repo": 1,
    });
    expect(store.backfilled).toBe(true);
    expect(lines).toEqual(["info usage: first whole read of this machine's transcripts done"]);
  });

  test("a later round reads what grew: a whole line now, a torn one once whole or once its writer is long gone", async () => {
    const path = await put(".claude/projects/-code-repo/s1.jsonl", `${claudeLine("s1")}\n`);
    const round = start().round;
    await round();
    expect(requests()).toBe(1);
    const torn = claudeLine("s1");
    await appendFile(path, `${claudeLine("s1")}\n${torn.slice(0, 40)}`);
    await round();
    expect(requests()).toBe(2);
    await appendFile(path, `${torn.slice(40)}\n${claudeLine("s1")}`);
    await round();
    expect(requests()).toBe(3);
    shift = 11 * MINUTE;
    await round();
    expect(requests()).toBe(4);
    await round();
    expect(requests()).toBe(4);
  });

  test("a resumed session's copy of earlier responses adds nothing, and a file replaced in place is read again", async () => {
    const first = [claudeLine("s1"), claudeLine("s1")];
    const path = await put(".claude/projects/-code-repo/s1.jsonl", `${first.join("\n")}\n`);
    const round = start().round;
    await round();
    expect(requests()).toBe(2);
    await copyFile(path, join(dirname(path), "s1-resumed.jsonl"));
    await round();
    expect(requests()).toBe(2);
    // Rewritten through a rename: another inode, read from its start, its old responses known by their keys.
    const next = join(dirname(path), "s1.tmp");
    await writeFile(next, `${await readFile(path, "utf8")}${claudeLine("s1")}\n`);
    await rename(next, path);
    await round();
    expect(requests()).toBe(3);
  });

  test("a line that does not parse is warned once per source, by count", async () => {
    await put(".claude-work/projects/p/s.jsonl", `${claudeLine("s")}\n{"type":"assistant","usage" torn\n`);
    const round = start().round;
    await round();
    await round();
    expect(lines.filter((line) => line.startsWith("warn"))).toEqual([
      "warn usage: claude:work has 1 lines that did not parse; counted none of them",
    ]);
  });

  test.skipIf(process.getuid?.() === 0)(
    "a read that fails is warned once with its code, retried each round, and its recovery logged; never a path",
    async () => {
      const path = await put(".claude/projects/-code-repo/secret-task-name.jsonl", `${claudeLine("s1")}\n`);
      await chmod(path, 0o000);
      const round = start().round;
      await round();
      await round();
      expect(requests()).toBe(0);
      expect(store.backfilled).toBe(false);
      await chmod(path, 0o600);
      await round();
      expect(requests()).toBe(1);
      expect(store.backfilled).toBe(true);
      expect(lines).toEqual([
        "warn usage: reading claude:default failed: EACCES (1 files); retrying each round",
        "info usage: reading claude:default recovered",
        "info usage: first whole read of this machine's transcripts done",
      ]);
      expect(lines.join("\n")).not.toContain(home);
      expect(lines.join("\n")).not.toContain("secret-task-name");
    },
  );
});
