import { afterAll, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { UsageRow } from "@seance/shared";
import { USAGE_ARCHIVE_SCHEMA_VERSION, UsageArchive } from "./usage-archive.ts";

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((dir) => rm(dir, { recursive: true, force: true })));
});

const H = 1_764_583_200;

function row(fields: Partial<UsageRow>): UsageRow {
  return {
    h: H,
    ag: "claude",
    x: "default",
    ac: "account:ab",
    e: "cli",
    m: "claude-opus-5-5",
    p: "github.com/o/r",
    in: 10,
    out: 1,
    cw5: 0,
    cw1: 0,
    cr: 0,
    req: 1,
    ses: 1,
    q: 1,
    ...fields,
  };
}

async function file(): Promise<{ readonly path: string; readonly archive: UsageArchive }> {
  const dir = await mkdtemp(join(tmpdir(), "usage-archive-"));
  dirs.push(dir);
  const path = join(dir, "usage.sqlite");
  return { path, archive: await UsageArchive.open(path) };
}

interface Hourly {
  readonly machine: string;
  readonly h: number;
  readonly p: string;
  readonly req: number;
}

function hourly(path: string): Hourly[] {
  const db = new Database(path, { readonly: true });
  try {
    return db.query<Hourly, []>("SELECT machine, h, p, req FROM usage_hourly ORDER BY machine, h, p").all();
  } finally {
    db.close();
  }
}

describe("UsageArchive", () => {
  test("a row is replaced only by a later version of itself, and the epoch's cursor moves with its page", async () => {
    const { path, archive } = await file();
    expect(archive.mark("dev-a")).toBeNull();
    archive.write("dev-a", "e1", [row({ q: 5, req: 3 }), row({ h: H + 3600, q: 6 })], H);
    expect(archive.mark("dev-a")).toEqual({ epoch: "e1", q: 6 });
    // A page re-sent after a lost reply carries the same or older versions: nothing moves back.
    archive.write("dev-a", "e1", [row({ q: 4, req: 1 })], H);
    archive.write("dev-a", "e1", [row({ q: 9, req: 7 })], H);
    expect(archive.mark("dev-a")).toEqual({ epoch: "e1", q: 9 });
    expect(hourly(path)).toEqual([
      { machine: "dev-a", h: H, p: "github.com/o/r", req: 7 },
      { machine: "dev-a", h: H + 3600, p: "github.com/o/r", req: 1 },
    ]);
    expect(archive.rowCount()).toBe(2);
    archive.close();
    expect((await stat(path)).mode & 0o777).toBe(0o600);
  });

  test("a lost daemon store's new epoch keeps the old one's rows, and each hour reads from the epoch counting most", async () => {
    const { path, archive } = await file();
    // The old store counted an hour whose transcripts the machine has since deleted, and one still on disk.
    archive.write("dev-a", "old", [row({ h: H, q: 1, req: 5 }), row({ h: H + 3600, q: 2, req: 2 })], H);
    archive.write("dev-a", "old", [row({ h: H, q: 3, req: 5, in: 50 })], H);
    // The new one re-read only what is still on disk, named its project apart, and counted on past the old.
    archive.write("dev-a", "new", [row({ h: H + 3600, q: 1, req: 4, in: 40, p: "(home)" })], H + 7200);
    expect(archive.mark("dev-a")).toEqual({ epoch: "new", q: 1 });
    expect(archive.cursorOf("dev-a", "old")).toBe(3);
    expect(archive.cursorOf("dev-a", "unseen")).toBe(0);
    expect(hourly(path)).toEqual([
      { machine: "dev-a", h: H, p: "github.com/o/r", req: 5 },
      // Not both projects: the hour is the new epoch's, whole.
      { machine: "dev-a", h: H + 3600, p: "(home)", req: 4 },
    ]);
    // A tie goes to the newest epoch.
    archive.write("dev-a", "newer", [row({ h: H, q: 1, req: 9, in: 50, p: "(tmp)" })], H + 7200);
    expect(hourly(path)[0]).toEqual({ machine: "dev-a", h: H, p: "(tmp)", req: 9 });
    archive.close();
  });

  test("an empty page still records its epoch, so the next round asks that one", () => {
    const archive = UsageArchive.memory();
    archive.write("dev-a", "e1", [row({ q: 4 })], H);
    archive.write("dev-a", "e2", [], H);
    expect(archive.mark("dev-a")).toEqual({ epoch: "e2", q: 0 });
    expect(archive.mark("dev-b")).toBeNull();
    archive.close();
  });

  test("a file from a newer build is refused, not migrated down", async () => {
    const { path, archive } = await file();
    archive.close();
    const db = new Database(path);
    db.exec(`PRAGMA user_version = ${USAGE_ARCHIVE_SCHEMA_VERSION + 1}`);
    db.close();
    await expect(UsageArchive.open(path)).rejects.toThrow("update the archivist");
  });
});
