import { isRecord, isRepoChange, type WatchEventBody, type WatchRepoChange, type WatchRepoItem } from "@seance/shared";

/**
 * A session's own writes to a repository it watches (DESIGN.md, "Watches", "Own writes"). Every session and the owner
 * share one GitHub user, so an author says nothing; the session says what it wrote instead, and each declaration takes
 * away exactly one GitHub event of that kind on that number, or one exact move of a branch from one commit to another.
 * A change another session made at the same time is one event more, or a move from another commit, so it is still told.
 * Loaded by `seance mcp` for its parser: nothing here logs.
 */

/** One write as a session declares it. Without `number` it is a move of the default branch. */
export interface DeclaredWrite {
  readonly number?: number;
  /** One entry per GitHub event: two labels added are two `labels`. */
  readonly changes: readonly WatchRepoChange[];
  /** A push or a merge; `from` is absent only beside `opened`, for the head the PR was opened with. */
  readonly from?: string;
  readonly to?: string;
}

export const DECLARE_WRITES_MAX = 10;
export const DECLARE_CHANGES_MAX = 20;
/** `git push` prints an abbreviated range: seven hex is its least. */
const SHA = /^[0-9a-f]{7,64}$/u;

function parseWrite(raw: unknown): DeclaredWrite | null {
  if (!isRecord(raw)) return null;
  if (Object.keys(raw).some((k) => k !== "number" && k !== "changes" && k !== "from" && k !== "to")) return null;
  const { number, from, to } = raw;
  const rawChanges = raw["changes"] ?? [];
  if (number !== undefined && (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)) return null;
  if (!Array.isArray(rawChanges) || rawChanges.length > DECLARE_CHANGES_MAX) return null;
  const changes = rawChanges.filter(isRepoChange);
  if (changes.length !== rawChanges.length) return null;
  if (from !== undefined && (typeof from !== "string" || !SHA.test(from))) return null;
  if (to !== undefined && (typeof to !== "string" || !SHA.test(to))) return null;
  if (number === undefined && (changes.length > 0 || from === undefined)) return null;
  if (to === undefined && (changes.length === 0 || from !== undefined)) return null;
  if (to !== undefined && from === undefined && !changes.includes("opened")) return null;
  return {
    ...(number === undefined ? {} : { number }),
    changes,
    ...(from === undefined ? {} : { from }),
    ...(to === undefined ? {} : { to }),
  };
}

export function parseDeclaredWrites(raw: unknown): readonly DeclaredWrite[] | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > DECLARE_WRITES_MAX) return null;
  const out: DeclaredWrite[] = [];
  for (const each of raw) {
    const write = parseWrite(each);
    if (write === null) return null;
    out.push(write);
  }
  return out;
}

/** What the table holds of a declaration until an event uses it up. `number` null is the default branch. */
export type Declared =
  | { readonly number: number; readonly at: number; readonly what: WatchRepoChange }
  | { readonly number: number | null; readonly at: number; readonly from?: string; readonly to: string };

/** Declarations one watch holds unused: past it a declaration is refused, never one dropped. */
export const DECLARED_MAX = 100;
/**
 * A change is a declared write's only when GitHub dates it within this long before the declaration, or
 * `DECLARED_SKEW_MS` after it; outside it the session is woken by its own write, never kept from another's. Shorter
 * than the leader's `REPO_SETTLE_MS`: a change already told is older than any declaration still to come reaches, so
 * answering another session's edit with the same kind of edit cannot spend the declaration on the edit answered.
 */
export const DECLARED_BEFORE_MS = 45_000;
export const DECLARED_SKEW_MS = 10_000;
/** Past the longest a spent GitHub budget holds a watch back, an unused declaration is of a write that never showed. */
const DECLARED_TTL_MS = 2 * 60 * 60_000;

export function declaredOf(writes: readonly DeclaredWrite[], at: number): readonly Declared[] {
  return writes.flatMap(({ number, changes, from, to }) => [
    ...(number === undefined ? [] : changes.map((what): Declared => ({ number, at, what }))),
    ...(to === undefined ? [] : [{ number: number ?? null, at, to, ...(from === undefined ? {} : { from }) }]),
  ]);
}

export function parseDeclared(raw: unknown): Declared | null {
  if (!isRecord(raw)) return null;
  const { number, at, what, from, to } = raw;
  if (typeof at !== "number" || !Number.isSafeInteger(at)) return null;
  if (number !== null && (typeof number !== "number" || !Number.isSafeInteger(number) || number < 1)) return null;
  if (what !== undefined) return isRepoChange(what) && number !== null ? { number, at, what } : null;
  if (typeof to !== "string" || !SHA.test(to)) return null;
  if (from === undefined) return { number, at, to };
  return typeof from === "string" && SHA.test(from) ? { number, at, from, to } : null;
}

interface DatedChange {
  readonly number: number;
  readonly what: WatchRepoChange;
  readonly at: number;
}

const matches = (declared: Declared, change: DatedChange): boolean =>
  "what" in declared &&
  declared.number === change.number &&
  declared.what === change.what &&
  change.at >= declared.at - DECLARED_BEFORE_MS &&
  change.at <= declared.at + DECLARED_SKEW_MS;

/** One sha may be an abbreviation of the other. */
const sameCommit = (a: string, b: string): boolean => a.startsWith(b) || b.startsWith(a);

type RepoEvent = Extract<WatchEventBody, { readonly kind: "repo" }>;

/** `event` without the session's own writes, and the declarations that took them away. */
export function withoutOwn(
  event: RepoEvent,
  declared: readonly Declared[],
): { readonly event: RepoEvent; readonly used: ReadonlySet<Declared> } {
  const used = new Set<Declared>();

  /** Whether declared moves lead from `from` to `to` with no step of anyone else's between; it uses them up. */
  const ownMove = (number: number | null, from: string | undefined, to: string): boolean => {
    const path = new Set<Declared>();
    const nextFrom = (here: string | undefined): Extract<Declared, { readonly to: string }> | undefined =>
      declared
        .filter((each) => "to" in each)
        .find(
          (each) =>
            !used.has(each) &&
            !path.has(each) &&
            each.number === number &&
            (here === undefined ? each.from === undefined : each.from !== undefined && sameCommit(each.from, here)),
        );
    let here = from;
    while (here === undefined || !sameCommit(here, to)) {
      const step = nextFrom(here);
      if (step === undefined) return false;
      path.add(step);
      here = step.to;
    }
    for (const step of path) used.add(step);
    return true;
  };

  const items: WatchRepoItem[] = [];
  for (const item of event.items) {
    let openedOwn = false;
    const changes = item.changes.filter((change) => {
      const own = declared.find((each) => !used.has(each) && matches(each, { number: item.number, ...change }));
      if (own === undefined) return true;
      used.add(own);
      if (change.what === "opened") openedOwn = true;
      return false;
    });
    const { head } = item;
    // With no `from`, only a PR this session opened can be told apart: any other may have moved before the first read.
    const ownHead =
      head !== undefined && (head.from !== undefined || openedOwn) && ownMove(item.number, head.from, head.to);
    if (changes.length === 0 && (head === undefined || ownHead)) continue;
    const { head: _head, ...rest } = item;
    items.push({ ...rest, changes, ...(head === undefined || ownHead ? {} : { head }) });
  }
  const { branch, ...others } = event;
  const ownBranch = branch?.from !== undefined && ownMove(null, branch.from, branch.to);
  return {
    event: { ...others, items, ...(branch === undefined || ownBranch ? {} : { branch }) },
    used,
  };
}

/** Drops what no later event can match: a change GitHub dated before `toldAt` has been told, and an old one never showed. */
export function liveDeclared(declared: readonly Declared[], toldAt: number, now: number): readonly Declared[] {
  return declared.filter(
    (each) => now - each.at < DECLARED_TTL_MS && !("what" in each && each.at + DECLARED_SKEW_MS < toldAt),
  );
}
