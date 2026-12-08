import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionEntry } from "@seance/shared";
import type { SessionDigestView } from "../src/conversations.ts";
import { hardenedGit } from "../src/git-hardened.ts";
import { createSessionDigests } from "../src/session-digest.ts";

let base = "";

function git(cwd: string, ...args: string[]): void {
  const run = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd });
  if (run.exitCode !== 0) throw new Error(`git ${args[0] ?? ""} failed: ${run.stderr.toString()}`);
}

/** A clone-like repo: one commit, `origin/HEAD` pointing at it, then `a.txt` changed and `new.txt` untracked. */
async function repo(name: string): Promise<string> {
  const path = join(base, name);
  git(base, "init", "-q", "-b", "main", path);
  await writeFile(join(path, ".gitattributes"), "*.txt filter=evil\n");
  await writeFile(join(path, "a.txt"), "one\n");
  git(path, "add", ".");
  git(path, "commit", "-q", "-m", "first");
  git(path, "update-ref", "refs/remotes/origin/main", "HEAD");
  git(path, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await writeFile(join(path, "a.txt"), "one\ntwo\n");
  await writeFile(join(path, "new.txt"), "untracked\n");
  return path;
}

const view: SessionDigestView = { kind: "claude", plan: null, tool: null };

function reader(path: string) {
  const entry: SessionEntry = { id: "%1", window: "w", repo: "app", path };
  return createSessionDigests({
    sessions: () => Promise.resolve([entry]),
    repos: () => [{ name: "app", path, defaultBranch: "main" }],
    sessionDigest: () => view,
    sweep: () => Promise.resolve(),
    background: () => undefined,
    stackedOn: () => undefined,
  });
}

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "seance-digest-git-")));
});

afterAll(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("the session digest's diff stat in a real worktree", () => {
  test("counts changed and untracked files, read through hardened git", async () => {
    const path = await repo("plain");
    const reply = await reader(path).read("%1");
    expect(reply).toMatchObject({ ok: true, sessionDigest: { git: { ahead: 0, files: 0, dirty: 2 } } });
  });

  test("a filter driver the session set in the repo's config never runs: the stat is omitted", async () => {
    const path = await repo("filtered");
    const marker = join(base, "filter-ran");
    git(path, "config", "filter.evil.clean", `touch ${marker}; cat`);

    const reply = await reader(path).read("%1");
    expect(reply).toMatchObject({ ok: true, sessionDigest: { agent: "claude" } });
    expect("ok" in reply && reply.ok && "git" in reply.sessionDigest).toBe(false);
    expect(await Bun.file(marker).exists()).toBe(false);

    // The guard is what stopped it: the same diff run directly does run the driver.
    await hardenedGit(path, ["diff", "--no-ext-diff", "--no-textconv", "--shortstat", "HEAD", "--"]);
    expect(await Bun.file(marker).exists()).toBe(true);
  });
});
