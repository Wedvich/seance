import { describe, expect, test } from "bun:test";
import { importPsk, sealAtRest, toBase64 } from "./crypto.ts";
import { openStarredReposRecord, sealStarredReposRecord, starredReposRecord, toggledRepos } from "./starred-repos.ts";
import {
  APP_ID,
  AT_REST_OPS,
  SCHEDULER_ID,
  STARRED_REPOS_KEY,
  STARRED_REPOS_MAX,
  STORE_CREATE_MAX_CT_LENGTH,
  TASK_REQUEST_LIMITS,
  type StarredReposRecord,
  type StoreRecord,
} from "./types.ts";

const key = await importPsk(toBase64(new Uint8Array(32).fill(5)));
const otherKey = await importPsk(toBase64(new Uint8Array(32).fill(6)));

const origins = (count: number): string[] => Array.from({ length: count }, (_, i) => `git@host:org/repo-${i}.git`);

async function stored(record: StarredReposRecord, version: number = record.version): Promise<StoreRecord> {
  return { key: STARRED_REPOS_KEY, version, env: await sealStarredReposRecord(key, APP_ID, record) };
}

describe("starredReposRecord", () => {
  test("builds up to the cap and refuses a repeat, an empty or an over-long origin, and a set past the cap", () => {
    expect(starredReposRecord(origins(STARRED_REPOS_MAX), 1)?.repos).toHaveLength(STARRED_REPOS_MAX);
    expect(starredReposRecord(origins(STARRED_REPOS_MAX + 1), 1)).toBeNull();
    expect(starredReposRecord(["a", "a"], 1)).toBeNull();
    expect(starredReposRecord([""], 1)).toBeNull();
    expect(starredReposRecord(["x".repeat(TASK_REQUEST_LIMITS.repo + 1)], 1)).toBeNull();
    expect(starredReposRecord(["x".repeat(TASK_REQUEST_LIMITS.repo)], 1)).not.toBeNull();
  });
});

describe("toggledRepos", () => {
  test("adds once, removes, keeps the others in order", () => {
    expect(toggledRepos(["a", "b"], "c", true)).toEqual(["a", "b", "c"]);
    expect(toggledRepos(["a", "b"], "a", true)).toEqual(["a", "b"]);
    expect(toggledRepos(["a", "b", "c"], "b", false)).toEqual(["a", "c"]);
    expect(toggledRepos(["a"], "z", false)).toEqual(["a"]);
  });
});

describe("starred repos at rest", () => {
  test("a sealed record opens", async () => {
    const record: StarredReposRecord = { version: 3, repos: ["a", "b"] };
    expect(await openStarredReposRecord(key, await stored(record))).toEqual(record);
  });

  test("another key, recipient, op or PSK, or a malformed or rolled-back blob, is unreadable with its reason", async () => {
    const record: StarredReposRecord = { version: 1, repos: ["a"] };
    const good = await stored(record);
    expect(await openStarredReposRecord(key, { ...good, key: "stars:other" })).toBe("key_mismatch");

    const toScheduler = await sealAtRest(key, { to: SCHEDULER_ID, from: APP_ID }, AT_REST_OPS.starredRepos, record);
    expect(await openStarredReposRecord(key, { ...good, env: toScheduler })).toBe("unopenable");

    const otherOp = await sealAtRest(key, { to: APP_ID, from: APP_ID }, AT_REST_OPS.account, record);
    expect(await openStarredReposRecord(key, { ...good, env: otherOp })).toBe("unopenable");
    expect(await openStarredReposRecord(otherKey, good)).toBe("unopenable");

    const tooMany = await sealAtRest(key, { to: APP_ID, from: APP_ID }, AT_REST_OPS.starredRepos, {
      version: 1,
      repos: origins(STARRED_REPOS_MAX + 1),
    });
    expect(await openStarredReposRecord(key, { ...good, env: tooMany })).toBe("malformed");

    expect(await openStarredReposRecord(key, await stored(record, 2))).toBe("version_mismatch");
  });

  test("the worst case, the cap of origins at their bound, seals under the create bound", async () => {
    const repos = Array.from({ length: STARRED_REPOS_MAX }, (_, i) =>
      `${i}`.padStart(4, "0").padEnd(TASK_REQUEST_LIMITS.repo, "x"),
    );
    const record = starredReposRecord(repos, 1);
    expect(record).not.toBeNull();
    if (record === null) return;
    const env = await sealStarredReposRecord(key, APP_ID, record);
    expect(env.ct.length).toBeLessThanOrEqual(STORE_CREATE_MAX_CT_LENGTH);
  });
});
