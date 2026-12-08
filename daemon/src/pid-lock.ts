import { readFileSync, unlinkSync } from "node:fs";
import { link, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { processStart } from "./peer.ts";
import { pidAlive } from "./state.ts";

/** The lock is held by a live process: `pid` names it, null when contenders kept it changing hands under the read. */
export class LockHeld extends Error {
  constructor(readonly pid: number | null) {
    super(pid === null ? "held" : `held by pid ${pid}`);
    this.name = "LockHeld";
  }
}

const ACQUIRE_ATTEMPTS = 5;

export interface PidLock {
  /** Synchronous so a `process.on("exit")` handler can call it. Unlinks only a file that still names this holder. */
  readonly release: () => void;
}

let stagedSeq = 0;

/**
 * `<pid> <start>`: the start time is what tells this process from a later one given the same pid. The lock files live
 * on disk, not tmpfs, so after a reboot a bare pid can name some unrelated process and hold the lock forever.
 */
function ownContent(): string {
  return `${process.pid} ${processStart(process.pid) ?? "-"}`;
}

/**
 * The live holder's pid, or null when the file names nothing alive. A file with no start time (one written before the
 * start was recorded, or where nothing reads it) falls back to whether the pid is alive.
 */
function liveHolder(raw: string): number | null {
  const [pidField, start] = raw.trim().split(" ");
  const pid = Number(pidField);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  if (start === undefined || start === "-") return pidAlive(pid) ? pid : null;
  return processStart(pid) === start ? pid : null;
}

/**
 * Removes the stale file that read as `raw`. A bare unlink races: a contender that judged the same file stale may have
 * replaced it with its own fresh lock between our read and our unlink, and both would then hold. So the file is moved
 * aside first and checked: one that no longer reads as `raw` is that contender's, put back, and the lock is held.
 */
async function clearStale(path: string, raw: string, aside: string): Promise<void> {
  try {
    await rename(path, aside);
  } catch {
    return; // already gone: the caller's retry links
  }
  const moved = await readFile(aside, "utf8").catch(() => null);
  if (moved === null || moved === raw) {
    await unlink(aside).catch(() => {});
    return;
  }
  await link(aside, path).catch(() => {});
  await unlink(aside).catch(() => {});
  throw new LockHeld(liveHolder(moved));
}

/**
 * Takes the lock at `path` or throws `LockHeld`. Taken by `link`ing a file that already holds the holder, so creating
 * it is the test and no contender ever reads it empty (an `O_EXCL` create then a write would read as a dead holder in
 * between, and be stolen); a file whose holder is gone is a crashed run's, and is taken over. Callers in one process
 * contend like separate processes: the second finds this pid alive and is refused.
 */
export async function acquirePidLock(path: string): Promise<PidLock> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const content = ownContent();
  // Unique per call: two in-process callers sharing a name would unlink each other's staged file mid-`link`.
  stagedSeq += 1;
  const staged = `${path}.${process.pid}.${stagedSeq}`;
  await writeFile(staged, content, { mode: 0o600 });
  try {
    for (let attempt = 1; ; attempt++) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- a retry follows only a holder that is gone
        await link(staged, path);
        break;
      } catch (err) {
        if (!(err instanceof Error && "code" in err && err.code === "EEXIST")) throw err;
      }
      // oxlint-disable-next-line no-await-in-loop
      const raw = await readFile(path, "utf8").catch(() => null);
      const holder = raw === null ? null : liveHolder(raw);
      if (holder !== null) throw new LockHeld(holder);
      // Contenders keep taking and releasing it between our link and read: busy, holder unknown, rather than spin.
      if (attempt >= ACQUIRE_ATTEMPTS) throw new LockHeld(null);
      // Gone between the link and the read (released): retry without clearing, which could take a fresh holder's.
      // oxlint-disable-next-line no-await-in-loop
      if (raw !== null) await clearStale(path, raw, `${staged}.stale`);
    }
  } finally {
    await unlink(staged).catch(() => {});
  }
  let held = true;
  return {
    release: (): void => {
      if (!held) return;
      held = false;
      try {
        // Not ours any more when a contender judged us dead and took it over: leave theirs alone.
        if (readFileSync(path, "utf8") === content) unlinkSync(path);
      } catch {
        // already gone
      }
    },
  };
}
