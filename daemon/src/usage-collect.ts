import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { RepoEntry, USAGE_AGENTS } from "@seance/shared";
import { DEFAULT_EXCLAVE, EXCLAVE_NAME, configAccountId, exclaveConfigFile } from "./exclaves.ts";
import { log as daemonLog } from "./log.ts";
import { ProjectNames } from "./usage-projects.ts";
import {
  claudeEvents,
  codexEvents,
  parseCodexFileState,
  CODEX_FILE_START,
  type CodexFileState,
  type UsageEvent,
} from "./usage-read.ts";
import type { UsageRecord, UsageStore } from "./usage-store.ts";

/**
 * Reads this machine's transcripts into the usage store (DESIGN.md, Daemon, "Token usage"), a round at a time:
 * every Claude Code config dir in home (`~/.claude`, and each `~/.claude-<id>` holding `projects/`, an exclave or
 * not) and both Codex homes' `sessions/` (Séance's own, and the owner's `~/.codex`, of which nothing else is read).
 * Each file is read from where the last round stopped, a slice at a time, so the first round's read of every
 * transcript on disk is the backfill and the rounds after it read what grew.
 *
 * Logs carry a source's id (`claude:<config dir id>`, `codex:seance`, `codex:own`), counts and error codes, never a
 * path: a worktree's directory is named from its task's prompt.
 */

export interface UsageCollectorOpts {
  readonly store: UsageStore;
  readonly home: string;
  /** The daemon's state dir, a project bucket of its own. */
  readonly stateDir: string;
  /** Séance's Codex home (`CODEX_HOME`). */
  readonly codexHome: string;
  /** The account Séance's Codex login probed, for a log that names no creator. */
  readonly codexAccount: () => string | null;
  readonly repos: () => readonly RepoEntry[];
  readonly exclaveRoots: () => readonly string[];
  /** Between the end of one round and the start of the next. */
  readonly intervalMs?: number;
  /** Before the first round: a start has enough to do. */
  readonly startDelayMs?: number;
  /** Milliseconds; tests move it. */
  readonly now?: () => number;
  readonly log?: { readonly info: (line: string) => void; readonly warn: (line: string) => void };
}

export interface UsageCollector {
  /** One round now, after any in flight; tests drive it. */
  readonly round: () => Promise<void>;
  readonly stop: () => Promise<void>;
}

export const USAGE_INTERVAL_MS = 60_000;
const START_DELAY_MS = 15_000;
/** One read's slice: a transcript grows by kilobytes a round, but the first round reads gigabytes. */
const CHUNK = 8 * 1024 * 1024;
/** A line longer than this (an inlined image) is skipped, unread: no usage line comes near it. */
const MAX_LINE = 64 * 1024 * 1024;
/** A last line with no newline is taken as whole once its file has been still this long: its writer is gone. */
const TAIL_IDLE_MS = 10 * 60_000;
const NEWLINE = 0x0a;
const CONFIG_DIR = /^\.claude(?:-(.+))?$/u;

type Agent = (typeof USAGE_AGENTS)[number];

interface Source {
  /** For logs: never a path. */
  readonly id: string;
  readonly agent: Agent;
  readonly x: string;
  readonly root: string;
  /** The account a response is filed under when its own line names none. */
  readonly account: () => string;
}

interface Found {
  readonly path: string;
  readonly ident: string;
  readonly size: number;
  readonly mtimeMs: number;
}

const errorCode = (err: unknown): string =>
  err instanceof Error && "code" in err && typeof err.code === "string" ? err.code : "error";

const yieldTurn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });

/** Every `.jsonl` under `root`, symlinks never followed; `complete` is false when any directory could not be read. */
async function walk(root: string): Promise<{ readonly files: readonly string[]; readonly complete: boolean }> {
  const files: string[] = [];
  let complete = true;
  const visit = async (dir: string, top: boolean): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (err) {
      // No root at all is a source with nothing in it yet; anything else may clear up.
      if (top && errorCode(err) === "ENOENT") return;
      if (top) throw err;
      complete = false;
      return;
    }
    for (const entry of entries) {
      const path = join(dir, entry.name);
      // oxlint-disable-next-line no-await-in-loop -- depth first, one directory at a time keeps the walk's fds to one
      if (entry.isDirectory()) await visit(path, false);
      else if (entry.isFile() && entry.name.endsWith(".jsonl")) files.push(path);
    }
  };
  await visit(root, true);
  return { files, complete };
}

export function startUsageCollector(opts: UsageCollectorOpts): UsageCollector {
  const { store, home } = opts;
  const log = opts.log ?? daemonLog;
  const now = opts.now ?? Date.now;
  const intervalMs = opts.intervalMs ?? USAGE_INTERVAL_MS;
  const projects = new ProjectNames({ home, stateDir: opts.stateDir });
  const decoder = new TextDecoder();
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;

  const claudeAccounts = new Map<string, string>();
  /** The newest creator a Codex home's logs named, by its file's mtime: an older log names none. */
  const codexCreators = new Map<string, { readonly mtimeMs: number; readonly account: string }>();
  const failing = new Map<string, string>();
  const malformedWarned = new Set<string>();

  const failed = (source: string, code: string, files = 0): void => {
    if (failing.get(source) === code) return;
    failing.set(source, code);
    log.warn(`usage: reading ${source} failed: ${code}${files > 0 ? ` (${files} files)` : ""}; retrying each round`);
  };
  const recovered = (source: string): void => {
    if (failing.delete(source)) log.info(`usage: reading ${source} recovered`);
  };

  const discover = async (): Promise<Source[]> => {
    const sources: Source[] = [];
    let names: readonly string[] = [];
    try {
      names = (await readdir(home, { withFileTypes: true })).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch (err) {
      failed("home", errorCode(err));
    }
    for (const name of names.toSorted()) {
      const match = CONFIG_DIR.exec(name);
      if (match === null) continue;
      const suffix = match[1];
      if (suffix !== undefined && (!EXCLAVE_NAME.test(suffix) || suffix === DEFAULT_EXCLAVE)) continue;
      const x = suffix ?? DEFAULT_EXCLAVE;
      const id = `claude:${x}`;
      // oxlint-disable-next-line no-await-in-loop -- a handful of config dirs, one small file each
      const account = await configAccountId(exclaveConfigFile(home, x));
      if (account !== undefined) claudeAccounts.set(id, account ?? "");
      sources.push({
        id,
        agent: "claude",
        x,
        root: join(home, name, "projects"),
        account: () => claudeAccounts.get(id) ?? "",
      });
    }
    sources.push(
      {
        id: "codex:seance",
        agent: "codex",
        x: "",
        root: join(opts.codexHome, "sessions"),
        account: () => codexCreators.get("codex:seance")?.account ?? opts.codexAccount() ?? "",
      },
      {
        id: "codex:own",
        agent: "codex",
        x: "",
        // Session logs only: the owner's `auth.json` and the rest of `~/.codex` are never opened.
        root: join(home, ".codex", "sessions"),
        account: () => codexCreators.get("codex:own")?.account ?? "",
      },
    );
    return sources;
  };

  /** Events into records, each cwd named once per slice. */
  const recordsOf = async (source: Source, events: readonly UsageEvent[]): Promise<UsageRecord[]> => {
    const cwds = [...new Set(events.map((event) => event.cwd))];
    const named = new Map(await Promise.all(cwds.map(async (cwd) => [cwd, await projects.name(cwd)] as const)));
    return events.map((event) => ({
      ts: event.ts,
      ag: source.agent,
      x: source.x,
      ac: event.account ?? source.account(),
      e: event.harness,
      m: event.model,
      p: named.get(event.cwd) ?? "",
      key: event.key,
      session: event.session,
      in: event.in,
      out: event.out,
      cw5: event.cw5,
      cw1: event.cw1,
      cr: event.cr,
    }));
  };

  /** What grew in one file since its mark, a slice at a time; returns the lines that did not parse. */
  const readFile = async (source: Source, found: Found): Promise<number> => {
    const mark = store.mark(found.path);
    const resume = mark !== null && mark.ident === found.ident && mark.offset <= found.size;
    let offset = resume ? mark.offset : 0;
    let codexState: CodexFileState = resume ? parseCodexFileState(mark.state) : CODEX_FILE_START;
    let malformed = 0;
    let window = CHUNK;
    const file = Bun.file(found.path);
    while (offset < found.size) {
      if (stopped) break;
      const end = Math.min(found.size, offset + window);
      // oxlint-disable-next-line no-await-in-loop -- slices in order: each mark is where the next starts
      const bytes = await file.slice(offset, end).bytes();
      let cut = bytes.lastIndexOf(NEWLINE) + 1;
      if (cut === 0) {
        if (end < found.size && window < MAX_LINE) {
          window *= 2;
          continue;
        }
        if (end < found.size) {
          // A line past `MAX_LINE`: skip to the end of what was read, and the next slice ends it.
          malformed++;
          cut = bytes.length;
        } else if (now() - found.mtimeMs >= TAIL_IDLE_MS) {
          cut = bytes.length;
        } else {
          break;
        }
      }
      window = CHUNK;
      const text = decoder.decode(bytes.subarray(0, cut));
      let events: readonly UsageEvent[];
      if (source.agent === "codex") {
        const read = codexEvents(text, codexState);
        codexState = read.state;
        events = read.events;
        malformed += read.malformed;
        if (codexState.account !== null) {
          const held = codexCreators.get(source.id);
          if (held === undefined || held.mtimeMs <= found.mtimeMs) {
            codexCreators.set(source.id, { mtimeMs: found.mtimeMs, account: codexState.account });
          }
        }
      } else {
        const read = claudeEvents(text);
        events = read.events;
        malformed += read.malformed;
      }
      // oxlint-disable-next-line no-await-in-loop -- the slice's cwds named before it is written
      const records = await recordsOf(source, events);
      if (stopped) break;
      offset += cut;
      store.apply(
        found.path,
        source.root,
        {
          ident: found.ident,
          offset,
          state: source.agent === "codex" ? JSON.stringify(codexState) : null,
        },
        records,
      );
      // oxlint-disable-next-line no-await-in-loop -- the daemon's other work runs between slices
      await yieldTurn();
    }
    return malformed;
  };

  const readSource = async (source: Source): Promise<boolean> => {
    const { files, complete } = await walk(source.root);
    const found: Found[] = [];
    let missing = 0;
    for (const path of files) {
      try {
        // oxlint-disable-next-line no-await-in-loop -- one stat at a time; thousands a round at most
        const info = await lstat(path, { bigint: true });
        if (!info.isFile()) continue;
        found.push({
          path,
          ident: `${info.dev}:${info.ino}`,
          size: Number(info.size),
          mtimeMs: Number(info.mtimeMs),
        });
      } catch {
        missing++; // gone between the walk and the stat
      }
    }
    // Newest first: a Codex home's newest log names the creator its older ones fall back to.
    found.sort((a, b) => b.mtimeMs - a.mtimeMs);
    let errors = 0;
    let firstError = "";
    let malformed = 0;
    for (const item of found) {
      if (stopped) return false;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one file at a time, in order
        malformed += await readFile(source, item);
      } catch (err) {
        errors++;
        firstError ||= errorCode(err);
      }
    }
    if (malformed > 0 && !malformedWarned.has(source.id)) {
      malformedWarned.add(source.id);
      log.warn(`usage: ${source.id} has ${malformed} lines that did not parse; counted none of them`);
    }
    if (complete && missing === 0) store.forgetMissing(source.root, new Set(found.map((item) => item.path)));
    if (errors > 0) {
      failed(source.id, firstError, errors);
      return false;
    }
    if (!complete) {
      failed(source.id, "incomplete_walk");
      return false;
    }
    recovered(source.id);
    return true;
  };

  const round = async (): Promise<void> => {
    if (stopped) return;
    projects.update(opts.repos(), opts.exclaveRoots());
    const first = !store.backfilled;
    let whole = true;
    for (const source of await discover()) {
      if (stopped) return;
      try {
        // oxlint-disable-next-line no-await-in-loop -- one source at a time: the round is background work
        if (!(await readSource(source))) whole = false;
      } catch (err) {
        // The walk's root, or the store's write (a locked or full disk): the marks hold, and the next round retries.
        whole = false;
        failed(source.id, errorCode(err));
      }
    }
    if (stopped) return;
    const at = Math.floor(now() / 1000);
    if (first && whole) {
      store.markBackfilled(at);
      log.info("usage: first whole read of this machine's transcripts done");
    }
    store.prune(at);
  };

  const runRound = (): Promise<void> => {
    const previous = running ?? Promise.resolve();
    const next = previous.then(round).catch((err: unknown) => {
      if (!stopped) failed("round", errorCode(err));
    });
    running = next;
    return next;
  };

  const schedule = (delayMs: number): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      void runRound().then(() => schedule(intervalMs));
    }, delayMs);
  };
  schedule(opts.startDelayMs ?? START_DELAY_MS);

  return {
    round: runRound,
    stop: async (): Promise<void> => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      await running;
    },
  };
}
