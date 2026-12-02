import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPLY_JSON_BUDGET, USAGE_LIMITS, type UsageRow } from "@seance/shared";
import { USAGE_SEEN_KEEP_S, UsageStore, type FileMark, type UsageRecord } from "./usage-store.ts";

const cleanups: string[] = [];
afterAll(async () => {
  await Promise.all(cleanups.map((dir) => rm(dir, { recursive: true, force: true })));
});

const H = 1_764_583_200; // 2025-12-01T10:00:00Z, on an hour
const MARK: FileMark = { ident: "1:1", offset: 0, state: null };

function rec(fields: Partial<UsageRecord>): UsageRecord {
  return {
    ts: H + 60,
    ag: "claude",
    x: "default",
    ac: "org:acct",
    e: "cli",
    m: "claude-opus-5-5",
    p: "github.com/o/r",
    key: null,
    session: null,
    in: 1,
    out: 2,
    cw5: 3,
    cw1: 4,
    cr: 5,
    ...fields,
  };
}

const rowsOf = (store: UsageStore): readonly UsageRow[] => store.page(0).rows;

describe("UsageStore", () => {
  test("responses sum into their UTC hour's row, each response once by its key", () => {
    const store = UsageStore.memory();
    store.apply("/a.jsonl", "/root", MARK, [
      rec({ key: "cc:m1:r1", ts: H + 10 }),
      rec({ key: "cc:m2:r2", ts: H + 3599 }),
      rec({ key: "cc:m3:r3", ts: H + 3600 }),
    ]);
    // A resumed session copies m1 into another file: counted once.
    const counted = store.apply("/b.jsonl", "/root", MARK, [rec({ key: "cc:m1:r1", ts: H + 10 })]);
    expect(counted).toBe(0);
    expect(rowsOf(store)).toMatchObject([
      {
        h: H,
        ag: "claude",
        x: "default",
        ac: "org:acct",
        e: "cli",
        m: "claude-opus-5-5",
        p: "github.com/o/r",
        in: 2,
        out: 4,
        cw5: 6,
        cw1: 8,
        cr: 10,
        req: 2,
        ses: 0,
      },
      {
        h: H + 3600,
        ag: "claude",
        x: "default",
        ac: "org:acct",
        e: "cli",
        m: "claude-opus-5-5",
        p: "github.com/o/r",
        in: 1,
        out: 2,
        cw5: 3,
        cw1: 4,
        cr: 5,
        req: 1,
        ses: 0,
      },
    ]);
    store.close();
  });

  test("a session counts once, in its first hour under the model that served most of it, and moves when that changes", () => {
    const store = UsageStore.memory();
    const one = (fields: Partial<UsageRecord>): UsageRecord =>
      rec({ session: "s1", in: 0, out: 0, cw5: 0, cw1: 0, cr: 0, ...fields });
    store.apply("/a.jsonl", "/root", MARK, [one({ m: "haiku", in: 10 })]);
    const sessions = (): Record<string, number> =>
      Object.fromEntries(
        rowsOf(store)
          .filter((row) => row.ses !== 0)
          .map((row) => [`${row.h - H}:${row.m}`, row.ses]),
      );
    expect(sessions()).toEqual({ "0:haiku": 1 });
    // A later hour's bigger model takes the session, which stays in its first hour.
    store.apply("/a.jsonl", "/root", MARK, [one({ m: "opus", ts: H + 7300, in: 50 })]);
    expect(sessions()).toEqual({ "0:opus": 1 });
    // An earlier response read later (another file of the session) moves its first hour back.
    store.apply("/b.jsonl", "/root", MARK, [one({ m: "opus", ts: H - 3600, in: 1 })]);
    expect(sessions()).toEqual({ "-3600:opus": 1 });
    expect(rowsOf(store).reduce((sum, row) => sum + row.ses, 0)).toBe(1);
    store.close();
  });

  test("pages follow the change sequence: a row written again is sent again, in a later page", () => {
    const store = UsageStore.memory();
    store.apply("/a.jsonl", "/root", MARK, [rec({ ts: H }), rec({ ts: H + 3600, m: "other" })]);
    const first = store.page(0);
    expect(first.rows).toHaveLength(2);
    expect(first.more).toBe(false);
    const last = first.rows.at(-1)?.q ?? 0;
    expect(store.page(last).rows).toEqual([]);
    store.apply("/a.jsonl", "/root", MARK, [rec({ ts: H + 5 })]);
    const next = store.page(last);
    expect(next.rows.map((row) => ({ h: row.h, req: row.req }))).toEqual([{ h: H, req: 2 }]);
    expect(next.epoch).toBe(first.epoch);
  });

  test("a page stops at the row limit or the reply budget, and says more remain", () => {
    const store = UsageStore.memory();
    const many = Array.from({ length: USAGE_LIMITS.page + 20 }, (_, i) =>
      rec({ ts: H + i * 3600, p: `github.com/o/${"r".repeat(200)}` }),
    );
    store.apply("/a.jsonl", "/root", MARK, many);
    let after = 0;
    let pages = 0;
    let seen = 0;
    for (;;) {
      const page = store.page(after);
      pages++;
      seen += page.rows.length;
      expect(page.rows.length).toBeLessThanOrEqual(USAGE_LIMITS.page);
      expect(Buffer.byteLength(JSON.stringify(page), "utf8")).toBeLessThanOrEqual(REPLY_JSON_BUDGET);
      if (!page.more) break;
      after = page.rows.at(-1)?.q ?? after;
    }
    expect(seen).toBe(many.length);
    expect(pages).toBeGreaterThan(2);
  });

  test("a file's mark moves with its records, and marks of files gone from a whole walk are forgotten", () => {
    const store = UsageStore.memory();
    store.apply("/root/a.jsonl", "/root", { ident: "1:2", offset: 10, state: '{"mode":"records"}' }, []);
    store.apply("/root/b.jsonl", "/root", { ident: "1:3", offset: 20, state: null }, []);
    store.apply("/other/c.jsonl", "/other", { ident: "1:4", offset: 30, state: null }, []);
    expect(store.mark("/root/a.jsonl")).toEqual({ ident: "1:2", offset: 10, state: '{"mode":"records"}' });
    expect(store.forgetMissing("/root", new Set(["/root/b.jsonl"]))).toBe(1);
    expect(store.mark("/root/a.jsonl")).toBeNull();
    expect(store.mark("/root/b.jsonl")).not.toBeNull();
    expect(store.mark("/other/c.jsonl")).not.toBeNull();
  });

  test("past the first whole read, a daily prune drops old keys and skips responses from before them", () => {
    const store = UsageStore.memory();
    const now = H + 200 * 86_400;
    const old = now - USAGE_SEEN_KEEP_S - 86_400;
    store.apply("/a.jsonl", "/root", MARK, [rec({ key: "k-old", ts: old }), rec({ key: "k-new", ts: now - 60 })]);
    // Before the first whole read nothing prunes: the backfill counts history of any age.
    expect(store.prune(now)).toBe(false);
    store.markBackfilled(now);
    expect(store.prune(now)).toBe(true);
    expect(store.prune(now + 60)).toBe(false);
    // A resumed session's copy of the old response: its key is gone, and the horizon skips it.
    expect(store.apply("/b.jsonl", "/root", MARK, [rec({ key: "k-old", ts: old })])).toBe(0);
    expect(store.apply("/b.jsonl", "/root", MARK, [rec({ key: "k-new", ts: now - 60 })])).toBe(0);
    expect(store.apply("/b.jsonl", "/root", MARK, [rec({ key: "k-fresh", ts: now })])).toBe(1);
  });

  test("on disk: owner-only, and the epoch and backfill survive a reopen", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usage-store-"));
    cleanups.push(dir);
    const path = join(dir, "state", "usage.sqlite");
    const store = await UsageStore.open(path);
    store.apply("/a.jsonl", "/root", MARK, [rec({ key: "k1" })]);
    store.markBackfilled(H);
    const { epoch } = store;
    const last = store.page(0).rows.at(-1)?.q ?? 0;
    store.close();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const again = await UsageStore.open(path);
    expect(again.epoch).toBe(epoch);
    expect(again.backfilled).toBe(true);
    expect(again.apply("/a.jsonl", "/root", MARK, [rec({ key: "k1" })])).toBe(0);
    // The sequence continues past the last row written before the close.
    again.apply("/a.jsonl", "/root", MARK, [rec({ key: "k2" })]);
    expect(again.page(last).rows.map((row) => row.req)).toEqual([2]);
    again.close();
    // Another file is another epoch: a reader starts over.
    const other = UsageStore.memory();
    expect(other.epoch).not.toBe(epoch);
    other.close();
  });
});
