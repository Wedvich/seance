import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { processStart } from "./peer.ts";
import { acquirePidLock, LockHeld } from "./pid-lock.ts";

// A pid no process holds: what a killed holder leaves behind.
const DEAD_PID = 2147483646;

describe("acquirePidLock", () => {
  let dir: string;
  let path: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "seance-pid-lock-"));
    path = join(dir, "run", "x.lock");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const refusal = async (): Promise<unknown> =>
    acquirePidLock(path).then(
      () => null,
      (err: unknown) => err,
    );

  test("a live holder refuses the next, naming its pid; release frees it", async () => {
    const lock = await acquirePidLock(path);
    expect(await refusal()).toEqual(new LockHeld(process.pid));
    lock.release();
    expect(await Bun.file(path).exists()).toBe(false);
    (await acquirePidLock(path)).release();
  });

  test("another live process's lock refuses", async () => {
    const child = Bun.spawn(["sleep", "60"]);
    try {
      const start = processStart(child.pid);
      expect(start).not.toBeNull();
      await acquirePidLock(path).then((lock) => lock.release());
      await writeFile(path, `${child.pid} ${start}`);
      expect(await refusal()).toEqual(new LockHeld(child.pid));
    } finally {
      child.kill();
      await child.exited;
    }
  });

  test("a lock whose holder is gone is taken over: dead pid, pid reused by a later process, garbage", async () => {
    for (const stale of [`${DEAD_PID} 123`, `${DEAD_PID}`, `${process.pid} not-our-start`, "", "garbage"]) {
      // oxlint-disable-next-line no-await-in-loop -- one stale file at a time on the one path
      await acquirePidLock(path).then((lock) => lock.release());
      // oxlint-disable-next-line no-await-in-loop
      await writeFile(path, stale);
      // oxlint-disable-next-line no-await-in-loop
      const lock = await acquirePidLock(path);
      // oxlint-disable-next-line no-await-in-loop
      expect(await readFile(path, "utf8")).toBe(`${process.pid} ${processStart(process.pid) ?? "-"}`);
      lock.release();
    }
  });

  test("a bare live pid (no start recorded) still holds", async () => {
    await acquirePidLock(path).then((lock) => lock.release());
    await writeFile(path, String(process.pid));
    expect(await refusal()).toEqual(new LockHeld(process.pid));
  });

  test("release leaves a lock another holder took over", async () => {
    const lock = await acquirePidLock(path);
    await writeFile(path, `${DEAD_PID} other`);
    lock.release();
    expect(await readFile(path, "utf8")).toBe(`${DEAD_PID} other`);
  });
});
