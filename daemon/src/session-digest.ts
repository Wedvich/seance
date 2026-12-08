import {
  SESSION_DIGEST_MAX_BYTES,
  trimPlan,
  type BackgroundWork,
  type SessionDigestGit,
  type RepoEntry,
  type SessionDigest,
  type SessionDigestResponse,
  type SessionEntry,
} from "@seance/shared";
import type { SessionDigestView } from "./conversations.ts";
import type { ExecResult } from "./exec.ts";
import { hardenedGit, repoConfigRefusal } from "./git-hardened.ts";

/**
 * The owner's `session-digest` read (docs/session-view.md V1, D1–D3): one pane's session digest as the conversation
 * table holds it, its held `Stop` note's background counts, and a diff stat read from git now. A read, not an act: it
 * binds, routes, moves, settles and alerts nothing, and the handler serves it to an app alone. Nothing here logs: the
 * reply is session text.
 */

/** Each git run's own limit (D2.3): a wedged one costs the read its `git`, never the reply. */
export const SESSION_DIGEST_GIT_TIMEOUT_MS = 5_000;
/** How long one worktree's stat is reused (D2.3): a panel reopened, or two tabs, cost one read. */
export const SESSION_DIGEST_GIT_CACHE_MS = 15_000;

/** A stacked launch's start commit as the launch ledger holds it (`TIP_PATTERN`). */
const SHA = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u;
/** A default branch fit to name in argv: no option, no range, no revision syntax. */
const BRANCH = /^(?!-)(?!.*\.\.)[A-Za-z0-9._/-]{1,200}$/u;

export interface SessionDigestDeps {
  /** The live session list, as `sessions` lists it (`SessionBackend.sessions` over the cached scan set). */
  readonly sessions: () => Promise<readonly SessionEntry[]>;
  readonly repos: () => readonly RepoEntry[];
  /** The pane's newest reporting process's session digest (`Conversations.sessionDigest`). */
  readonly sessionDigest: (pane: string) => SessionDigestView | null;
  /**
   * Drops processes that have exited before the read (`Conversations.sweep`), as `sessions`' view does: a `claude`
   * gone shows no plan or tool as current. A failed sweep is no failure.
   */
  readonly sweep: () => Promise<void>;
  /** What the pane's last turn end left running (`SessionEvents.background`). */
  readonly background: (pane: string, taskId: string | null) => BackgroundWork | undefined;
  /** The start commit the launch ledger noted for a stacked task launched here (`TaskNote.stackedOn`). */
  readonly stackedOn: (taskId: string) => string | undefined;
  readonly git?: (cwd: string, args: readonly string[], timeoutMs: number) => Promise<ExecResult>;
  /** What makes the worktree's config unsafe to run git in (`repoConfigRefusal`); a refusal omits `git`. */
  readonly refusal?: (path: string) => Promise<string | null>;
  readonly now?: () => number;
}

export interface SessionDigests {
  /** The digest of the live pane `pane` names, or `not_found` when none is live or none has reported. */
  readonly read: (pane: string) => Promise<SessionDigestResponse>;
}

export function createSessionDigests(deps: SessionDigestDeps): SessionDigests {
  const now = deps.now ?? Date.now;
  const git = deps.git ?? hardenedGit;
  const refusal = deps.refusal ?? repoConfigRefusal;
  const cache = new Map<string, { readonly at: number; readonly stat: Promise<SessionDigestGit | null> }>();

  const stat = (path: string, base: string): Promise<SessionDigestGit | null> => {
    const at = now();
    for (const [key, held] of cache) if (at - held.at >= SESSION_DIGEST_GIT_CACHE_MS) cache.delete(key);
    const key = `${path}\u0000${base}`;
    const held = cache.get(key);
    if (held !== undefined) return held.stat;
    const read = readStat(git, refusal, path, base, now).catch(() => null);
    cache.set(key, { at, stat: read });
    return read;
  };

  return {
    read: async (pane) => {
      await deps.sweep().catch(() => {});
      const entry = (await deps.sessions()).find((session) => session.id === pane);
      const view = entry === undefined ? null : deps.sessionDigest(pane);
      if (entry === undefined || view === null || view.kind === null) {
        return { ok: false, code: "not_found", message: "no session that reported is live in that pane" };
      }
      const taskId = entry.taskId ?? null;
      const base = baseOf(entry, deps.repos(), taskId === null ? undefined : deps.stackedOn(taskId));
      const diff = base === null ? null : await stat(entry.path, base);
      const background = deps.background(pane, taskId);
      const sessionDigest: SessionDigest = {
        at: now(),
        agent: view.kind,
        ...(view.plan === null ? {} : { plan: view.plan }),
        ...(view.tool === null ? {} : { tool: view.tool }),
        ...(diff === null ? {} : { git: diff }),
        ...(background === undefined || Object.keys(background).length === 0 ? {} : { background }),
      };
      return { ok: true, sessionDigest: fitSessionDigest(sessionDigest) };
    },
  };
}

/**
 * What the stat counts from (D2.3): a stacked task's start commit from the ledger, else a task's `origin/<default>`,
 * else `origin/HEAD`. Null outside a scanned repo: git runs only in a worktree of a clone the scan knows.
 */
export function baseOf(entry: SessionEntry, repos: readonly RepoEntry[], stackedOn: string | undefined): string | null {
  if (entry.repo === null) return null;
  if (stackedOn !== undefined && SHA.test(stackedOn)) return stackedOn;
  if (entry.taskId === undefined) return "origin/HEAD";
  const branch = repos.find((repo) => repo.name === entry.repo)?.defaultBranch ?? null;
  return branch !== null && BRANCH.test(branch) ? `origin/${branch}` : "origin/HEAD";
}

/**
 * The four runs, in parallel, each with no external diff or textconv: a worktree's config and `.gitattributes` are
 * session-writable, and a driver is a command. Comparing the working tree with `HEAD` runs a `filter.*` clean or
 * process driver, which neither flag turns off, so none runs in a repo `repoConfigRefusal` refuses (a repo-local
 * filter, include or attributes file among its families). Untracked files are listed, never read. Any failure omits
 * `git`; the reply carries numbers only.
 */
async function readStat(
  git: NonNullable<SessionDigestDeps["git"]>,
  refusal: NonNullable<SessionDigestDeps["refusal"]>,
  path: string,
  base: string,
  now: () => number,
): Promise<SessionDigestGit | null> {
  if ((await refusal(path)) !== null) return null;
  const diff = ["diff", "--no-ext-diff", "--no-textconv", "--shortstat"];
  const [branch, ahead, dirty, untracked] = await Promise.all([
    git(path, [...diff, `${base}...HEAD`, "--"], SESSION_DIGEST_GIT_TIMEOUT_MS),
    git(path, ["rev-list", "--count", `${base}..HEAD`, "--"], SESSION_DIGEST_GIT_TIMEOUT_MS),
    git(path, [...diff, "HEAD", "--"], SESSION_DIGEST_GIT_TIMEOUT_MS),
    git(path, ["ls-files", "--others", "--exclude-standard", "-z", "--"], SESSION_DIGEST_GIT_TIMEOUT_MS),
  ]);
  if ([branch, ahead, dirty, untracked].some((run) => run.exitCode !== 0)) return null;
  const count = Number(ahead.stdout.trim());
  if (!Number.isSafeInteger(count) || count < 0) return null;
  const changed = shortstat(branch.stdout);
  const fresh = untracked.stdout.split("\0").filter((name) => name !== "").length;
  return { ...changed, ahead: count, dirty: shortstat(dirty.stdout).files + fresh, at: now() };
}

/** `git diff --shortstat`'s one line (` 3 files changed, 10 insertions(+), 2 deletions(-)`); empty is no change. */
export function shortstat(out: string): {
  readonly files: number;
  readonly insertions: number;
  readonly deletions: number;
} {
  const part = (pattern: RegExp): number => Number(pattern.exec(out)?.[1] ?? 0);
  return {
    files: part(/(\d+) files? changed/u),
    insertions: part(/(\d+) insertions?\(\+\)/u),
    deletions: part(/(\d+) deletions?\(-\)/u),
  };
}

const utf8 = new TextEncoder();

/** The reply within `SESSION_DIGEST_MAX_BYTES` (D3): done steps cut first, then the last open ones, each counted by kind. */
export function fitSessionDigest(sessionDigest: SessionDigest): SessionDigest {
  const plan = sessionDigest.plan;
  if (plan === undefined || utf8.encode(JSON.stringify(sessionDigest)).length <= SESSION_DIGEST_MAX_BYTES)
    return sessionDigest;
  for (let keep = plan.steps.length - 1; keep >= 0; keep -= 1) {
    const fitted: SessionDigest = {
      ...sessionDigest,
      plan: { ...trimPlan(plan.steps, keep, plan), at: plan.at },
    };
    if (utf8.encode(JSON.stringify(fitted)).length <= SESSION_DIGEST_MAX_BYTES) return fitted;
  }
  return sessionDigest;
}
