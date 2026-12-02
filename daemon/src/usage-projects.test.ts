import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE_PROJECT_BUCKETS, type RepoEntry } from "@seance/shared";
import { addWorktree, makeClone } from "../test/fixtures.ts";
import { exec } from "./exec.ts";
import { ProjectNames } from "./usage-projects.ts";

/**
 * A response's cwd as the project it worked in: a repo the scan set holds by its cross-machine key wherever its
 * worktrees sit, a checkout outside the scan set by its own origin, and every other place a bucket, never a path.
 */

let home = "";
let repos: readonly RepoEntry[] = [];

async function withOrigin(dir: string, url: string): Promise<void> {
  const result = await exec(["git", "remote", "add", "origin", url], { cwd: dir });
  if (result.exitCode !== 0) throw new Error(result.stderr);
}

beforeAll(async () => {
  home = await realpath(await mkdtemp(join(tmpdir(), "usage-projects-")));
  const repo = await makeClone(home, "code/repo");
  await withOrigin(repo, "git@github.com:o/repo.git");
  const backend = await makeClone(home, "code/pengefix-backend");
  await withOrigin(backend, "https://github.com/o/backend.git");
  // A worktree of a scan-set clone, away from it.
  await addWorktree(repo, join(home, "elsewhere", "task-wt"));
  // Checkouts the scan set does not hold.
  await withOrigin(await makeClone(home, "code/other-clone"), "https://github.com/o/other.git");
  await makeClone(home, "code/plain");
  await Promise.all(
    ["code/other-clone/deep/dir", "workspace", "x/exclave-root", "scratch/job/sub", "state/seance/run"].map((dir) =>
      mkdir(join(home, dir), { recursive: true }),
    ),
  );
  repos = [
    { name: "repo", path: repo, defaultBranch: "main", origin: "github.com/o/repo" },
    { name: "pengefix-backend", path: backend, defaultBranch: "main", origin: "github.com/o/backend" },
  ];
});

afterAll(async () => {
  await rm(home, { recursive: true, force: true });
});

function names(): ProjectNames {
  const named = new ProjectNames({ home, stateDir: join(home, "state", "seance"), tmp: [join(home, "scratch")] });
  named.update(repos, [join(home, "x", "exclave-root")]);
  return named;
}

describe("ProjectNames", () => {
  test("a scan-set repo is its origin key, from the clone, a worktree inside it, or one away from it", async () => {
    const named = names();
    const at = (rel: string): Promise<string> => named.name(join(home, rel));
    expect(await at("code/repo")).toBe("github.com/o/repo");
    expect(await at("code/repo/src/lib")).toBe("github.com/o/repo");
    expect(await at("code/repo/.claude/worktrees/fix-the-login-bug/src")).toBe("github.com/o/repo");
    expect(await at("code/repo/.worktrees/another")).toBe("github.com/o/repo");
    expect(await at("elsewhere/task-wt")).toBe("github.com/o/repo");
  });

  test("a worktree whose directory is gone is the clone beside it, by name", async () => {
    const named = names();
    expect(await named.name(join(home, "code/repo-feature-x/src"))).toBe("github.com/o/repo");
    expect(await named.name(join(home, "code/.wt-backend-quick-fix"))).toBe("github.com/o/backend");
  });

  test("a checkout the scan set does not hold is its own origin key, or its directory's name with no remote", async () => {
    const named = names();
    expect(await named.name(join(home, "code/other-clone/deep/dir"))).toBe("github.com/o/other");
    expect(await named.name(join(home, "code/plain"))).toBe("plain");
  });

  test("everywhere else is a bucket", async () => {
    const named = names();
    const at = (rel: string): Promise<string> => named.name(join(home, rel));
    expect(await at("")).toBe(USAGE_PROJECT_BUCKETS.home);
    expect(await at("workspace")).toBe(USAGE_PROJECT_BUCKETS.home);
    expect(await at("x/exclave-root")).toBe(USAGE_PROJECT_BUCKETS.home);
    expect(await at("state/seance/run")).toBe(USAGE_PROJECT_BUCKETS.seance);
    expect(await named.name("/anywhere/.seance-custodian/round")).toBe(USAGE_PROJECT_BUCKETS.seance);
    expect(await at("scratch/job/sub")).toBe(USAGE_PROJECT_BUCKETS.tmp);
    expect(await at("code/never-existed")).toBe(USAGE_PROJECT_BUCKETS.other);
    expect(await named.name(null)).toBe(USAGE_PROJECT_BUCKETS.unknown);
    expect(await named.name("")).toBe(USAGE_PROJECT_BUCKETS.unknown);
  });

  test("a changed scan set names every place again", async () => {
    const named = names();
    const gone = join(home, "code/repo-feature-x");
    expect(await named.name(gone)).toBe("github.com/o/repo");
    named.update(repos, [join(home, "x", "exclave-root")]);
    expect(await named.name(gone)).toBe("github.com/o/repo");
    named.update([], []);
    expect(await named.name(gone)).toBe(USAGE_PROJECT_BUCKETS.other);
    expect(await named.name(join(home, "code/repo"))).toBe("github.com/o/repo"); // its own origin now
  });
});
