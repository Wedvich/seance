import { readdir, readFile, readlink, stat } from "node:fs/promises";
import { mapLimit } from "./concurrency.ts";
import { exec } from "./exec.ts";
import { isLineage, LINEAGE_ENV, lineageScope, type Ended, type LeftoverReason } from "./lineage.ts";
import { noServer, tmux } from "./tmux.ts";

/**
 * Leftover processes: what a closed session leaves running — dev servers, MCP servers, watchers, background shells —
 * once nothing of it owns them (DESIGN.md, "Leftover processes"). Every spawn's pane gets a lineage in its environment
 * (`LINEAGE_ENV`), which every process it starts inherits through nohup, setsid and `&` alike; a process carrying a
 * lineage no live pane carries belongs to a session that ended. This module only lists, picks and signals: it never
 * removes a worktree, a transcript or anything else on disk, so a closed session stays exactly as resumable.
 */

/** How long a signalled process gets to exit before the next signal. */
export const LEFTOVER_WAIT_MS = 2_000;
const POLL_MS = 100;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  /** Opaque start time: with the pid, one process across pid reuse. */
  readonly start: string;
  /** Its `LINEAGE_ENV`, or null: none, or an environment this user cannot read (macOS hides a platform binary's). */
  readonly lineage: string | null;
  /** Reparented to pid 1, this user's `systemd --user` or (WSL2) a root `init`: nothing that started it waits on it any more. */
  readonly orphan: boolean;
  /** A tmux process (server or client): what runs under one is in a live pane of some server. */
  readonly tmux: boolean;
}

/** tmux's name in `comm` or argv[0]; a server may retitle itself `tmux: server`. */
export function isTmuxName(name: string): boolean {
  const base = name.slice(name.lastIndexOf("/") + 1);
  return base === "tmux" || base.startsWith("tmux:");
}

export interface Cwd {
  readonly path: string;
  /** Linux names a removed directory `<path> (deleted)`; macOS names the old path, which then no longer exists. */
  readonly deleted: boolean;
}

/** The host's process table and signals; injected so reap's and despawn's tests never signal the developer's own. */
export interface ProcessSeams {
  /** This user's live processes, zombies left out; null when the table can't be read (nothing is then picked). */
  readonly list: () => Promise<readonly ProcessRow[] | null>;
  /** Every live pane's own pid on this daemon's tmux server; empty with no server; null when tmux gave no answer. */
  readonly panes: () => Promise<readonly number[] | null>;
  readonly cwds: (pids: readonly number[]) => Promise<ReadonlyMap<number, Cwd>>;
  readonly signal: (pid: number, signal: "SIGTERM" | "SIGKILL") => void;
  /** Whether a pid names any process (`kill(pid, 0)`): no table read, and no word on which process it names. */
  readonly exists: (pid: number) => boolean;
}

export interface Leftover {
  readonly pid: number;
  readonly start: string;
  readonly reason: LeftoverReason;
}

export interface Identity {
  readonly pid: number;
  readonly start: string;
}

export const NOTHING_ENDED: Ended = { count: 0, killed: 0, reasons: {} };

/** What no sweep may touch: live sessions' processes and lineages, and this daemon with its ancestors. */
export interface Owned {
  readonly lineages: ReadonlySet<string>;
  /** Every process in a live pane's tree. */
  readonly live: ReadonlySet<number>;
  /** This daemon and its ancestors: one started inside a session carries that session's lineage. */
  readonly guarded: ReadonlySet<number>;
  readonly scope: string;
}

function childrenOf(rows: readonly ProcessRow[]): ReadonlyMap<number, readonly number[]> {
  const children = new Map<number, number[]>();
  for (const row of rows) {
    const list = children.get(row.ppid);
    if (list === undefined) children.set(row.ppid, [row.pid]);
    else list.push(row.pid);
  }
  return children;
}

/** `root` and every process below it, by parent links in one table read. */
export function treeOf(rows: readonly ProcessRow[], root: number): readonly ProcessRow[] {
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const children = childrenOf(rows);
  const seen = new Set<number>();
  const queue = [root];
  for (let pid = queue.pop(); pid !== undefined; pid = queue.pop()) {
    if (seen.has(pid)) continue;
    seen.add(pid);
    queue.push(...(children.get(pid) ?? []));
  }
  return [...seen].flatMap((pid) => byPid.get(pid) ?? []);
}

export function ownership(rows: readonly ProcessRow[], panes: readonly number[], self: number, scope: string): Owned {
  const live = new Set<number>();
  const lineages = new Set<string>();
  // Panes this daemon's server listed, and everything under any tmux process in the same snapshot: every live pane's
  // process is a tmux server's child, so a session stays live even when the pane list asked another server (`$TMUX`
  // in a hand-run `seance reap`) or got "no server" from a live one whose socket file was unlinked.
  const roots = [...panes, ...rows.flatMap((row) => (row.tmux ? [row.pid] : []))];
  for (const root of roots) {
    for (const row of treeOf(rows, root)) {
      live.add(row.pid);
      if (row.lineage !== null) lineages.add(row.lineage);
    }
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  const guarded = new Set<number>();
  for (let pid: number | undefined = self; pid !== undefined && pid > 1 && !guarded.has(pid);) {
    guarded.add(pid);
    pid = byPid.get(pid)?.ppid;
  }
  // Its own children too: an adapter, or the `tmux new-window -e SEANCE_LINEAGE=…` client whose argv `ps -E` reads as
  // a lineage no pane carries yet.
  for (const row of treeOf(rows, self)) guarded.add(row.pid);
  return { lineages, live, guarded, scope };
}

/** A lineage of this daemon's scope that no live pane carries: its session has ended. */
function endedLineage(lineage: string | null, owned: Owned): boolean {
  return lineage !== null && lineage.startsWith(`${owned.scope}.`) && !owned.lineages.has(lineage);
}

function touchable(row: ProcessRow, owned: Owned): boolean {
  return !owned.live.has(row.pid) && !owned.guarded.has(row.pid);
}

/**
 * Every process of an ended lineage, then each process of `tree` (a closed pane's descendants, read before it closed)
 * that is still the same process, carries no lineage or an ended one, and is in no live pane's tree. A process
 * carrying another scope's lineage is never picked: that server's sessions are not this daemon's to judge.
 */
export function pickLeftovers(rows: readonly ProcessRow[], owned: Owned, tree: readonly Identity[] = []): Leftover[] {
  const picked = new Map<number, Leftover>();
  for (const row of rows) {
    if (endedLineage(row.lineage, owned) && touchable(row, owned)) {
      picked.set(row.pid, { pid: row.pid, start: row.start, reason: "lineage" });
    }
  }
  const byPid = new Map(rows.map((row) => [row.pid, row]));
  for (const id of tree) {
    const row = byPid.get(id.pid);
    if (row === undefined || row.start !== id.start || picked.has(row.pid) || !touchable(row, owned)) continue;
    if (row.lineage !== null && !endedLineage(row.lineage, owned)) continue;
    picked.set(row.pid, { pid: row.pid, start: row.start, reason: "tree" });
  }
  return [...picked.values()];
}

/** Whether `path` is `dir` or below it. */
function within(dir: string, path: string): boolean {
  return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

/**
 * Orphans with no lineage of a live session that sit in a worktree reap just removed (`removed`), or in a directory
 * that is gone under one of `worktreeRoots` (each clone's `.claude/worktrees`): processes of sessions closed before
 * lineages existed, or that scrubbed their environment. Only reparented ones: a process whose parent still waits on
 * it (the owner's own shell, an editor) is not a leftover, whatever its directory.
 */
export async function pickWorktreeOrphans(
  rows: readonly ProcessRow[],
  owned: Owned,
  seams: Pick<ProcessSeams, "cwds">,
  removed: readonly string[],
  worktreeRoots: readonly string[],
  exists: (path: string) => Promise<boolean> = pathExists,
): Promise<Leftover[]> {
  const candidates = rows.filter(
    (row) => row.orphan && touchable(row, owned) && (row.lineage === null || endedLineage(row.lineage, owned)),
  );
  if (candidates.length === 0 || (removed.length === 0 && worktreeRoots.length === 0)) return [];
  const cwds = await seams.cwds(candidates.map((row) => row.pid));
  const picked: Leftover[] = [];
  for (const row of candidates) {
    const cwd = cwds.get(row.pid);
    if (cwd === undefined) continue;
    if (removed.some((dir) => within(dir, cwd.path))) {
      picked.push({ pid: row.pid, start: row.start, reason: "worktree-removed" });
      continue;
    }
    const root = worktreeRoots.find((dir) => within(dir, cwd.path) && cwd.path !== dir);
    // oxlint-disable-next-line no-await-in-loop -- one stat for the few orphans under a worktree root
    if (root !== undefined && (cwd.deleted || !(await exists(cwd.path)))) {
      picked.push({ pid: row.pid, start: row.start, reason: "worktree-gone" });
    }
  }
  return picked;
}

async function pathExists(path: string): Promise<boolean> {
  return (await stat(path).catch(() => null)) !== null;
}

/** Of `ids`, those the table still shows as the same process; none when it can't be read (no signal on a guess). */
async function stillSame(seams: ProcessSeams, ids: readonly Identity[]): Promise<Identity[]> {
  const rows = await seams.list();
  if (rows === null) return [];
  const now = new Set(rows.map((row) => `${row.pid}:${row.start}`));
  return ids.filter((id) => now.has(`${id.pid}:${id.start}`));
}

/**
 * Waits up to `waitMs` for `ids` to exit, then names those still the same process. The wait polls only the pids
 * (`exists`): a full table read is a `ps -E` of every process's environment on macOS, so it is read once, at the end,
 * and only when a pid is still taken. A pid reused meanwhile, or a zombie no parent reaped yet, only holds the wait to
 * its end; the read then tells it apart from a survivor.
 */
async function survivors(seams: ProcessSeams, ids: readonly Identity[], waitMs: number): Promise<Identity[]> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const taken = ids.filter((id) => seams.exists(id.pid));
    if (taken.length === 0) return [];
    if (Date.now() >= deadline) return stillSame(seams, taken);
    // oxlint-disable-next-line no-await-in-loop -- polling
    await Bun.sleep(POLL_MS);
  }
}

export function tallyReasons(picks: readonly Leftover[]): Partial<Record<LeftoverReason, number>> {
  const reasons: Partial<Record<LeftoverReason, number>> = {};
  for (const pick of picks) reasons[pick.reason] = (reasons[pick.reason] ?? 0) + 1;
  return reasons;
}

/**
 * SIGTERM each still the same process, then SIGKILL whichever still is after `waitMs`. Re-read first: picks can be
 * seconds old (reap's `lsof` runs between), and a pid that exited since may name another process by now.
 */
export async function endLeftovers(
  seams: ProcessSeams,
  picks: readonly Leftover[],
  waitMs: number = LEFTOVER_WAIT_MS,
): Promise<Ended> {
  if (picks.length === 0) return NOTHING_ENDED;
  const current = await stillSame(seams, picks);
  const still = new Set(current.map((id) => `${id.pid}:${id.start}`));
  const targets = picks.filter((pick) => still.has(`${pick.pid}:${pick.start}`));
  if (targets.length === 0) return NOTHING_ENDED;
  for (const pick of targets) seams.signal(pick.pid, "SIGTERM");
  const stubborn = await survivors(seams, targets, waitMs);
  for (const id of stubborn) seams.signal(id.pid, "SIGKILL");
  return { count: targets.length, killed: stubborn.length, reasons: tallyReasons(targets) };
}

/**
 * The table read before the panes: a process listed then was started in a pane that existed then, so a spawn landing
 * between the two reads can never have its own processes read as an ended session's. Null when either read failed.
 */
export async function readOwnership(
  seams: ProcessSeams,
): Promise<{ readonly rows: readonly ProcessRow[]; readonly owned: Owned } | null> {
  const rows = await seams.list();
  if (rows === null) return null;
  const panes = await seams.panes();
  if (panes === null) return null;
  return { rows, owned: ownership(rows, panes, process.pid, lineageScope()) };
}

/** Ends every process of an ended lineage, and what of `tree` is left; null when the table or tmux gave no answer. */
export async function sweepLeftoverProcesses(
  seams: ProcessSeams,
  tree: readonly Identity[] = [],
  waitMs: number = LEFTOVER_WAIT_MS,
): Promise<Ended | null> {
  const read = await readOwnership(seams);
  if (read === null) return null;
  return endLeftovers(seams, pickLeftovers(read.rows, read.owned, tree), waitMs);
}

/** A live pane's process tree, read before its close: what escapes its lineage (an `env -i`) is still found by this. */
export async function snapshotTree(seams: ProcessSeams, panePid: number): Promise<readonly Identity[]> {
  const rows = await seams.list();
  return rows === null ? [] : treeOf(rows, panePid).map(({ pid, start }) => ({ pid, start }));
}

// --- the host's table ---

function lineageIn(entries: Iterable<string>): string | null {
  let found: string | null = null;
  const prefix = `${LINEAGE_ENV}=`;
  for (const entry of entries) {
    if (!entry.startsWith(prefix)) continue;
    const value = entry.slice(prefix.length);
    found = isLineage(value) ? value : null;
  }
  return found;
}

interface LinuxStat {
  readonly pid: number;
  readonly comm: string;
  readonly state: string;
  readonly ppid: number;
  readonly start: string;
}

/** Pure parser over `/proc/<pid>/stat` — exported for unit tests. The comm may hold spaces and parens. */
export function parseProcStat(text: string): LinuxStat | null {
  const open = text.indexOf("(");
  const close = text.lastIndexOf(")");
  if (open < 0 || close < open) return null;
  const pid = Number(text.slice(0, open).trim());
  const fields = text.slice(close + 2).split(" ");
  // fields[0] is field 3 (state), [1] field 4 (ppid), [19] field 22 (starttime).
  const state = fields[0];
  const ppid = Number(fields[1]);
  const start = fields[19];
  if (!Number.isSafeInteger(pid) || state === undefined || !Number.isSafeInteger(ppid) || start === undefined) {
    return null;
  }
  return { pid, comm: text.slice(open + 1, close), state, ppid, start };
}

async function linuxList(): Promise<readonly ProcessRow[] | null> {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  let names: string[];
  try {
    names = await readdir("/proc");
  } catch {
    return null;
  }
  const pids = names.filter((name) => /^\d+$/u.test(name));
  const stats = await mapLimit(pids, 32, async (pid) => {
    const [text, info] = await Promise.all([
      readFile(`/proc/${pid}/stat`, "utf8").catch(() => null),
      stat(`/proc/${pid}`).catch(() => null),
    ]);
    const parsed = text === null ? null : parseProcStat(text);
    return parsed === null || info === null ? null : { ...parsed, uid: info.uid };
  });
  const all = stats.flatMap((entry) => (entry === null ? [] : [entry]));
  // WSL2 without systemd reparents to its session's `/init`, never pid 1.
  const reapers = new Set(
    all.flatMap((p) => ((p.comm === "systemd" && p.uid === uid) || (p.comm === "init" && p.uid === 0) ? [p.pid] : [])),
  );
  const own = all.filter((p) => p.uid === uid && p.state !== "Z" && p.state !== "X");
  return mapLimit(own, 32, async (p) => {
    const environ = await readFile(`/proc/${p.pid}/environ`, "utf8").catch(() => "");
    return {
      pid: p.pid,
      ppid: p.ppid,
      start: p.start,
      lineage: lineageIn(environ.split("\0")),
      orphan: p.ppid === 1 || reapers.has(p.ppid),
      tmux: isTmuxName(p.comm),
    };
  });
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\d+:\d+:\d+\s+\d+)\s?(.*)$/u;

/**
 * Pure parser over `ps -wwE -o pid=,ppid=,state=,lstart=,command=` — exported for unit tests. macOS appends a
 * process's environment to its command, space-separated, for this user's processes that are not platform binaries;
 * the last `SEANCE_LINEAGE=` word is the environment's, since the environment follows the argv. The command is read
 * for nothing else and never leaves this function.
 */
export function parsePs(raw: string): readonly ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of raw.split("\n")) {
    const match = PS_LINE.exec(line);
    if (match === null) continue;
    const state = match[3] ?? "";
    if (state.startsWith("Z")) continue;
    const ppid = Number(match[2]);
    const command = match[5] ?? "";
    rows.push({
      pid: Number(match[1]),
      ppid,
      start: (match[4] ?? "").replaceAll(/\s+/gu, " "),
      lineage: lineageIn(command.split(" ")),
      orphan: ppid === 1,
      tmux: isTmuxName(command.split(" ", 1)[0] ?? ""),
    });
  }
  return rows;
}

async function darwinList(): Promise<readonly ProcessRow[] | null> {
  const uid = process.getuid?.();
  if (uid === undefined) return null;
  const ps = await exec(["ps", "-U", String(uid), "-wwE", "-o", "pid=,ppid=,state=,lstart=,command="], {
    timeoutMs: 10_000,
    env: { LC_ALL: "C" },
  });
  return ps.exitCode === 0 ? parsePs(ps.stdout) : null;
}

/** Pure parser over `lsof -a -d cwd -F pn` — exported for unit tests. */
export function parseLsofCwds(raw: string): ReadonlyMap<number, Cwd> {
  const cwds = new Map<number, Cwd>();
  let pid: number | null = null;
  for (const line of raw.split("\n")) {
    if (line.startsWith("p")) pid = Number(line.slice(1));
    else if (line.startsWith("n") && pid !== null && line.startsWith("n/")) {
      cwds.set(pid, { path: line.slice(1), deleted: false });
    }
  }
  return cwds;
}

async function darwinCwds(pids: readonly number[]): Promise<ReadonlyMap<number, Cwd>> {
  if (pids.length === 0) return new Map();
  // Exit 1 whenever a listed pid exited since `ps`; what it did print still holds.
  const result = await exec(["lsof", "-nP", "-a", "-d", "cwd", "-F", "pn", "-p", pids.join(",")], {
    timeoutMs: 30_000,
  });
  return parseLsofCwds(result.stdout);
}

const DELETED_SUFFIX = " (deleted)";

async function linuxCwds(pids: readonly number[]): Promise<ReadonlyMap<number, Cwd>> {
  const entries = await mapLimit(pids, 32, async (pid) => {
    const link = await readlink(`/proc/${pid}/cwd`).catch(() => null);
    if (link === null) return null;
    const deleted = link.endsWith(DELETED_SUFFIX);
    return [pid, { path: deleted ? link.slice(0, -DELETED_SUFFIX.length) : link, deleted }] as const;
  });
  return new Map(entries.flatMap((entry) => (entry === null ? [] : [entry])));
}

async function tmuxPanePids(): Promise<readonly number[] | null> {
  const result = await tmux(["list-panes", "-a", "-F", "#{pane_pid} #{pane_dead}"]);
  if (result.exitCode !== 0) return (await noServer(result)) ? [] : null;
  return result.stdout.split("\n").flatMap((line) => {
    const [pid, dead] = line.trim().split(" ");
    const n = Number(pid);
    // A dead pane's pid is long reaped and may name an unrelated process by now (`despawn.ts`).
    return dead === "0" && Number.isSafeInteger(n) && n > 0 ? [n] : [];
  });
}

function signalQuietly(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, signal);
  } catch {
    // already gone
  }
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM: taken, by a process this user can't signal (a pid reused by another user's).
    return err instanceof Error && "code" in err && err.code === "EPERM";
  }
}

/** The host's seams: `/proc` on Linux, `ps -E` and `lsof` on macOS; null elsewhere (nothing is ever swept there). */
export function platformProcesses(): ProcessSeams | null {
  if (process.platform === "linux") {
    return { list: linuxList, panes: tmuxPanePids, cwds: linuxCwds, signal: signalQuietly, exists: pidExists };
  }
  if (process.platform === "darwin") {
    return { list: darwinList, panes: tmuxPanePids, cwds: darwinCwds, signal: signalQuietly, exists: pidExists };
  }
  return null;
}
