import { expect, test } from "bun:test";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
// Where a daemon, a session, MCP (daemon/src), an adapter, Raycast or the archivist live: none reads or writes
// the owner's starred repos, which are the PWA's alone (.claude/rules/task-records.md).
const FORBIDDEN_TREES = ["daemon/src/", "archivist/src/", "raycast/src/", "scheduler/src/", "claude-mods/"];
const NAMES = ["StarredRepos", "starredRepos", "STARRED_REPOS", "stars:repos"];

test("no daemon, MCP, adapter, Raycast, archivist, scheduler or mod code touches the starred-repos record", async () => {
  const out = await new Response(Bun.spawn(["git", "ls-files", ...FORBIDDEN_TREES], { cwd: ROOT }).stdout).text();
  const hits: string[] = [];
  for (const path of out.split("\n").filter((line) => line !== "")) {
    const file = Bun.file(join(ROOT, path));
    // oxlint-disable-next-line no-await-in-loop -- a tracked file deleted in the working tree is skipped
    if (!(await file.exists())) continue;
    // oxlint-disable-next-line no-await-in-loop -- one file at a time
    const text = await file.text();
    for (const name of NAMES) if (text.includes(name)) hits.push(`${path}: ${name}`);
  }
  expect(hits).toEqual([]);
});
