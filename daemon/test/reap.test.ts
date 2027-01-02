import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdir, mkdtemp, realpath, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RepoEntry } from "@seance/shared";
import { reapAudit, type AuditSink } from "../src/audit.ts";
import { exec } from "../src/exec.ts";
import { tmuxHarvestPanes } from "../src/exit-status.ts";
import type { FsmonitorDaemon, FsmonitorSeams } from "../src/fsmonitor.ts";
import { resolveCommonDir } from "../src/gitdir.ts";
import { LaunchLedger } from "../src/launch-ledger.ts";
import type { Cwd, ProcessRow, ProcessSeams } from "../src/leftovers.ts";
import { LINEAGE_ENV, lineageScope, newLineage } from "../src/lineage.ts";
import { shq } from "../src/shq.ts";
import {
  DAY_MS,
  formatReport,
  readReapRefusals,
  ReapBusy,
  runReap,
  withReapLock,
  type ReapOptions,
  type ReapReport,
} from "../src/reap.ts";
import { transcriptDir } from "../src/reap-git.ts";
import { scanRepos } from "../src/scan.ts";
import { platformOpenPaths } from "../src/scratchpad.ts";
import { classifyPane, listPanes } from "../src/sessions.ts";
import { EndedTasks } from "../src/session-events.ts";
import { resolveTargetSession, TASK_OPTION, tmuxOk } from "../src/tmux.ts";
import {
  addWorktree,
  makeClaudeStub,
  makeGitFixture,
  pollUntil,
  DEATH_STAMP_TEST_TIMEOUT_MS,
  untilDeathStamped,
  usePrivateTmux,
  type ClaudeStub,
  type GitFixture,
  type PrivateTmux,
} from "./fixtures.ts";

const GIT_ID = ["-c", "user.email=test@seance.local", "-c", "user.name=Seance Test"];
const WEEK = 7 * DAY_MS;

let base: string;
let privateTmux: PrivateTmux | undefined;
let stub: ClaudeStub;
let session: string;
let fixtures = 0;
const lines: string[] = [];
const collect: AuditSink = (line) => void lines.push(line);

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "seance-reap-"));
  // No machine config may reach these repos: reap runs whatever git is configured to.
  process.env["GIT_CONFIG_GLOBAL"] = "/dev/null";
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  process.env["CLAUDE_CONFIG_DIR"] = join(base, "claude");
  privateTmux = usePrivateTmux(base, "reap");
  stub = await makeClaudeStub(base);
  session = await resolveTargetSession("main");
});

afterAll(async () => {
  await privateTmux?.dispose();
  delete process.env["GIT_CONFIG_GLOBAL"];
  delete process.env["GIT_CONFIG_NOSYSTEM"];
  delete process.env["CLAUDE_CONFIG_DIR"];
  await rm(base, { recursive: true, force: true });
});

beforeEach(() => {
  lines.length = 0;
});

async function git(cwd: string, ...args: readonly string[]): Promise<string> {
  const result = await exec(["git", ...GIT_ID, ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function gitOk(cwd: string, ...args: readonly string[]): Promise<boolean> {
  return (await exec(["git", ...args], { cwd })).exitCode === 0;
}

interface Repo {
  readonly fixture: GitFixture;
  readonly repos: readonly RepoEntry[];
  readonly path: string;
  /** This repo's own prune log, so no test reads another's — or the developer's. */
  readonly pruneLog: string;
  /** Its own attachments root, for the same reason. */
  readonly attachments: string;
  /** Its own refusals file, for the same reason. */
  readonly refusals: string;
}

/** A clone of its own origin, logged as just pruned — the run fetches only where a test ages that. */
async function freshRepo(): Promise<Repo> {
  fixtures += 1;
  const fixture = await makeGitFixture(join(base, `f${fixtures}`));
  await git(fixture.repoPath, "fetch", "-q", "origin");
  const repo = {
    fixture,
    repos: await scanRepos([fixture.root]),
    path: fixture.repoPath,
    pruneLog: join(base, `prune-log-${fixtures}.json`),
    attachments: join(base, `attachments-${fixtures}`),
    refusals: join(base, `refusals-${fixtures}.json`),
  };
  await logPrune(repo, Date.now());
  return repo;
}

async function logPrune(repo: Repo, at: number): Promise<void> {
  const commonDir = await resolveCommonDir(repo.path);
  await writeFile(repo.pruneLog, JSON.stringify({ [commonDir ?? ""]: at }));
}

async function commit(cwd: string, file: string): Promise<string> {
  await writeFile(join(cwd, file), `${file}\n`);
  await git(cwd, "add", file);
  await git(cwd, "commit", "-q", "-m", `add ${file}`);
  return git(cwd, "rev-parse", "HEAD");
}

/**
 * What GitHub's squash-merge leaves: the branch's combined diff as one new
 * commit on origin's main, the branch deleted there — done through a throwaway
 * clone, as a merge on the server would be.
 */
async function squashMergeOnOrigin(repo: Repo, branch: string): Promise<void> {
  fixtures += 1;
  const server = join(base, `server-${fixtures}`);
  await git(base, "clone", "-q", repo.fixture.barePath, server);
  await git(server, "merge", "--squash", `origin/${branch}`);
  await git(server, "commit", "-q", "-m", `${branch} (#1)`);
  await git(server, "push", "-q", "origin", "main", `:${branch}`);
}

/** Another developer's later edit to `file` on origin's main, pushed from a throwaway clone. */
async function editOnOrigin(repo: Repo, file: string): Promise<void> {
  fixtures += 1;
  const server = join(base, `server-${fixtures}`);
  await git(base, "clone", "-q", repo.fixture.barePath, server);
  await writeFile(join(server, file), "since edited\n");
  await git(server, "commit", "-q", "-am", `edit ${file}`);
  await git(server, "push", "-q", "origin", "main");
}

/** Every signal `lastTouched` reads, set ten days back. */
async function age(worktree: string): Promise<void> {
  const gitDir = await git(worktree, "rev-parse", "--absolute-git-dir");
  const old = new Date(Date.now() - 10 * DAY_MS);
  for (const file of [join(gitDir, "HEAD"), join(gitDir, "index"), join(gitDir, "logs", "HEAD"), worktree]) {
    // oxlint-disable-next-line no-await-in-loop
    await utimes(file, old, old).catch(() => {});
  }
}

async function ageFetch(repo: Repo): Promise<void> {
  await logPrune(repo, Date.now() - 2 * DAY_MS);
}

async function reap(repo: Repo, overrides: Partial<ReapOptions> = {}): Promise<ReapReport> {
  return runReap({
    repos: repo.repos,
    dryRun: false,
    minAgeMs: WEEK,
    scratchpadMinAgeMs: WEEK,
    scratchpadRoots: [],
    audit: reapAudit("cli", collect),
    deadPaneMinAgeMs: 0,
    pruneLogPath: repo.pruneLog,
    fsmonitor: null,
    processes: null,
    attachments: repo.attachments,
    refusalsPath: repo.refusals,
    // A fixture's origin is a local path, so the rule never asks GitHub; were it to, this fails rather than reach one.
    gh: join(base, "no-gh"),
    ...overrides,
  });
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function exists(path: string): Promise<boolean> {
  return Bun.file(join(path, ".git")).exists();
}

async function branchExists(repo: Repo, name: string): Promise<boolean> {
  return gitOk(repo.path, "rev-parse", "--verify", "--quiet", `refs/heads/${name}`);
}

async function openWindow(command: string, cwd: string = base): Promise<string> {
  const paneId = await tmuxOk(["new-window", "-d", "-P", "-F", "#{pane_id}", "-t", `${session}:`, "-c", cwd, command]);
  return paneId.trim();
}

async function paneExists(paneId: string): Promise<boolean> {
  return (await listPanes()).some((pane) => pane.paneId === paneId);
}

async function onExitPrompt(paneId: string): Promise<boolean> {
  const pane = (await listPanes()).find((p) => p.paneId === paneId);
  return pane !== undefined && (await classifyPane(pane)) === "exit-prompt";
}

describe("reap: worktrees and branches (real git)", () => {
  test("a squash-merged branch's old, clean worktree goes, then the branch, audited with its full sha", async () => {
    const repo = await freshRepo();
    const worktree = join(repo.path, ".claude", "worktrees", "sq");
    await addWorktree(repo.path, worktree);
    await commit(worktree, "one.txt");
    const tip = await commit(worktree, "two.txt");
    await git(worktree, "push", "-q", "-u", "origin", "wt-sq");
    await squashMergeOnOrigin(repo, "wt-sq");
    await git(repo.path, "fetch", "-q", "--prune", "origin");
    await age(worktree);

    const report = await reap(repo);
    const [result] = report.repos;
    expect(result?.removedWorktrees).toEqual([{ path: worktree, branch: "wt-sq", why: "squash", idleDays: 10 }]);
    expect(result?.deletedBranches).toEqual([{ name: "wt-sq", sha: tip, why: "squash" }]);
    expect(await exists(worktree)).toBe(false);
    expect(await branchExists(repo, "wt-sq")).toBe(false);
    expect(lines.join("\n")).toContain(`deleted-branch repo="myrepo" branch="wt-sq" sha=${tip} reason=squash`);
    // The audit line is the recovery.
    await git(repo.path, "branch", "wt-sq", tip);
    expect(await branchExists(repo, "wt-sq")).toBe(true);
  });

  test("a sibling-layout worktree on an ancestor branch goes, and so does a merged branch nothing checks out", async () => {
    const repo = await freshRepo();
    const sibling = join(repo.fixture.root, "myrepo-pr7");
    await addWorktree(repo.path, sibling);
    await git(repo.path, "branch", "plain");
    await age(sibling);

    const [result] = (await reap(repo)).repos;
    expect(result?.removedWorktrees.map((w) => w.path)).toEqual([sibling]);
    expect(result?.deletedBranches.map((b) => b.name).toSorted()).toEqual(["plain", "wt-myrepo-pr7"]);
    expect(await exists(sibling)).toBe(false);
  });

  test("upstream gone with every patch upstream: a rebase-merge the tree check can't see once origin moved on", async () => {
    const repo = await freshRepo();
    await git(repo.path, "switch", "-q", "-c", "rebased");
    await commit(repo.path, "feature.txt");
    await git(repo.path, "push", "-q", "-u", "origin", "rebased");
    await git(repo.path, "switch", "-q", "main");
    // Origin takes the same patch, then edits the same file: merging the branch
    // now conflicts, so only the patch ids say it is in.
    fixtures += 1;
    const server = join(base, `server-${fixtures}`);
    await git(base, "clone", "-q", repo.fixture.barePath, server);
    // Something else lands first, so the picked commit is a new one, not the branch's own.
    await commit(server, "unrelated.txt");
    await git(server, "cherry-pick", "origin/rebased");
    await writeFile(join(server, "feature.txt"), "since edited\n");
    await git(server, "commit", "-q", "-am", "edit feature");
    await git(server, "push", "-q", "origin", "main", ":rebased");
    await git(repo.path, "fetch", "-q", "--prune", "origin");

    const [result] = (await reap(repo)).repos;
    expect(result?.deletedBranches.map((b) => [b.name, b.why])).toEqual([["rebased", "gone"]]);
  });

  test("a squash-merged branch whose lines origin has since edited again: the patch id finds the squash the tree check can't", async () => {
    const repo = await freshRepo();
    await git(repo.path, "switch", "-q", "-c", "sq-edited");
    await commit(repo.path, "one.txt");
    const tip = await commit(repo.path, "two.txt");
    await git(repo.path, "push", "-q", "-u", "origin", "sq-edited");
    await git(repo.path, "switch", "-q", "main");
    await squashMergeOnOrigin(repo, "sq-edited");
    await editOnOrigin(repo, "two.txt");
    await git(repo.path, "fetch", "-q", "--prune", "origin");

    const [result] = (await reap(repo)).repos;
    expect(result?.deletedBranches).toEqual([{ name: "sq-edited", sha: tip, why: "squash" }]);
    expect(result?.keptBranches).toEqual([]);
  });

  test("a branch stacked on a squash-merged one carries its parent's diff too, so it is kept, not mistaken for that squash", async () => {
    const repo = await freshRepo();
    await git(repo.path, "switch", "-q", "-c", "parent");
    await commit(repo.path, "parent.txt");
    await commit(repo.path, "parent-2.txt");
    await git(repo.path, "push", "-q", "-u", "origin", "parent");
    await git(repo.path, "switch", "-q", "-c", "child");
    await commit(repo.path, "child.txt");
    await git(repo.path, "push", "-q", "-u", "origin", "child");
    await git(repo.path, "switch", "-q", "main");
    await squashMergeOnOrigin(repo, "parent");
    await git(repo.path, "push", "-q", "origin", ":child");
    await editOnOrigin(repo, "parent.txt");
    await git(repo.path, "fetch", "-q", "--prune", "origin");

    const [result] = (await reap(repo)).repos;
    expect(result?.deletedBranches.map((b) => [b.name, b.why])).toEqual([["parent", "squash"]]);
    expect(result?.keptBranches).toEqual([{ name: "child", ahead: 3 }]);
  });

  test("a branch re-applying a change main reverted before it forked is new work, not that change landed", async () => {
    const repo = await freshRepo();
    const landed = await commit(repo.path, "relanded.txt");
    await git(repo.path, "revert", "--no-edit", landed);
    await git(repo.path, "push", "-q", "origin", "main");
    await git(repo.path, "switch", "-q", "-c", "reland");
    await commit(repo.path, "relanded.txt");
    await git(repo.path, "push", "-q", "-u", "origin", "reland");
    await git(repo.path, "switch", "-q", "main");
    await git(repo.path, "push", "-q", "origin", ":reland");
    await git(repo.path, "fetch", "-q", "--prune", "origin");

    const [result] = (await reap(repo)).repos;
    expect(result?.deletedBranches).toEqual([]);
    expect(result?.keptBranches).toEqual([{ name: "reland", ahead: 1 }]);
  });

  test("upstream gone but commits nowhere upstream: the branch is kept and reported, untouched", async () => {
    const repo = await freshRepo();
    await git(repo.path, "switch", "-q", "-c", "wip");
    await commit(repo.path, "pushed.txt");
    await git(repo.path, "push", "-q", "-u", "origin", "wip");
    const tip = await commit(repo.path, "unpushed.txt");
    await git(repo.path, "switch", "-q", "main");
    await git(repo.path, "push", "-q", "origin", ":wip");
    await git(repo.path, "fetch", "-q", "--prune", "origin");

    const [result] = (await reap(repo)).repos;
    expect(result?.keptBranches).toEqual([{ name: "wip", ahead: 2 }]);
    expect(result?.deletedBranches).toEqual([]);
    expect(await git(repo.path, "rev-parse", "wip")).toBe(tip);
  });

  test("old unmerged worktrees: pushed ones go, unpushed and detached ones are kept — and recorded", async () => {
    const repo = await freshRepo();
    const gone = join(repo.path, ".claude", "worktrees", "gone");
    const detached = join(repo.path, ".claude", "worktrees", "detached");
    const active = join(repo.path, ".claude", "worktrees", "active");
    const locked = join(repo.path, ".claude", "worktrees", "locked");
    const local = join(repo.path, ".claude", "worktrees", "local");
    const fresh = join(repo.path, ".claude", "worktrees", "fresh");
    await addWorktree(repo.path, local);
    const localTip = await commit(local, "local.txt");
    await addWorktree(repo.path, fresh);
    await commit(fresh, "fresh.txt");
    await addWorktree(repo.path, gone);
    await commit(gone, "pushed.txt");
    await git(gone, "push", "-q", "-u", "origin", "wt-gone");
    await commit(gone, "unpushed.txt");
    await git(repo.path, "push", "-q", "origin", ":wt-gone");
    await git(repo.path, "worktree", "add", "-q", "--detach", detached);
    await commit(detached, "loose.txt");
    await addWorktree(repo.path, active);
    await commit(active, "wip.txt");
    await git(active, "push", "-q", "-u", "origin", "wt-active");
    await addWorktree(repo.path, locked);
    await commit(locked, "held.txt");
    await git(locked, "push", "-q", "-u", "origin", "wt-locked");
    await commit(locked, "held-unpushed.txt");
    await git(repo.path, "push", "-q", "origin", ":wt-locked");
    await git(repo.path, "worktree", "lock", locked);
    await git(repo.path, "fetch", "-q", "--prune", "origin");
    for (const worktree of [gone, detached, active, locked, local]) {
      // oxlint-disable-next-line no-await-in-loop
      await age(worktree);
    }

    const preview = formatReport(await reap(repo, { dryRun: true })).join("\n");
    // Origin here is a local path, not GitHub: what it lacks exists only in the worktree, so these fail rather than go unchecked.
    expect(preview).toContain(
      `kept worktree      ${gone}   wt-gone   upstream gone, 2 commits not on the default branch`,
    );
    expect(preview).toContain(
      `kept worktree      ${local}   wt-local   never pushed, 1 commit not on the default branch`,
    );
    expect(preview).toContain(`kept worktree      ${detached}   detached, 1 commit not on the default branch`);
    expect(preview).toContain(
      `kept worktree      ${fresh}   wt-fresh   never pushed, 1 commit not on the default branch`,
    );
    expect(preview).toContain(`would remove worktree ${active}   wt-active (origin), idle 10d`);
    expect(preview).toContain("4 kept worktrees · 0 active");
    expect(await exists(active)).toBe(true);
    expect(await readReapRefusals(repo.refusals)).toBeNull();

    const report = await reap(repo);
    const [result] = report.repos;
    // `git worktree list` order is the filesystem's, not ours.
    const byPath = <T extends { readonly path: string }>(rows: readonly T[] | undefined): T[] =>
      (rows ?? []).toSorted((a, b) => a.path.localeCompare(b.path));
    expect(byPath(result?.keptWorktrees)).toEqual(
      byPath([
        { path: detached, branch: null, why: "detached", ahead: 1 },
        { path: fresh, branch: "wt-fresh", why: "never-pushed", ahead: 1 },
        { path: gone, branch: "wt-gone", why: "upstream-gone", ahead: 2 },
        { path: local, branch: "wt-local", why: "never-pushed", ahead: 1 },
      ]),
    );
    expect(result?.unevaluated).toEqual([]);
    expect(result?.locked).toEqual([{ path: locked, branch: "wt-locked" }]);
    expect(result?.active).toBe(0);
    expect(result?.removedWorktrees).toEqual([{ path: active, branch: "wt-active", why: "origin", idleDays: 10 }]);
    expect(await exists(active)).toBe(false);
    // The branch stays for the merged-branch sweep, as it would for a continuation to find.
    expect(await branchExists(repo, "wt-active")).toBe(true);
    expect(result?.keptBranches).toEqual([]);
    expect(await git(repo.path, "rev-parse", "refs/heads/wt-local")).toBe(localTip);
    for (const worktree of [gone, detached, locked, local, fresh]) {
      // oxlint-disable-next-line no-await-in-loop
      expect(await exists(worktree)).toBe(true);
    }

    const refusals = await readReapRefusals(repo.refusals);
    expect(byPath(refusals?.worktrees)).toEqual(
      byPath([
        { repo: "myrepo", path: detached, branch: null, why: "unpushed", detail: "detached" },
        { repo: "myrepo", path: fresh, branch: "wt-fresh", why: "unpushed", detail: "never-pushed" },
        { repo: "myrepo", path: gone, branch: "wt-gone", why: "unpushed", detail: "upstream-gone" },
        { repo: "myrepo", path: local, branch: "wt-local", why: "unpushed", detail: "never-pushed" },
        { repo: "myrepo", path: locked, branch: "wt-locked", why: "locked" },
      ]),
    );
  });

  test("a pushed worktree origin can't be asked about is unchecked, kept, and not failed", async () => {
    const repo = await freshRepo();
    const worktree = join(repo.path, ".claude", "worktrees", "offline");
    await addWorktree(repo.path, worktree);
    await commit(worktree, "work.txt");
    await git(worktree, "push", "-q", "-u", "origin", "wt-offline");
    await git(repo.path, "remote", "set-url", "origin", join(base, "no-such-origin.git"));
    await age(worktree);

    const [result] = (await reap(repo)).repos;
    expect(result?.unevaluated).toEqual([{ path: worktree, branch: "wt-offline", why: "remote" }]);
    expect(result?.keptWorktrees).toEqual([]);
    expect(await exists(worktree)).toBe(true);
  });

  test("a dirty worktree is reported and left, whatever showUntrackedFiles says; ignored files alone don't make one dirty", async () => {
    const repo = await freshRepo();
    const dirty = join(repo.path, ".claude", "worktrees", "dirty");
    const ignored = join(repo.path, ".claude", "worktrees", "ignored");
    await addWorktree(repo.path, dirty);
    await addWorktree(repo.path, ignored);
    await appendFile(join(repo.path, ".git", "info", "exclude"), ".env\n");
    // Hides the untracked file from a bare status — `git worktree remove`'s own check included.
    await git(repo.path, "config", "status.showUntrackedFiles", "no");
    await writeFile(join(dirty, "notes.txt"), "half done\n");
    await writeFile(join(ignored, ".env"), "SECRET=copied-from-main\n");
    await age(dirty);
    await age(ignored);

    const [result] = (await reap(repo)).repos;
    expect(result?.dirty).toEqual([{ path: dirty, branch: "wt-dirty", changes: 1 }]);
    expect(await exists(dirty)).toBe(true);
    expect(result?.removedWorktrees.map((w) => w.path)).toEqual([ignored]);
    expect(await exists(ignored)).toBe(false);
  });

  test("a removal is audited with the way the rule passed it; a stopped run keeps the refusals of the repos it never reached", async () => {
    const repo = await freshRepo();
    const pushed = join(repo.path, ".claude", "worktrees", "pushed");
    const dirty = join(repo.path, ".claude", "worktrees", "dirty");
    await addWorktree(repo.path, pushed);
    await commit(pushed, "work.txt");
    await git(pushed, "push", "-q", "-u", "origin", "wt-pushed");
    await addWorktree(repo.path, dirty);
    await writeFile(join(dirty, "notes.txt"), "half done\n");
    await age(pushed);
    await age(dirty);

    lines.length = 0;
    await reap(repo);
    expect(lines.some((line) => line.includes("removed-worktree ") && line.endsWith(" reason=origin"))).toBe(true);
    const before = await readReapRefusals(repo.refusals);
    expect(before?.worktrees).toEqual([{ repo: "myrepo", path: dirty, branch: "wt-dirty", why: "dirty", detail: "1" }]);

    const stopped = (await reap(repo, { signal: AbortSignal.abort() })).repos;
    expect(stopped[0]?.skipped).toBeDefined();
    expect((await readReapRefusals(repo.refusals))?.worktrees).toEqual(before?.worktrees);
  });

  test("a worktree younger than the age gate is kept — and a fresh Claude transcript makes an old one young", async () => {
    const repo = await freshRepo();
    const recent = join(repo.path, ".claude", "worktrees", "recent");
    const talkedTo = join(repo.path, ".claude", "worktrees", "talked");
    await addWorktree(repo.path, recent);
    await addWorktree(repo.path, talkedTo);
    await age(talkedTo);
    // A session in an editor, invisible to tmux, still writes here.
    await mkdir(transcriptDir(talkedTo), { recursive: true });
    await writeFile(join(transcriptDir(talkedTo), "session.jsonl"), "{}\n");

    const [result] = (await reap(repo)).repos;
    expect(result?.young).toBe(2);
    expect(result?.removedWorktrees).toEqual([]);
    expect(await exists(recent)).toBe(true);
    expect(await exists(talkedTo)).toBe(true);
  });

  test("a worktree with a tmux pane inside it is in use, whoever's pane it is", async () => {
    const repo = await freshRepo();
    const worktree = join(repo.path, ".claude", "worktrees", "busy");
    await addWorktree(repo.path, worktree);
    await mkdir(join(worktree, "src"));
    await age(worktree);
    const paneId = await openWindow("sleep 120", join(worktree, "src"));
    // tmux prints the id once forked, before the child has chdir'd; under load the first listing can still show the server's cwd.
    await pollUntil(
      async () =>
        (await listPanes()).some((pane) => pane.paneId === paneId && pane.path.endsWith("/worktrees/busy/src")),
      "pane in the worktree",
    );

    const [result] = (await reap(repo)).repos;
    expect(result?.inUse).toEqual([worktree]);
    expect(await exists(worktree)).toBe(true);
    await tmuxOk(["kill-pane", "-t", paneId]);
  });

  test("the default branch and whatever is checked out are never candidates; a locked worktree is reported", async () => {
    const repo = await freshRepo();
    const locked = join(repo.path, ".claude", "worktrees", "locked");
    await addWorktree(repo.path, locked);
    await git(repo.path, "worktree", "lock", locked);
    await age(locked);

    const [result] = (await reap(repo)).repos;
    expect(result?.locked).toEqual([{ path: locked, branch: "wt-locked" }]);
    expect(result?.deletedBranches).toEqual([]);
    expect(await branchExists(repo, "main")).toBe(true);
    expect(await branchExists(repo, "wt-locked")).toBe(true);
  });

  test("a worktree whose directory is gone is pruned, and its branch freed in the same pass", async () => {
    const repo = await freshRepo();
    const gone = join(repo.path, ".claude", "worktrees", "gone");
    await addWorktree(repo.path, gone);
    await rm(gone, { recursive: true, force: true });

    const [result] = (await reap(repo)).repos;
    expect(result?.pruned).toEqual([gone]);
    expect(result?.deletedBranches.map((b) => b.name)).toEqual(["wt-gone"]);
    expect(await git(repo.path, "worktree", "list", "--porcelain")).not.toContain(gone);
  });

  test("a dry run changes nothing and records nothing, and says what it would do", async () => {
    const repo = await freshRepo();
    const worktree = join(repo.path, ".claude", "worktrees", "preview");
    await addWorktree(repo.path, worktree);
    await git(repo.path, "branch", "merged-already");
    await age(worktree);
    await ageFetch(repo);
    const snapshot = async (): Promise<string> =>
      [
        await git(repo.path, "for-each-ref"),
        await git(repo.path, "worktree", "list", "--porcelain"),
        (await listPanes()).map((pane) => pane.paneId).join(","),
      ].join("\n---\n");
    const before = await snapshot();

    const report = await reap(repo, { dryRun: true });
    expect(await snapshot()).toBe(before);
    expect(lines).toEqual([]);
    expect(report.repos[0]?.removedWorktrees.map((w) => w.path)).toEqual([worktree]);
    const printed = formatReport(report).join("\n");
    expect(printed).toContain("would remove worktree");
    expect(printed).toContain("would delete branch");
  });

  test("prunes only when its own last prune is a day old, and then drops what origin deleted", async () => {
    const repo = await freshRepo();
    await git(repo.path, "push", "-q", "origin", "main:elsewhere");
    await git(repo.path, "fetch", "-q", "origin");
    // On origin itself: a push of the deletion would drop the clone's tracking ref too.
    await git(repo.fixture.barePath, "update-ref", "-d", "refs/heads/elsewhere");

    expect((await reap(repo)).repos[0]?.fetch).toEqual({ kind: "fresh" });
    expect(await gitOk(repo.path, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/elsewhere")).toBe(true);

    await ageFetch(repo);
    // What every worktree spawn does: a one-branch fetch, a fresh FETCH_HEAD, nothing pruned.
    // It must not pass for the prune it isn't.
    await git(repo.path, "fetch", "-q", "origin", "+refs/heads/main:refs/remotes/origin/main");
    expect((await reap(repo)).repos[0]?.fetch).toEqual({ kind: "fetched" });
    expect(await gitOk(repo.path, "rev-parse", "--verify", "--quiet", "refs/remotes/origin/elsewhere")).toBe(false);

    // and the prune it ran is logged, so the next run within the day leaves the network alone
    expect((await reap(repo)).repos[0]?.fetch).toEqual({ kind: "fresh" });
  });

  test("a missing or corrupt prune log reads as never pruned, and the run rewrites it", async () => {
    const repo = await freshRepo();
    await writeFile(repo.pruneLog, "{ not json");
    expect((await reap(repo)).repos[0]?.fetch).toEqual({ kind: "fetched" });
    expect((await reap(repo)).repos[0]?.fetch).toEqual({ kind: "fresh" });

    // in a state dir that doesn't exist yet, too
    const absent = { pruneLogPath: join(base, `absent-${fixtures}`, "reap-fetch.json") };
    expect((await reap(repo, absent)).repos[0]?.fetch).toEqual({ kind: "fetched" });
    expect((await reap(repo, absent)).repos[0]?.fetch).toEqual({ kind: "fresh" });
  });

  test("an origin that wants credentials fails the fetch fast instead of hanging on a prompt", async () => {
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => new Response("auth required", { status: 401, headers: { "WWW-Authenticate": 'Basic realm="x"' } }),
    });
    try {
      const repo = await freshRepo();
      await git(repo.path, "remote", "set-url", "origin", `http://127.0.0.1:${server.port}/repo.git`);
      await ageFetch(repo);
      const started = Date.now();
      const fetch = (await reap(repo)).repos[0]?.fetch;
      expect(fetch?.kind).toBe("failed");
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      await server.stop(true);
    }
  });
});

describe("reap: séance windows (real tmux, stub claude)", () => {
  test("a séance claude on the exit prompt is answered with Keep and its window closes; a hand-started one is left", async () => {
    const repo = await freshRepo();
    const ours = await openWindow(`exec ${stub.exitPrompt} --remote-control`);
    const handStarted = await openWindow("bash --noprofile --norc -i");
    await tmuxOk(["send-keys", "-t", handStarted, "-l", stub.exitPrompt]);
    await tmuxOk(["send-keys", "-t", handStarted, "Enter"]);
    // Each pane on its own dialog before the reap: the two stubs boot
    // independently, so one being ready says nothing about the other.
    await pollUntil(() => onExitPrompt(ours), "séance claude on its exit prompt");
    await pollUntil(() => onExitPrompt(handStarted), "hand-started claude on its exit prompt");

    const report = await reap(repo);
    expect(report.closedPanes.map((pane) => [pane.paneId, pane.why])).toContainEqual([ours, "exit-prompt"]);
    expect(await paneExists(ours)).toBe(false);
    expect(lines.join("\n")).toContain(`closed-pane pane=${ours}`);
    expect(await paneExists(handStarted)).toBe(true);
    expect(report.openPanes.map((pane) => pane.paneId)).not.toContain(handStarted);
    await tmuxOk(["kill-pane", "-t", handStarted]);
  });

  test(
    "a dead séance pane is closed once it has been dead long enough; a live one is reported with its id",
    async () => {
      const repo = await freshRepo();
      const dead = await openWindow(`tmux wait-for reap-dead; exec ${stub.failing} --remote-control`);
      await tmuxOk(["set-option", "-w", "-t", dead, "remain-on-exit", "on"]);
      await tmuxOk(["wait-for", "-S", "reap-dead"]);
      await untilDeathStamped(dead);
      const live = await openWindow(`exec ${stub.ok} --remote-control`);
      await pollUntil(async () => (await listPanes()).some((p) => p.paneId === live && p.titled), "live pane to title");

      const report = await reap(repo);
      expect(report.closedPanes).toContainEqual(expect.objectContaining({ paneId: dead, why: "dead" }));
      expect(await paneExists(dead)).toBe(false);
      expect(report.openPanes).toContainEqual(expect.objectContaining({ paneId: live, state: "live" }));
      expect(formatReport(report).join("\n")).toContain(`seance despawn ${live}`);
      await tmuxOk(["kill-pane", "-t", live]);
    },
    DEATH_STAMP_TEST_TIMEOUT_MS,
  );

  test(
    "a dead registered task pane holding an exit status is left open without a harvest; with one it is noted, closed and audited as harvest",
    async () => {
      const repo = await freshRepo();
      const dead = await openWindow(`tmux wait-for reap-owes; exec ${stub.failing} --remote-control`);
      await tmuxOk(["set-option", "-w", "-t", dead, "remain-on-exit", "on"]);
      await tmuxOk(["set-option", "-p", "-t", dead, TASK_OPTION, "t-owes"]);
      await tmuxOk(["select-pane", "-t", dead, "-T", "claude session"]);
      await tmuxOk(["wait-for", "-S", "reap-owes"]);
      await untilDeathStamped(dead);

      const bare = await reap(repo);
      expect(bare.closedPanes.map((pane) => pane.paneId)).not.toContain(dead);
      expect(bare.openPanes).toContainEqual(expect.objectContaining({ paneId: dead, state: "dead" }));
      expect(await paneExists(dead)).toBe(true);

      const ledger = LaunchLedger.memory();
      await ledger.record("t-owes");
      const audited: string[] = [];
      const tasks = new EndedTasks(
        ledger,
        Date.now,
        tmuxHarvestPanes(reapAudit("harvest", (line) => void audited.push(line))),
      );
      await reap(repo, { harvest: () => tasks.harvestExits() });
      expect(ledger.progress()).toEqual([expect.objectContaining({ taskId: "t-owes", exit: 2 })]);
      expect(await paneExists(dead)).toBe(false);
      expect(audited).toEqual([expect.stringContaining(`audit reap origin=harvest closed-pane pane=${dead} `)]);
    },
    DEATH_STAMP_TEST_TIMEOUT_MS,
  );

  test(
    "harvest's close of a dead task pane ends what its session left running, audited under harvest",
    async () => {
      const pidFile = join(base, "harvest-leftover");
      // The running bun, so its first exec is no timed one and macOS's `ps -E` reads its environment.
      const server = `nohup ${shq(process.execPath)} -e 'await Bun.sleep(600000)' >/dev/null 2>&1 & echo $! > ${shq(pidFile)}`;
      const dead = await openWindow(
        `export ${LINEAGE_ENV}=${newLineage()}; ${server}; tmux wait-for reap-left; exec ${stub.failing} --remote-control`,
      );
      await tmuxOk(["set-option", "-w", "-t", dead, "remain-on-exit", "on"]);
      await tmuxOk(["set-option", "-p", "-t", dead, TASK_OPTION, "t-left"]);
      await tmuxOk(["select-pane", "-t", dead, "-T", "claude session"]);
      await tmuxOk(["wait-for", "-S", "reap-left"]);
      await untilDeathStamped(dead);
      await pollUntil(
        async () =>
          (
            await Bun.file(pidFile)
              .text()
              .catch(() => "")
          ).trim() !== "",
        "leftover pid",
      );
      const leftover = Number((await Bun.file(pidFile).text()).trim());
      // Its session is over but nothing closed it yet: the dead pane still holds its exit, and the process runs on.
      expect(alive(leftover)).toBe(true);

      const ledger = LaunchLedger.memory();
      await ledger.record("t-left");
      const audited: string[] = [];
      const tasks = new EndedTasks(
        ledger,
        Date.now,
        tmuxHarvestPanes(reapAudit("harvest", (line) => void audited.push(line))),
      );
      await tasks.harvestExits();
      expect(await paneExists(dead)).toBe(false);
      await pollUntil(() => !alive(leftover), `leftover ${leftover} to end`);
      expect(audited).toContainEqual(
        expect.stringMatching(/^audit reap origin=harvest ended-processes processes=1 sigkill=0 reasons=lineage:1$/u),
      );
    },
    DEATH_STAMP_TEST_TIMEOUT_MS,
  );

  test(
    "a dead task pane that is harvest's is left even with closing; an untitled one is closed with closing called first, and left without it",
    async () => {
      const repo = await freshRepo();
      const titled = await openWindow(`tmux wait-for reap-t; exec ${stub.failing} --remote-control`);
      const untitled = await openWindow(`tmux wait-for reap-u; exec ${stub.failing} --remote-control`);
      for (const [pane, id] of [
        [titled, "t-titled"],
        [untitled, "t-untitled"],
      ] as const) {
        // oxlint-disable-next-line no-await-in-loop -- tmux calls for one pane, in order
        await tmuxOk(["set-option", "-w", "-t", pane, "remain-on-exit", "on"]);
        // oxlint-disable-next-line no-await-in-loop
        await tmuxOk(["set-option", "-p", "-t", pane, TASK_OPTION, id]);
      }
      await tmuxOk(["select-pane", "-t", titled, "-T", "claude session"]);
      await tmuxOk(["wait-for", "-S", "reap-t"]);
      await tmuxOk(["wait-for", "-S", "reap-u"]);
      await untilDeathStamped(titled);
      await untilDeathStamped(untitled);

      // The CLI's reap passes no closing: it cannot note that it closed a task pane, so it leaves both.
      await reap(repo);
      expect(await paneExists(titled)).toBe(true);
      expect(await paneExists(untitled)).toBe(true);

      const events: string[] = [];
      const closing = (taskId: string): Promise<void> => {
        events.push(`closing ${taskId}`);
        return paneExists(untitled).then((here) => void events.push(`untitled exists ${here}`));
      };
      await reap(repo, { closing });
      expect(events).toEqual(["closing t-untitled", "untitled exists true"]);
      expect(await paneExists(titled)).toBe(true);
      expect(await paneExists(untitled)).toBe(false);
      await tmuxOk(["kill-pane", "-t", titled]);
    },
    DEATH_STAMP_TEST_TIMEOUT_MS,
  );
});

describe("reap: a session's scratchpad worktrees", () => {
  const HOUR = 3_600_000;
  /** Files are written now, so a run this much later finds them this old: no mtime needs faking. */
  const later = (hours: number): number => Date.now() + hours * HOUR;

  interface Scratch {
    readonly repo: Repo;
    readonly root: string;
    readonly worktree: string;
    readonly run: (overrides?: Partial<ReapOptions>) => Promise<ReapReport>;
  }

  /** A detached worktree at origin's main in a scratchpad, holding ignored build output, as a session's PR review leaves it. */
  async function scratchpadWorktree(owner = "s/674392568573"): Promise<Scratch> {
    const repo = await freshRepo();
    await writeFile(join(repo.path, ".gitignore"), "build/\n");
    await git(repo.path, "add", ".gitignore");
    await git(repo.path, "commit", "-q", "-m", "ignore build");
    await git(repo.path, "push", "-q", "origin", "main");
    const root = join(await realpath(base), `claude-${fixtures}`);
    const worktree = join(root, owner, "scratchpad", "n401");
    await git(repo.path, "worktree", "add", "-q", "--detach", worktree, "origin/main");
    await mkdir(join(worktree, "build", "obj"), { recursive: true });
    await writeFile(join(worktree, "build", "obj", "a.o"), "object");
    const run = (overrides: Partial<ReapOptions> = {}): Promise<ReapReport> =>
      reap(repo, {
        scratchpadMinAgeMs: 6 * HOUR,
        scratchpadRoots: [root],
        openPaths: () => Promise.resolve(new Map()),
        now: later(7),
        ...overrides,
      });
    return { repo, root, worktree, run };
  }

  test("a clean, merged, detached one goes after hours, ignored build output and all, while its session's pane runs beside it", async () => {
    const { root, worktree, run } = await scratchpadWorktree();
    // The session's pane sits in the scratchpad's root, not in the worktree.
    const paneId = await openWindow("sleep 600", join(root, "s/674392568573/scratchpad"));
    const report = await run();
    await tmuxOk(["kill-pane", "-t", paneId]);
    expect(report.repos[0]?.removedWorktrees).toEqual([{ path: worktree, branch: null, why: "ancestor", idleDays: 0 }]);
    expect(await Bun.file(join(worktree, "build", "obj", "a.o")).exists()).toBe(false);
    expect(lines.join("\n")).toContain(`removed-worktree repo="myrepo" path="${worktree}" branch="(detached)"`);
  });

  test("the older per-project layout counts; the same worktree outside a scratchpad waits out the ordinary gate", async () => {
    const old = await scratchpadWorktree("-home-me-repo/3e9444d2-dace-43c7-8a29-2225f2a17d37");
    expect((await old.run()).repos[0]?.removedWorktrees.map((w) => w.path)).toEqual([old.worktree]);

    const elsewhere = await scratchpadWorktree();
    const report = await elsewhere.run({ scratchpadRoots: [] });
    expect(report.repos[0]?.removedWorktrees).toEqual([]);
    expect(report.repos[0]?.young).toBe(1);
    expect(await exists(elsewhere.worktree)).toBe(true);
  });

  test("a dry run names it and removes nothing", async () => {
    const { worktree, run } = await scratchpadWorktree();
    expect((await run({ dryRun: true })).repos[0]?.removedWorktrees.map((w) => w.path)).toEqual([worktree]);
    expect(await exists(worktree)).toBe(true);
  });

  test("kept: written to inside the gate, only in ignored output git's own files say nothing of", async () => {
    const { worktree, run } = await scratchpadWorktree();
    const written = new Date(later(5));
    await utimes(join(worktree, "build", "obj", "a.o"), written, written);
    const [result] = (await run()).repos;
    expect(result?.removedWorktrees).toEqual([]);
    expect(result?.young).toBe(1);
    expect(await exists(worktree)).toBe(true);
    // The ordinary gate reads the tree here too: a long measurement is not idle after a week of git silence.
    const week = new Date(later(24 * 8));
    await utimes(join(worktree, "build", "obj", "a.o"), week, week);
    expect((await run({ scratchpadMinAgeMs: WEEK, now: later(24 * 9) })).repos[0]?.removedWorktrees).toEqual([]);
  });

  test("kept: a process has a file open in it; git's fsmonitor daemon doing so is no use", async () => {
    const { worktree, run } = await scratchpadWorktree();
    const openPaths = (): Promise<ReadonlyMap<number, readonly string[]>> =>
      Promise.resolve(new Map([[41, [join(worktree, "build")]]]));
    const report = await run({ openPaths });
    expect(report.repos[0]?.busy).toEqual([worktree]);
    expect(formatReport(report).join("\n")).toContain("a process has it open");
    expect(await exists(worktree)).toBe(true);

    const fsmonitor: FsmonitorSeams = {
      list: () => Promise.resolve([{ pid: 41, rssKb: 1, worktree }]),
      stop: () => Promise.resolve(true),
      signal: () => true,
    };
    expect((await run({ openPaths, fsmonitor })).repos[0]?.removedWorktrees.map((w) => w.path)).toEqual([worktree]);
  });

  test("kept: a real process working in it, found through the host's own table", async () => {
    const { worktree, run } = await scratchpadWorktree();
    const child = Bun.spawn(["sleep", "600"], { cwd: join(worktree, "build") });
    try {
      expect((await run({ openPaths: platformOpenPaths })).repos[0]?.busy).toEqual([worktree]);
    } finally {
      child.kill();
      await child.exited;
    }
    expect(await exists(worktree)).toBe(true);
  });

  test("kept and reported unchecked: what is open could not be read", async () => {
    const { repo, worktree, run } = await scratchpadWorktree();
    const report = await run({ openPaths: () => Promise.resolve(null) });
    expect(report.repos[0]?.unevaluated).toEqual([{ path: worktree, branch: null, why: "use" }]);
    expect((await readReapRefusals(repo.refusals))?.worktrees[0]).toMatchObject({ why: "unevaluated", detail: "use" });
    expect(await exists(worktree)).toBe(true);
  });

  test("kept: dirty, locked, or a tmux pane inside", async () => {
    const dirty = await scratchpadWorktree();
    await writeFile(join(dirty.worktree, "notes.md"), "untracked");
    expect((await dirty.run()).repos[0]?.dirty.map((w) => w.path)).toEqual([dirty.worktree]);

    const locked = await scratchpadWorktree();
    await git(locked.repo.path, "worktree", "lock", locked.worktree);
    expect((await locked.run()).repos[0]?.locked.map((w) => w.path)).toEqual([locked.worktree]);

    const paned = await scratchpadWorktree();
    const paneId = await openWindow("sleep 600", paned.worktree);
    await pollUntil(
      async () => (await listPanes()).some((pane) => pane.paneId === paneId && pane.path.endsWith("/scratchpad/n401")),
      "pane in the worktree",
    );
    expect((await paned.run()).repos[0]?.inUse).toEqual([paned.worktree]);
    await tmuxOk(["kill-pane", "-t", paneId]);
    for (const { worktree } of [dirty, locked, paned]) {
      // oxlint-disable-next-line no-await-in-loop
      expect(await exists(worktree)).toBe(true);
    }
  });

  test("kept: a detached commit nowhere else, and a pushed but unmerged branch until the ordinary gate", async () => {
    const detached = await scratchpadWorktree();
    await commit(detached.worktree, "wip.txt");
    expect((await detached.run({ now: later(24 * 9) })).repos[0]?.keptWorktrees[0]).toMatchObject({ why: "detached" });
    expect(await exists(detached.worktree)).toBe(true);

    const pushed = await scratchpadWorktree();
    await git(pushed.worktree, "switch", "-q", "-c", "open-pr");
    await commit(pushed.worktree, "wip.txt");
    await git(pushed.worktree, "push", "-q", "-u", "origin", "open-pr");
    const [early] = (await pushed.run()).repos;
    expect(early?.removedWorktrees).toEqual([]);
    expect(early?.active).toBe(1);
    const [late] = (await pushed.run({ now: later(24 * 9) })).repos;
    expect(late?.removedWorktrees.map((w) => w.why)).toEqual(["origin"]);
    expect(await branchExists(pushed.repo, "open-pr")).toBe(true);
  });

  test("kept: HEAD moved between the judging and the removal", async () => {
    const { worktree, run } = await scratchpadWorktree();
    const openPaths = async (): Promise<ReadonlyMap<number, readonly string[]>> => {
      await commit(worktree, "late.txt");
      return new Map();
    };
    expect((await run({ openPaths })).repos[0]?.removedWorktrees).toEqual([]);
    expect(await Bun.file(join(worktree, "late.txt")).exists()).toBe(true);
  });

  test("kept: another worktree sits in a directory it ignores", async () => {
    const { repo, worktree, run } = await scratchpadWorktree();
    const nested = join(worktree, "build", "nested");
    await git(repo.path, "worktree", "add", "-q", "--detach", nested, "origin/main");
    await writeFile(join(nested, "wip.txt"), "uncommitted");
    expect((await run()).repos[0]?.busy).toEqual([worktree]);
    expect(await exists(nested)).toBe(true);
  });
});

describe("withReapLock", () => {
  test("callers racing in one process each run or are refused busy, never crash on a shared staged file", async () => {
    const path = join(base, "locks-race", "reap.lock");
    const settled = await Promise.allSettled(
      Array.from({ length: 12 }, () =>
        withReapLock(
          () =>
            new Promise<string>((r) => {
              setTimeout(() => r("ran"), 5);
            }),
          path,
        ),
      ),
    );
    for (const result of settled) {
      if (result.status === "fulfilled") expect(result.value).toBe("ran");
      else expect(result.reason).toBeInstanceOf(ReapBusy);
    }
    expect(settled.some((r) => r.status === "fulfilled")).toBe(true);
    expect(await Bun.file(path).exists()).toBe(false);
  });

  test("one reap at a time; a crashed run's lock is taken over", async () => {
    const path = join(base, "locks", "reap.lock");
    const running = Promise.withResolvers<void>();
    const held = withReapLock(() => running.promise, path);
    await pollUntil(() => Bun.file(path).exists(), "lock file");
    const busy = await withReapLock(() => Promise.resolve(), path).catch((err: unknown) => err);
    expect(busy).toBeInstanceOf(ReapBusy);
    running.resolve();
    await held;

    // A pid no process holds: what a killed run leaves behind.
    await writeFile(path, "2147483646");
    expect(await withReapLock(() => Promise.resolve("ran"), path)).toBe("ran");
    expect(await Bun.file(path).exists()).toBe(false);
  });
});

describe("reap: fsmonitor daemons (injected — Linux git ships no daemon)", () => {
  const HOUR = 60 * 60 * 1000;

  interface FakeMonitors {
    readonly seams: FsmonitorSeams;
    /** Each stop, and whether its directory was still on disk when asked. */
    readonly stops: { readonly path: string; readonly existed: boolean }[];
    readonly signalled: number[];
  }

  function fakeMonitors(daemons: readonly FsmonitorDaemon[], stopAnswers = true): FakeMonitors {
    const stops: { path: string; existed: boolean }[] = [];
    const signalled: number[] = [];
    return {
      stops,
      signalled,
      seams: {
        list: () => Promise.resolve(daemons),
        stop: async (path) => {
          stops.push({ path, existed: await Bun.file(join(path, ".git")).exists() });
          return stopAnswers;
        },
        signal: (pid) => {
          signalled.push(pid);
          return true;
        },
      },
    };
  }

  interface Fleet {
    readonly repo: Repo;
    readonly removable: string;
    readonly young: string;
    readonly paned: string;
    readonly scratch: string;
    readonly gone: string;
    readonly paneId: string;
    readonly daemons: readonly FsmonitorDaemon[];
  }

  /**
   * One daemon per case, by pid: 11 a merged, old worktree reap removes; 12 a
   * worktree too young to remove; 13 the main clone; 14 a worktree with a tmux
   * pane inside; 15 a scratchpad left with only `.claude`; 16 a directory gone;
   * 17 unmapped.
   */
  async function fleet(): Promise<Fleet> {
    const repo = await freshRepo();
    const removable = join(repo.path, ".claude", "worktrees", "done");
    const young = join(repo.path, ".claude", "worktrees", "busy");
    const paned = join(repo.path, ".claude", "worktrees", "paned");
    const scratch = join(base, `scratch-${fixtures}`);
    const gone = join(base, `gone-${fixtures}`);
    await addWorktree(repo.path, removable);
    await addWorktree(repo.path, young);
    await addWorktree(repo.path, paned);
    await age(removable);
    await mkdir(join(scratch, ".claude"), { recursive: true });
    const paneId = await openWindow("sleep 600", paned);
    await pollUntil(
      async () => (await listPanes()).some((pane) => pane.paneId === paneId && pane.path.endsWith("/worktrees/paned")),
      "pane in the worktree",
    );
    const daemons = [
      { pid: 11, rssKb: 5120, worktree: removable },
      { pid: 12, rssKb: 5120, worktree: young },
      { pid: 13, rssKb: 5120, worktree: repo.path },
      { pid: 14, rssKb: 5120, worktree: paned },
      { pid: 15, rssKb: 3072, worktree: scratch },
      { pid: 16, rssKb: 1024, worktree: gone },
      { pid: 17, rssKb: 5120, worktree: null },
    ];
    return { repo, removable, young, paned, scratch, gone, paneId, daemons };
  }

  function byPid(report: ReapReport): readonly (readonly [number | null, string, string])[] {
    return report.monitors.stopped
      .map((m) => [m.pid, m.how, m.why] as const)
      .toSorted((a, b) => (a[0] ?? 0) - (b[0] ?? 0));
  }

  test("stops a removed worktree's daemon first, then ones on no repo or a gone directory; recent and paned ones run on", async () => {
    const { repo, removable, scratch, paneId, daemons } = await fleet();
    const fake = fakeMonitors(daemons);

    const report = await reap(repo, { fsmonitor: fake.seams, monitorIdleMs: 10 * DAY_MS });
    await tmuxOk(["kill-pane", "-t", paneId]);
    expect(report.repos[0]?.removedWorktrees.map((w) => w.path)).toEqual([removable]);
    expect(fake.stops).toEqual([{ path: removable, existed: true }]);
    expect(fake.signalled.toSorted()).toEqual([15, 16]);
    expect(byPid(report)).toEqual([
      [11, "stop", "removed"],
      [15, "signal", "no-repo"],
      [16, "signal", "gone"],
    ]);
    expect(report.monitors.kept).toEqual({ inUse: 1, recent: 2, unreadable: 0, unmapped: 1 });
    expect(lines).toContain(
      `audit reap origin=cli stopped-fsmonitor path="${removable}" pid=11 how=stop reason=removed`,
    );
    expect(lines).toContain(
      `audit reap origin=cli stopped-fsmonitor path="${scratch}" pid=15 how=signal reason=no-repo`,
    );
    expect(lines.at(-1)).toContain("monitors=3");
    const printed = formatReport(report).join("\n");
    expect(printed).toContain("stopped 3 fsmonitor daemons (9.0 MB)");
    // Every daemon listed is accounted for: three stopped, four left running.
    expect(printed).toContain(
      "4 daemons: 1 with a tmux pane inside, 2 used in the last 240h, 1 whose directory lsof didn't say",
    );
  });

  test("an idle repo's daemon is asked to stop, and signalled when the ask fails; a pane inside still keeps one", async () => {
    const { repo, young, paneId, daemons } = await fleet();
    const fake = fakeMonitors(daemons, false);

    // A day on: past the hour for every repo, short of the week a worktree needs.
    const report = await reap(repo, { fsmonitor: fake.seams, monitorIdleMs: HOUR, now: Date.now() + DAY_MS });
    await tmuxOk(["kill-pane", "-t", paneId]);
    expect(fake.stops.map((stop) => stop.path).toSorted()).toEqual(
      [join(repo.path, ".claude", "worktrees", "done"), young, repo.path].toSorted(),
    );
    expect(byPid(report)).toEqual([
      [11, "signal", "gone"],
      [12, "signal", "idle"],
      [13, "signal", "idle"],
      [15, "signal", "no-repo"],
      [16, "signal", "gone"],
    ]);
    expect(report.monitors.kept).toEqual({ inUse: 1, recent: 0, unreadable: 0, unmapped: 1 });
  });

  test("a dry run stops and signals nothing, records nothing, and says how it would stop each", async () => {
    const { repo, removable, paneId, daemons } = await fleet();
    const fake = fakeMonitors(daemons);

    const report = await reap(repo, {
      fsmonitor: fake.seams,
      dryRun: true,
      monitorIdleMs: HOUR,
      now: Date.now() + DAY_MS,
    });
    await tmuxOk(["kill-pane", "-t", paneId]);
    expect(fake.stops).toEqual([]);
    expect(fake.signalled).toEqual([]);
    expect(lines).toEqual([]);
    expect(await exists(removable)).toBe(true);
    expect(byPid(report)).toEqual([
      [11, "stop", "removed"],
      [12, "stop", "idle"],
      [13, "stop", "idle"],
      [15, "signal", "no-repo"],
      [16, "signal", "gone"],
    ]);
    expect(formatReport(report).join("\n")).toContain("would stop 5 fsmonitor daemons");
  });

  test("with no seams, as on native Windows, the report says nothing about daemons", async () => {
    const { repo, paneId } = await fleet();
    const report = await reap(repo);
    await tmuxOk(["kill-pane", "-t", paneId]);
    expect(report.monitors.stopped).toEqual([]);
    expect(report.monitors.kept).toEqual({ inUse: 0, recent: 0, unreadable: 0, unmapped: 0 });
    expect(formatReport(report).join("\n")).not.toContain("fsmonitor");
  });
});

describe("leftover processes", () => {
  /**
   * A squash-merged worktree reap removes, a young one it keeps, and a process table beside them: orphans in each, one
   * in a worktree already gone, one whose parent still waits on it, an ended session's and a live session's.
   */
  async function table(): Promise<{
    readonly repo: Repo;
    readonly removable: string;
    readonly fake: { readonly seams: ProcessSeams; readonly signalled: string[] };
  }> {
    const repo = await freshRepo();
    const removable = join(repo.path, ".claude", "worktrees", "sq");
    await addWorktree(repo.path, removable);
    await commit(removable, "one.txt");
    await git(removable, "push", "-q", "-u", "origin", "wt-sq");
    await squashMergeOnOrigin(repo, "wt-sq");
    await git(repo.path, "fetch", "-q", "--prune", "origin");
    await age(removable);
    const young = join(repo.path, ".claude", "worktrees", "young");
    await addWorktree(repo.path, young);
    const gone = join(repo.path, ".claude", "worktrees", "long-gone");
    const scope = lineageScope();
    const live = `${scope}.liveLiveLive`;
    const rows: ProcessRow[] = [
      { pid: 21, ppid: 1, start: "a", lineage: null, orphan: true, tmux: false },
      { pid: 22, ppid: 1, start: "a", lineage: null, orphan: true, tmux: false },
      { pid: 23, ppid: 1, start: "a", lineage: null, orphan: true, tmux: false },
      { pid: 24, ppid: 99, start: "a", lineage: null, orphan: false, tmux: false },
      { pid: 25, ppid: 1, start: "a", lineage: `${scope}.endedEndedEn`, orphan: true, tmux: false },
      { pid: 26, ppid: 1, start: "a", lineage: live, orphan: true, tmux: false },
      { pid: 30, ppid: 1, start: "a", lineage: live, orphan: true, tmux: false },
    ];
    const cwds = new Map<number, Cwd>([
      [21, { path: join(removable, "web"), deleted: false }],
      [22, { path: young, deleted: false }],
      [23, { path: gone, deleted: false }],
      [24, { path: removable, deleted: false }],
      [25, { path: base, deleted: false }],
      [26, { path: removable, deleted: false }],
    ]);
    const signalled: string[] = [];
    const seams: ProcessSeams = {
      list: async () => rows,
      // Pane 30 is a live session's, carrying the lineage 26 carries.
      panes: async () => [30],
      cwds: async (pids) =>
        new Map(
          pids.flatMap((pid) => {
            const cwd = cwds.get(pid);
            return cwd === undefined ? [] : [[pid, cwd] as const];
          }),
        ),
      signal: (pid, signal) => {
        signalled.push(`${signal} ${pid}`);
        const at = rows.findIndex((row) => row.pid === pid);
        if (at >= 0) rows.splice(at, 1);
      },
      exists: (pid) => rows.some((row) => row.pid === pid),
    };
    return { repo, removable, fake: { seams, signalled } };
  }

  test("ends an ended session's processes and orphans in a removed or gone worktree; nothing else, and no worktree more", async () => {
    const { repo, removable, fake } = await table();
    const report = await reap(repo, { processes: fake.seams });
    expect(report.repos[0]?.removedWorktrees.map((w) => w.path)).toEqual([removable]);
    expect(report.repos[0]?.keptWorktrees.length ?? 0).toBe(0);
    expect(fake.signalled.toSorted()).toEqual(["SIGTERM 21", "SIGTERM 23", "SIGTERM 25"]);
    expect(report.processes).toEqual({
      count: 3,
      killed: 0,
      reasons: { lineage: 1, "worktree-removed": 1, "worktree-gone": 1 },
    });
    expect(lines).toContain(
      "audit reap origin=cli ended-processes processes=3 sigkill=0 reasons=lineage:1,worktree-removed:1,worktree-gone:1",
    );
    expect(lines.at(-1)).toContain("processes=3");
    expect(formatReport(report).join("\n")).toContain("ended 3 leftover processes");
  });

  test("a dry run signals nothing, records nothing, and says what it would end", async () => {
    const { repo, fake } = await table();
    const report = await reap(repo, { processes: fake.seams, dryRun: true });
    expect(fake.signalled).toEqual([]);
    expect(lines.filter((line) => line.includes("ended-processes"))).toEqual([]);
    expect(report.processes?.count).toBe(3);
    expect(formatReport(report).join("\n")).toContain("would end 3 leftover processes");
  });

  test("a process table or tmux that gives no answer ends nothing", async () => {
    const { repo, fake } = await table();
    const report = await reap(repo, { processes: { ...fake.seams, panes: async () => null } });
    expect(fake.signalled).toEqual([]);
    expect(report.processes).toBeNull();
  });
});
