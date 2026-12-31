import { lstat, readdir, readlink, stat } from "node:fs/promises";
import { join } from "node:path";
import { mapLimit } from "./concurrency.ts";
import { exec } from "./exec.ts";
import { canonical } from "./gitdir.ts";

/**
 * Worktrees a session made in its own scratchpad (DESIGN.md, Reap, "Scratchpad worktrees"): where scratchpads are, and
 * whether one is in use. A running session keeps its cwd elsewhere and names these only in scripts, so neither a pane's
 * cwd nor git's own files say one is busy: what does is a recent write anywhere in it, ignored build output included,
 * or a process with a file open there. Read-only; nothing here is logged.
 */

/**
 * Where Claude Code keeps every session's temp dir: `/tmp/claude-<uid>` on Linux, WSL and macOS (there really
 * `/private/tmp`). A session under its own `CLAUDE_CODE_TMPDIR` is not found, which only keeps its worktrees.
 */
export async function claudeTempRoots(): Promise<readonly string[]> {
  const uid = process.getuid?.();
  return uid === undefined ? [] : [await canonical(`/tmp/claude-${uid}`)];
}

const SHORT_ID = /^[A-Za-z0-9_-]+$/u;
const SESSION_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;

/**
 * Whether `real` (a real path) is strictly below a session's scratchpad: `<root>/s/<id>/scratchpad/…`, or the older
 * `<root>/<project-slug>/<session-uuid>/scratchpad/…`. Anything else under a root is not a session's to throw away.
 */
export function inScratchpad(real: string, roots: readonly string[]): boolean {
  return roots.some((root) => {
    if (!real.startsWith(`${root}/`)) return false;
    const [first = "", id = "", dir, below] = real.slice(root.length + 1).split("/");
    if (dir !== "scratchpad" || below === undefined || below === "") return false;
    return first === "s" ? SHORT_ID.test(id) : first !== "" && SESSION_UUID.test(id);
  });
}

const STAT_CONCURRENCY = 32;
/** What reap's own stop of a nested clone's daemon removes (CMake's `_deps`, each with one): not a use of the tree. */
const MONITOR_FILE = "fsmonitor--daemon";

/**
 * Whether anything in the tree was written at or after `cutoff`: every file and directory by mtime, links not followed,
 * stopping at the first. An entry that went away while it was read is a write; any other failure is `unreadable`.
 * Not ctime: a pnpm store's hardlinks move it from any other install. Not a nested `.git` directory's own time, which
 * its daemon's socket moves; git use there still writes the index, HEAD or a log.
 */
export async function writtenSince(dir: string, cutoff: number): Promise<"written" | "quiet" | "unreadable"> {
  const queue = [dir];
  try {
    if ((await lstat(dir)).mtimeMs >= cutoff) return "written";
    for (let current = queue.pop(); current !== undefined; current = queue.pop()) {
      const parent = current;
      // oxlint-disable-next-line no-await-in-loop -- one directory at a time bounds what is held open
      const entries = (await readdir(parent, { withFileTypes: true })).filter(
        (entry) => !entry.name.startsWith(MONITOR_FILE),
      );
      // oxlint-disable-next-line no-await-in-loop
      const times = await mapLimit(entries, STAT_CONCURRENCY, async (entry) =>
        entry.name === ".git" && entry.isDirectory() ? 0 : (await lstat(join(parent, entry.name))).mtimeMs,
      );
      if (times.some((time) => time >= cutoff)) return "written";
      for (const entry of entries) if (entry.isDirectory()) queue.push(join(parent, entry.name));
    }
    return "quiet";
  } catch (err) {
    return err instanceof Error && "code" in err && err.code === "ENOENT" ? "written" : "unreadable";
  }
}

/** Every absolute path this user's processes hold (cwd, executable, open files), by pid; null when it can't be read. */
export type OpenPaths = () => Promise<ReadonlyMap<number, readonly string[]> | null>;

async function linuxOpenPaths(): Promise<ReadonlyMap<number, readonly string[]> | null> {
  const uid = process.getuid?.();
  const names = await readdir("/proc").catch(() => null);
  if (names === null || uid === undefined) return null;
  const pids = names.filter((name) => /^\d+$/u.test(name));
  const held = await mapLimit(pids, STAT_CONCURRENCY, async (pid) => {
    const proc = `/proc/${pid}`;
    if ((await stat(proc).catch(() => null))?.uid !== uid) return null;
    // A process that hides these from its own user (non-dumpable: an ssh-agent) reads as holding none: there is always
    // one, so refusing on it would keep every worktree.
    const fds = await readdir(`${proc}/fd`).catch(() => [] as string[]);
    const links = [`${proc}/cwd`, `${proc}/exe`, ...fds.map((fd) => `${proc}/fd/${fd}`)];
    const targets = await Promise.all(links.map((link) => readlink(link).catch(() => "")));
    return [Number(pid), targets.filter((target) => target.startsWith("/"))] as const;
  });
  return new Map(held.flatMap((entry) => (entry === null ? [] : [entry])));
}

/** Pure parser over `lsof -F pn` — exported for unit tests. */
export function parseOpenPaths(raw: string): ReadonlyMap<number, readonly string[]> {
  const open = new Map<number, string[]>();
  let paths: string[] = [];
  for (const line of raw.split("\n")) {
    if (line.startsWith("p")) {
      paths = [];
      open.set(Number(line.slice(1)), paths);
    } else if (line.startsWith("n/")) paths.push(line.slice(1));
  }
  return open;
}

async function darwinOpenPaths(): Promise<ReadonlyMap<number, readonly string[]> | null> {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const result = await exec(["lsof", "-nP", "-w", "-u", String(uid), "-F", "pn"], { timeoutMs: 60_000 });
  // Exit 1 also when a process exited under it; what it printed still holds. This process is always in a real answer.
  const open = parseOpenPaths(result.stdout);
  return result.timedOut || !open.has(process.pid) ? null : open;
}

/** Null (nothing can be judged, so everything is kept) on any other platform. */
export const platformOpenPaths: OpenPaths = () => {
  if (process.platform === "linux") return linuxOpenPaths();
  if (process.platform === "darwin") return darwinOpenPaths();
  return Promise.resolve(null);
};
