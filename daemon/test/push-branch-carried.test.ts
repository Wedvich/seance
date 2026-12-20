import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CARRIED_BRANCHES_MAX } from "@seance/shared";
import { exec } from "../src/exec.ts";
import { pushTaskBranch, type CarriedSite } from "../src/push-branch.ts";
import { makeGitFixture, type GitFixture } from "./fixtures.ts";

/**
 * `pushTaskBranch` with carried branches (DESIGN.md, "Carried branches"): the task's own clone (`hub`) and a second
 * repo (`spoke`), each with its own bare origin. Each test makes its own branches, so the two origins serve them all.
 */

const GIT_ID = ["-c", "user.email=test@seance.local", "-c", "user.name=Seance Test"];
const SPOKE = "example.test/org/spoke";

let base: string;
let hub: GitFixture;
let spoke: GitFixture;
let seq = 0;
let savedGlobal: string | undefined;
let savedNoSystem: string | undefined;

async function git(cwd: string, ...args: readonly string[]): Promise<string> {
  const result = await exec(["git", ...GIT_ID, ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function worktree(fixture: GitFixture, branch: string, from = "origin/main"): Promise<string> {
  const path = join(fixture.repoPath, ".claude", "worktrees", branch.replaceAll("/", "-"));
  await git(fixture.repoPath, "worktree", "add", "-q", "--no-track", "-b", branch, path, from);
  return path;
}

async function commit(path: string): Promise<string> {
  const file = `f-${(seq += 1)}.txt`;
  await writeFile(join(path, file), `${file}\n`);
  await git(path, "add", file);
  await git(path, "commit", "-q", "-m", `add ${file}`);
  return git(path, "rev-parse", "HEAD");
}

async function originTip(fixture: GitFixture, branch: string): Promise<string | null> {
  const result = await exec(["git", "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], {
    cwd: fixture.barePath,
  });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

function own(path: string): { readonly repo: string; readonly path: string } {
  return { repo: "hub", path };
}

function named(branch: string): CarriedSite {
  return { repo: SPOKE, clone: spoke.repoPath, branch };
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "seance-push-carried-"));
  savedGlobal = process.env["GIT_CONFIG_GLOBAL"];
  savedNoSystem = process.env["GIT_CONFIG_NOSYSTEM"];
  const globalConfig = join(base, "gitconfig");
  await writeFile(globalConfig, "");
  process.env["GIT_CONFIG_GLOBAL"] = globalConfig;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  await mkdir(join(base, "hub"));
  await mkdir(join(base, "spoke"));
  hub = await makeGitFixture(join(base, "hub"));
  spoke = await makeGitFixture(join(base, "spoke"));
  // As a real clone ignores it: otherwise the worktrees under it make the clone's own checkout read dirty.
  await writeFile(join(spoke.repoPath, ".git", "info", "exclude"), ".claude/\n");
});

afterAll(async () => {
  if (savedGlobal === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
  else process.env["GIT_CONFIG_GLOBAL"] = savedGlobal;
  if (savedNoSystem === undefined) delete process.env["GIT_CONFIG_NOSYSTEM"];
  else process.env["GIT_CONFIG_NOSYSTEM"] = savedNoSystem;
  await rm(base, { recursive: true, force: true });
});

describe("a session's own pass, with branches it listed", () => {
  test("pushes the task's branch and each listed one to its own origin", async () => {
    const hubPath = await worktree(hub, "task/both-hub");
    const hubTip = await commit(hubPath);
    const spokePath = await worktree(spoke, "work/both-spoke");
    const spokeTip = await commit(spokePath);
    expect(await pushTaskBranch(own(hubPath), { carried: [named("work/both-spoke")] })).toEqual({
      ok: true,
      remoteBranch: "task/both-hub",
      tip: hubTip,
      pushed: true,
      carried: [{ repo: SPOKE, remoteBranch: "work/both-spoke", tip: spokeTip, pushed: true }],
    });
    expect(await originTip(hub, "task/both-hub")).toBe(hubTip);
    expect(await originTip(spoke, "work/both-spoke")).toBe(spokeTip);
    // Each to its own origin only.
    expect(await originTip(hub, "work/both-spoke")).toBeNull();
  });

  test("a carried branch's upstream is where it goes, as the task's own", async () => {
    await spoke.pushBranch("pr/spoke-head");
    const spokePath = join(spoke.repoPath, ".claude", "worktrees", "pr-spoke-head");
    await git(spokePath, "branch", "--set-upstream-to=origin/pr/spoke-head");
    const spokeTip = await commit(spokePath);
    const hubPath = await worktree(hub, "task/upstream-hub");
    await commit(hubPath);
    const reply = await pushTaskBranch(own(hubPath), { carried: [named("pr/spoke-head")] });
    expect(reply).toMatchObject({ ok: true, carried: [{ repo: SPOKE, remoteBranch: "pr/spoke-head", tip: spokeTip }] });
    expect(await originTip(spoke, "pr/spoke-head")).toBe(spokeTip);
  });

  test("a dirty carried checkout refuses before anything is pushed, naming its repo", async () => {
    const hubPath = await worktree(hub, "task/dirty-hub");
    await commit(hubPath);
    const spokePath = await worktree(spoke, "work/dirty-spoke");
    await commit(spokePath);
    await writeFile(join(spokePath, "uncommitted.txt"), "x\n");
    expect(await pushTaskBranch(own(hubPath), { carried: [named("work/dirty-spoke")] })).toMatchObject({
      ok: false,
      code: "dirty_worktree",
      repo: SPOKE,
    });
    expect(await originTip(hub, "task/dirty-hub")).toBeNull();
    expect(await originTip(spoke, "work/dirty-spoke")).toBeNull();
  });

  test("the task's own branch is left unpushed when it holds nothing of its own", async () => {
    const hubPath = await worktree(hub, "task/empty-hub");
    const spokePath = await worktree(spoke, "work/empty-spoke");
    const spokeTip = await commit(spokePath);
    expect(await pushTaskBranch(own(hubPath), { carried: [named("work/empty-spoke")] })).toEqual({
      ok: true,
      pushed: false,
      carried: [{ repo: SPOKE, remoteBranch: "work/empty-spoke", tip: spokeTip, pushed: true }],
    });
    expect(await originTip(hub, "task/empty-hub")).toBeNull();
  });

  test("an empty own branch is still pushed beside its own repo's PR: that branch is the work", async () => {
    const hubPath = await worktree(hub, "task/empty-pr");
    await git(hubPath, "push", "-q", "origin", "HEAD:refs/heads/task/empty-pr");
    await git(hubPath, "branch", "--set-upstream-to=origin/task/empty-pr");
    const spokePath = await worktree(spoke, "work/beside-pr");
    await commit(spokePath);
    expect(
      await pushTaskBranch(own(hubPath), { expect: "task/empty-pr", carried: [named("work/beside-pr")] }),
    ).toMatchObject({ ok: true, remoteBranch: "task/empty-pr" });
  });

  test("an empty own branch is still pushed when nothing is carried, as before", async () => {
    const hubPath = await worktree(hub, "task/empty-alone");
    expect(await pushTaskBranch(own(hubPath))).toMatchObject({ ok: true, remoteBranch: "task/empty-alone" });
  });

  test("the clone's own checkout on a feature branch is pushed; on the default branch it is refused", async () => {
    const hubPath = await worktree(hub, "task/main-checkout-hub");
    await commit(hubPath);
    await git(spoke.repoPath, "switch", "-q", "-c", "work/in-place");
    try {
      const tip = await commit(spoke.repoPath);
      expect(await pushTaskBranch(own(hubPath), { carried: [named("work/in-place")] })).toMatchObject({
        ok: true,
        carried: [{ repo: SPOKE, remoteBranch: "work/in-place", tip, pushed: true }],
      });
    } finally {
      await git(spoke.repoPath, "switch", "-q", "main");
    }
    expect(await pushTaskBranch(own(hubPath), { carried: [named("main")] })).toMatchObject({
      ok: false,
      code: "default_branch",
      repo: SPOKE,
    });
  });

  test("a branch checked out nowhere is pushed from its ref", async () => {
    const hubPath = await worktree(hub, "task/ref-hub");
    await commit(hubPath);
    const spokePath = await worktree(spoke, "work/ref-only");
    const tip = await commit(spokePath);
    await git(spoke.repoPath, "worktree", "remove", spokePath);
    expect(await pushTaskBranch(own(hubPath), { carried: [named("work/ref-only")] })).toMatchObject({
      ok: true,
      carried: [{ remoteBranch: "work/ref-only", tip, pushed: true }],
    });
  });

  test("a branch the clone lacks is repo_unknown, nothing pushed", async () => {
    const hubPath = await worktree(hub, "task/unknown-hub");
    await commit(hubPath);
    expect(await pushTaskBranch(own(hubPath), { carried: [named("work/never-made")] })).toMatchObject({
      ok: false,
      code: "repo_unknown",
      repo: SPOKE,
    });
    expect(await originTip(hub, "task/unknown-hub")).toBeNull();
  });

  test(`more than ${CARRIED_BRANCHES_MAX} carried branches are refused`, async () => {
    const hubPath = await worktree(hub, "task/too-many");
    const many = Array.from({ length: CARRIED_BRANCHES_MAX + 1 }, (_, i) => ({
      repo: `example.test/org/r${i}`,
      clone: spoke.repoPath,
      branch: "x",
    }));
    expect(await pushTaskBranch(own(hubPath), { carried: many })).toMatchObject({
      ok: false,
      code: "too_many_branches",
    });
  });
});

describe("the scheduler's push-branch, by the PR head it read", () => {
  test("finds the checkout whose branch tracks the head, under any local name", async () => {
    const pushedFrom = await spoke.pushBranch("pr/tracked");
    // Only the checkout under another name is left to find.
    await git(spoke.repoPath, "worktree", "remove", pushedFrom);
    await git(spoke.repoPath, "branch", "-q", "-D", "pr/tracked");
    const path = await worktree(spoke, "local/tracks", "origin/pr/tracked");
    await git(path, "branch", "--set-upstream-to=origin/pr/tracked");
    const tip = await commit(path);
    const hubPath = await worktree(hub, "task/tracked-hub");
    await commit(hubPath);
    const reply = await pushTaskBranch(own(hubPath), {
      carried: [{ repo: SPOKE, clone: spoke.repoPath, expect: "pr/tracked" }],
    });
    expect(reply).toMatchObject({ ok: true, carried: [{ remoteBranch: "pr/tracked", tip, pushed: true }] });
    expect(await originTip(spoke, "pr/tracked")).toBe(tip);
  });

  test("two checkouts that could be the head are branch_ambiguous, nothing pushed", async () => {
    await spoke.pushBranch("pr/twice");
    const first = join(spoke.repoPath, ".claude", "worktrees", "pr-twice");
    await commit(first);
    const second = await worktree(spoke, "local/also-twice", "origin/pr/twice");
    await git(second, "branch", "--set-upstream-to=origin/pr/twice");
    // Both hold work origin lacks: a checkout already on origin would not count (below).
    await commit(second);
    const hubPath = await worktree(hub, "task/twice-hub");
    await commit(hubPath);
    const before = await originTip(spoke, "pr/twice");
    expect(
      await pushTaskBranch(own(hubPath), { carried: [{ repo: SPOKE, clone: spoke.repoPath, expect: "pr/twice" }] }),
    ).toMatchObject({ ok: false, code: "branch_ambiguous", repo: SPOKE });
    expect(await originTip(spoke, "pr/twice")).toBe(before);
    expect(await originTip(hub, "task/twice-hub")).toBeNull();
  });

  test("a checkout origin already holds is not a match: the one with work is pushed, none at all is origin's tip", async () => {
    // The predecessor's checkout, all on origin, beside the successor's own one tracking the same branch.
    await spoke.pushBranch("pr/chained");
    const successorPath = await worktree(spoke, "successor/chained", "origin/pr/chained");
    await git(successorPath, "branch", "--set-upstream-to=origin/pr/chained");
    const atOrigin = await originTip(spoke, "pr/chained");
    const hubPath = await worktree(hub, "task/chained-hub");
    await commit(hubPath);
    const ask = { carried: [{ repo: SPOKE, clone: spoke.repoPath, expect: "pr/chained" }] };
    expect(await pushTaskBranch(own(hubPath), ask)).toMatchObject({
      ok: true,
      carried: [{ remoteBranch: "pr/chained", tip: atOrigin, pushed: false }],
    });
    const tip = await commit(successorPath);
    expect(await pushTaskBranch(own(hubPath), ask)).toMatchObject({
      ok: true,
      carried: [{ remoteBranch: "pr/chained", tip, pushed: true }],
    });
    expect(await originTip(spoke, "pr/chained")).toBe(tip);
  });

  test("a head with nothing local is answered with origin's tip, nothing pushed", async () => {
    const remote = await spoke.pushBranch("pr/remote-only");
    const tip = await git(remote, "rev-parse", "HEAD");
    await git(spoke.repoPath, "worktree", "remove", remote);
    await git(spoke.repoPath, "branch", "-q", "-D", "pr/remote-only");
    const hubPath = await worktree(hub, "task/remote-only-hub");
    await commit(hubPath);
    expect(
      await pushTaskBranch(own(hubPath), {
        carried: [{ repo: SPOKE, clone: spoke.repoPath, expect: "pr/remote-only" }],
      }),
    ).toMatchObject({ ok: true, carried: [{ remoteBranch: "pr/remote-only", tip, pushed: false }] });
  });
});
