import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APP_ID, SCHEDULER_ID, type Plain, type RepoEntry } from "@seance/shared";
import { pushAudit, type AuditSink } from "../src/audit.ts";
import type { SessionBackend } from "../src/backend.ts";
import { exec } from "../src/exec.ts";
import { createHandler, createLocalOps, pushForTask, type HandlerContext, type TaskLaunches } from "../src/handlers.ts";
import { makeGitFixture, type GitFixture } from "./fixtures.ts";

/**
 * `push-branch` at the daemon holding the task: who may ask, which worktree it resolves to, and what
 * its audit lines name (DESIGN.md, "Passing to a successor"). The push itself is `push-branch.test.ts`'s.
 */

const GIT_ID = ["-c", "user.email=test@seance.local", "-c", "user.name=Seance Test"];

let base: string;
let fixture: GitFixture;
/** A second repo beside the task's, for carried branches (DESIGN.md, "Carried branches"). */
let spoke: GitFixture;
const SPOKE = "example.test/org/spoke";
let repos: readonly RepoEntry[];
let savedGlobal: string | undefined;
let savedNoSystem: string | undefined;
const lines: string[] = [];
const collect: AuditSink = (line) => void lines.push(line);

/** Where the launch ledger says each task ran; a task the map lacks has no launch here. */
const sites = new Map<string, { readonly repo: string; readonly path: string }>();

const tasks: TaskLaunches = {
  launch: () => Promise.reject(new Error("unused")),
  launched: () => false,
  worktree: (taskId) => sites.get(taskId) ?? { refused: "this machine holds no launch of it" },
  continuation: () => ({ refused: "unused" }),
  closing: () => Promise.resolve(),
  settled: () => Promise.resolve(),
  report: () => ({ ended: [], ledgerSince: 0 }),
  progress: () => [],
};

const backend: SessionBackend = {
  spawn: () => Promise.reject(new Error("unused")),
  sessions: () => Promise.resolve([]),
  doctor: () => Promise.resolve([]),
};

function ctx(): HandlerContext {
  return {
    backend,
    getRepos: () => repos,
    rescan: () => Promise.resolve(repos),
    auditSink: collect,
    tasks,
  };
}

const request = (payload: unknown): Plain => ({ id: "req-1", ts: Date.now(), op: "push-branch", payload });
const logged = (): string => lines.join("\n");

async function git(cwd: string, ...args: readonly string[]): Promise<string> {
  const result = await exec(["git", ...GIT_ID, ...args], { cwd });
  if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  return result.stdout.trim();
}

async function taskWorktree(taskId: string, branch: string): Promise<{ path: string; tip: string }> {
  const path = join(fixture.repoPath, ".claude", "worktrees", branch.replaceAll("/", "-"));
  await git(fixture.repoPath, "worktree", "add", "-q", "--no-track", "-b", branch, path, "origin/main");
  await writeFile(join(path, `${taskId}.txt`), "work\n");
  await git(path, "add", ".");
  await git(path, "commit", "-q", "-m", "work");
  sites.set(taskId, { repo: fixture.repoPath, path });
  return { path, tip: await git(path, "rev-parse", "HEAD") };
}

beforeAll(async () => {
  base = await mkdtemp(join(tmpdir(), "seance-push-handler-"));
  savedGlobal = process.env["GIT_CONFIG_GLOBAL"];
  savedNoSystem = process.env["GIT_CONFIG_NOSYSTEM"];
  const globalConfig = join(base, "gitconfig");
  await writeFile(globalConfig, "");
  process.env["GIT_CONFIG_GLOBAL"] = globalConfig;
  process.env["GIT_CONFIG_NOSYSTEM"] = "1";
  fixture = await makeGitFixture(base);
  await mkdir(join(base, "spoke-root"));
  spoke = await makeGitFixture(join(base, "spoke-root"));
  repos = [
    { name: "myrepo", path: fixture.repoPath, defaultBranch: "main" },
    { name: "spoke", path: spoke.repoPath, defaultBranch: "main", origin: SPOKE },
  ];
});

afterAll(async () => {
  if (savedGlobal === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
  else process.env["GIT_CONFIG_GLOBAL"] = savedGlobal;
  if (savedNoSystem === undefined) delete process.env["GIT_CONFIG_NOSYSTEM"];
  else process.env["GIT_CONFIG_NOSYSTEM"] = savedNoSystem;
  await rm(base, { recursive: true, force: true });
});

beforeEach(() => {
  lines.length = 0;
  sites.clear();
});

describe("push-branch", () => {
  test("pushes the worktree the ledger names and audits a code and a short tip, never the branch", async () => {
    const { tip } = await taskWorktree("t-push", "task/audited-secret");
    const reply = await createHandler(ctx())(request({ taskId: "t-push" }), SCHEDULER_ID);
    expect(reply?.payload).toEqual({ ok: true, remoteBranch: "task/audited-secret", tip, pushed: true });
    expect(logged()).toContain(
      `audit push origin=relay task="t-push" repo="myrepo" outcome=pushed tip=${tip.slice(0, 7)}`,
    );
    const again = await createHandler(ctx())(request({ taskId: "t-push" }), SCHEDULER_ID);
    expect(again?.payload).toMatchObject({ ok: true, pushed: false });
    expect(logged()).toContain(`outcome=unchanged tip=${tip.slice(0, 7)}`);
    expect(logged()).not.toContain("audited-secret");
  });

  test("only the scheduler's seal may ask", async () => {
    await taskWorktree("t-app", "task/app-asks");
    for (const from of [APP_ID, undefined]) {
      // oxlint-disable-next-line no-await-in-loop -- two asks, one outcome each
      const reply = await createHandler(ctx())(request({ taskId: "t-app" }), from);
      expect(reply?.payload).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(logged()).not.toContain("audit push");
  });

  test("a malformed scheduler request is audited with no task", async () => {
    await taskWorktree("t-bad-audit", "task/bad-audit");
    for (const payload of [
      {},
      { taskId: "t-bad-audit", extra: 1, expect: 3 },
      { taskId: "t-bad-audit", expect: "-x" },
    ]) {
      // oxlint-disable-next-line no-await-in-loop -- each case is its own reply and its own line
      const reply = await createHandler(ctx())(request(payload), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({ ok: false, code: "invalid_request" });
      expect(logged()).toContain("audit push origin=relay task=- outcome=invalid_request");
      lines.length = 0;
    }
  });

  test("a task this machine holds no launch of is not_launched, audited", async () => {
    const reply = await createHandler(ctx())(request({ taskId: "t-none" }), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: false, code: "not_launched" });
    expect(logged()).toContain('audit push origin=relay task="t-none" outcome=not_launched');
  });

  test("a worktree outside its clone's .claude/worktrees is not one to push from", async () => {
    sites.set("t-out", { repo: fixture.repoPath, path: fixture.repoPath });
    const reply = await createHandler(ctx())(request({ taskId: "t-out" }), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: false, code: "not_launched" });
  });

  test("a clone this daemon no longer scans is not_launched", async () => {
    const { path } = await taskWorktree("t-gone", "task/unscanned");
    sites.set("t-gone", { repo: join(base, "elsewhere"), path });
    const reply = await createHandler(ctx())(request({ taskId: "t-gone" }), SCHEDULER_ID);
    expect(reply?.payload).toMatchObject({ ok: false, code: "not_launched" });
  });

  test("a malformed request, or a head that is no branch name, is invalid_request", async () => {
    await taskWorktree("t-bad", "task/bad-request");
    for (const payload of [{}, { taskId: "t-bad", expect: "-x" }, { taskId: "t-bad", extra: 1, expect: 3 }]) {
      // oxlint-disable-next-line no-await-in-loop -- each case is its own reply
      const reply = await createHandler(ctx())(request(payload), SCHEDULER_ID);
      expect(reply?.payload).toMatchObject({ ok: false, code: "invalid_request" });
    }
  });

  test("the leader reaching its own machine runs the same op under its own origin", async () => {
    const { tip } = await taskWorktree("t-local", "task/local-leader");
    const reply = await createLocalOps(ctx(), "leader").pushBranch({ taskId: "t-local" });
    expect(reply).toMatchObject({ ok: true, tip });
    expect(logged()).toContain('audit request origin=leader op="push-branch"');
    expect(logged()).toContain('audit push origin=leader task="t-local"');
  });
});

describe("pushForTask", () => {
  test("a session's own pass pushes the same worktree under origin=successor, and the audit names no branch", async () => {
    const { tip } = await taskWorktree("t-self", "task/self-secret");
    const reply = await pushForTask(ctx(), pushAudit("successor", collect), "t-self", { hasPr: false });
    expect(reply).toEqual({ ok: true, remoteBranch: "task/self-secret", tip, pushed: true });
    expect(logged()).toContain(
      `audit push origin=successor task="t-self" repo="myrepo" outcome=pushed tip=${tip.slice(0, 7)}`,
    );
    expect(logged()).not.toContain("self-secret");
  });

  test("a task with no launch here is not_launched, audited under the same origin", async () => {
    const reply = await pushForTask(ctx(), pushAudit("successor", collect), "t-none", {});
    expect(reply).toMatchObject({ ok: false, code: "not_launched" });
    expect(logged()).toContain('audit push origin=successor task="t-none" outcome=not_launched');
  });
});

describe("carried branches", () => {
  test("the scheduler's push-branch pushes each carried head from its clone, one audit line per repo, no branch", async () => {
    const { tip } = await taskWorktree("t-carry", "task/carry-secret");
    const spokePath = await spoke.pushBranch("pr/spoke-secret");
    await writeFile(join(spokePath, "more.txt"), "more\n");
    await git(spokePath, "add", ".");
    await git(spokePath, "commit", "-q", "-m", "more");
    const spokeTip = await git(spokePath, "rev-parse", "HEAD");
    const reply = await createHandler(ctx())(
      request({ taskId: "t-carry", carried: [{ repo: SPOKE, expect: "pr/spoke-secret" }] }),
      SCHEDULER_ID,
    );
    expect(reply?.payload).toEqual({
      ok: true,
      remoteBranch: "task/carry-secret",
      tip,
      pushed: true,
      carried: [{ repo: SPOKE, remoteBranch: "pr/spoke-secret", tip: spokeTip, pushed: true }],
    });
    expect(logged()).toContain(`audit push origin=relay task="t-carry" repo="myrepo" outcome=pushed`);
    expect(logged()).toContain(`audit push origin=relay task="t-carry" repo="spoke" outcome=pushed`);
    expect(logged()).not.toContain("secret");
  });

  test("a repo the scan set lacks is repo_unknown, refused before any push and audited", async () => {
    await taskWorktree("t-unknown", "task/unknown-carry");
    const reply = await createHandler(ctx())(
      request({ taskId: "t-unknown", carried: [{ repo: "example.test/org/nowhere", expect: "pr/x" }] }),
      SCHEDULER_ID,
    );
    expect(reply?.payload).toMatchObject({ ok: false, code: "repo_unknown" });
    expect(logged()).toContain('audit push origin=relay task="t-unknown" outcome=repo_unknown');
    expect(logged()).not.toContain("outcome=pushed");
  });

  test("a session's own pass resolves a listed repo by its folder name", async () => {
    await taskWorktree("t-listed", "task/listed");
    const spokePath = join(spoke.repoPath, ".claude", "worktrees", "work-listed");
    await git(spoke.repoPath, "worktree", "add", "-q", "--no-track", "-b", "work/listed", spokePath, "origin/main");
    await writeFile(join(spokePath, "listed.txt"), "listed\n");
    await git(spokePath, "add", ".");
    await git(spokePath, "commit", "-q", "-m", "listed");
    const reply = await pushForTask(ctx(), pushAudit("successor", collect), "t-listed", { hasPr: false }, [
      { repo: "spoke", branch: "work/listed" },
    ]);
    expect(reply).toMatchObject({ ok: true, carried: [{ repo: SPOKE, remoteBranch: "work/listed", pushed: true }] });
    expect(logged()).toContain('audit push origin=successor task="t-listed" repo="spoke" outcome=pushed');
  });
});
