import {
  isRecord,
  isWatchHead,
  WATCH_REPO_CHANGES_MAX,
  WATCH_REPO_HEADS_MAX,
  WATCH_REPO_ITEM_CHANGES_MAX,
  WATCH_REPO_ITEMS_MAX,
  WATCH_SHORT_OID,
  type WatchEventBody,
  type WatchRepoChange,
  type WatchRepoCursor,
  type WatchRepoItem,
  type WatchRepoMove,
} from "@seance/shared";

/**
 * A watched repository at the leader (DESIGN.md, "PR status", "Watched repositories"): the one constant query, what an
 * answer says, and what it makes due against a watch's cursor. Pure: `pr-status.ts` asks, `watch-registry.ts` keeps the
 * readings and sends. Nothing logs, and no title, body, label, login or branch name is selected.
 */

/** GraphQL's page of recently updated issues, and of PRs. Fifty of each cost 2 points in all. */
const PAGE = 50;
const TIMELINE_PAGE = 20;
const EDITS_PAGE = 10;

/**
 * A change younger than this waits for the next poll. It gives a session time to declare its own write before the
 * write is told, joins a burst into one event, and lets GitHub show an event late without the cursor passing it.
 */
export const REPO_SETTLE_MS = 60_000;

/** GitHub writes a merge's own `ClosedEvent` in the same second as its `MergedEvent` or the next. */
const MERGE_CLOSE_MS = 5_000;

const EVENTS = {
  ClosedEvent: "closed",
  ReopenedEvent: "reopened",
  MergedEvent: "merged",
  RenamedTitleEvent: "title",
  LabeledEvent: "labels",
  UnlabeledEvent: "labels",
  AssignedEvent: "assignees",
  UnassignedEvent: "assignees",
} as const satisfies Record<string, WatchRepoChange>;

const createdAtOf = (types: readonly string[]): string => types.map((type) => `... on ${type}{ createdAt }`).join(" ");

const ISSUE_EVENTS = [
  "ClosedEvent",
  "ReopenedEvent",
  "RenamedTitleEvent",
  "LabeledEvent",
  "UnlabeledEvent",
  "AssignedEvent",
  "UnassignedEvent",
];
const PR_EVENTS = ["ClosedEvent", "ReopenedEvent", "MergedEvent"];

/** Constant text, owner and name its only variables: one repository a query, so a slow or failing one costs no other. */
export const REPO_QUERY = [
  "query($o:String!,$r:String!){ g: repository(owner:$o,name:$r){ pushedAt defaultBranchRef{ target{ oid } }",
  `issues(first:${PAGE},orderBy:{field:UPDATED_AT,direction:DESC}){ nodes{ number createdAt updatedAt userContentEdits(first:${EDITS_PAGE}){ nodes{ editedAt } }`,
  `timelineItems(last:${TIMELINE_PAGE},itemTypes:[CLOSED_EVENT,REOPENED_EVENT,RENAMED_TITLE_EVENT,LABELED_EVENT,UNLABELED_EVENT,ASSIGNED_EVENT,UNASSIGNED_EVENT]){ nodes{ __typename ${createdAtOf(ISSUE_EVENTS)} } } } }`,
  `prs: pullRequests(first:${PAGE},orderBy:{field:UPDATED_AT,direction:DESC}){ nodes{ number createdAt updatedAt headRefOid`,
  `timelineItems(last:${TIMELINE_PAGE},itemTypes:[CLOSED_EVENT,REOPENED_EVENT,MERGED_EVENT]){ nodes{ __typename ${createdAtOf(PR_EVENTS)} } } } }`,
  `open: pullRequests(first:${WATCH_REPO_HEADS_MAX},states:OPEN,orderBy:{field:UPDATED_AT,direction:DESC}){ nodes{ number createdAt updatedAt headRefOid } } }`,
  "rateLimit{ cost remaining resetAt } }",
].join(" ");

interface Change {
  readonly what: WatchRepoChange;
  readonly at: number;
}

interface ReadItem {
  readonly type: "issue" | "pr";
  readonly number: number;
  /** Oldest first. */
  readonly changes: readonly Change[];
  /** The oldest change of a page that came back full: any before it went unread. */
  readonly cutAt: number | null;
  readonly head?: string;
}

interface OpenPr {
  readonly number: number;
  readonly head: string;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface RepoSnapshot {
  readonly kind: "read";
  readonly branch: string | null;
  readonly pushedAt: number;
  readonly items: readonly ReadItem[];
  readonly open: readonly OpenPr[];
  /** The newest `updatedAt` read, 0 for an empty repository. */
  readonly newest: number;
  /** The oldest `updatedAt` of a page that came back full (the later of the two pages'): anything before it went unread. */
  readonly cutAt: number | null;
}

export type RepoReading =
  /** GitHub would not describe it: no such repository, or no access. */
  { readonly kind: "unreadable" } | RepoSnapshot;

function timeOf(value: unknown): number | null {
  const at = typeof value === "string" ? Date.parse(value) : Number.NaN;
  return Number.isSafeInteger(at) && at >= 0 ? at : null;
}

/** A connection's nodes, or null when any part is missing: a partial answer is no reading, never "nothing changed". */
function nodesOf(connection: unknown): readonly Record<string, unknown>[] | null {
  const nodes = isRecord(connection) ? connection["nodes"] : undefined;
  if (!Array.isArray(nodes)) return null;
  const out: Record<string, unknown>[] = [];
  for (const node of nodes) {
    if (!isRecord(node)) return null;
    out.push(node);
  }
  return out;
}

function eventOf(typename: unknown): WatchRepoChange | null {
  for (const [name, what] of Object.entries(EVENTS)) if (name === typename) return what;
  return null;
}

interface Numbered {
  readonly number: number;
  readonly createdAt: number;
  readonly updatedAt: number;
}

function numberedOf(node: Record<string, unknown>): Numbered | null {
  const { number } = node;
  const createdAt = timeOf(node["createdAt"]);
  const updatedAt = timeOf(node["updatedAt"]);
  if (typeof number !== "number" || createdAt === null || updatedAt === null) return null;
  return { number, createdAt, updatedAt };
}

function itemOf(type: "issue" | "pr", node: Record<string, unknown>, base: Numbered): ReadItem | null {
  const timeline = nodesOf(node["timelineItems"]);
  if (timeline === null) return null;
  const events: Change[] = [];
  for (const event of timeline) {
    const what = eventOf(event["__typename"]);
    const at = timeOf(event["createdAt"]);
    if (what === null || at === null) return null;
    events.push({ what, at });
  }
  const cuts = timeline.length >= TIMELINE_PAGE ? [Math.min(...events.map((e) => e.at))] : [];
  const { number, createdAt } = base;
  const opened: Change = { what: "opened", at: createdAt };
  if (type === "pr") {
    const head = node["headRefOid"];
    if (!isWatchHead(head)) return null;
    const mergedAt = events.find((e) => e.what === "merged")?.at;
    const changes = events.filter(
      (e) => e.what !== "closed" || mergedAt === undefined || e.at < mergedAt - MERGE_CLOSE_MS,
    );
    return { type, number, head, changes: [opened, ...changes], cutAt: cuts[0] ?? null };
  }
  const edits = nodesOf(node["userContentEdits"]);
  if (edits === null) return null;
  const edited: number[] = [];
  for (const edit of edits) {
    const at = timeOf(edit["editedAt"]);
    if (at === null) return null;
    // An edited body's history starts with the body it was opened with.
    if (at > createdAt) edited.push(at);
  }
  if (edits.length >= EDITS_PAGE) cuts.push(Math.min(...edited));
  const changes = [opened, ...events, ...edited.map((at): Change => ({ what: "body", at }))];
  return {
    type,
    number,
    changes: changes.toSorted((a, b) => a.at - b.at),
    cutAt: cuts.length === 0 ? null : Math.max(...cuts),
  };
}

/** Null for an answer that is not whole: it counts as unread, and the next poll asks again. */
export function repoReadingOf(repository: unknown): RepoReading | null {
  if (repository === null) return { kind: "unreadable" };
  if (!isRecord(repository)) return null;
  const issues = nodesOf(repository["issues"]);
  const prs = nodesOf(repository["prs"]);
  const openNodes = nodesOf(repository["open"]);
  if (issues === null || prs === null || openNodes === null) return null;

  const items: ReadItem[] = [];
  let newest = 0;
  let cutAt: number | null = null;
  for (const [type, nodes] of [
    ["issue", issues],
    ["pr", prs],
  ] as const) {
    let oldest = Number.POSITIVE_INFINITY;
    for (const node of nodes) {
      const base = numberedOf(node);
      const item = base === null ? null : itemOf(type, node, base);
      if (base === null || item === null) return null;
      items.push(item);
      newest = Math.max(newest, base.updatedAt);
      oldest = Math.min(oldest, base.updatedAt);
    }
    if (nodes.length >= PAGE) cutAt = Math.max(cutAt ?? 0, oldest);
  }

  const open: OpenPr[] = [];
  for (const node of openNodes) {
    const base = numberedOf(node);
    const head = node["headRefOid"];
    if (base === null || !isWatchHead(head)) return null;
    open.push({ ...base, head });
  }

  const ref = repository["defaultBranchRef"];
  const target = isRecord(ref) ? ref["target"] : undefined;
  const oid = isRecord(target) ? target["oid"] : undefined;
  // An empty repository has no default branch; anything else without a commit is an answer cut short.
  if (ref !== null && !isWatchHead(oid)) return null;
  return {
    kind: "read",
    branch: isWatchHead(oid) ? oid : null,
    pushedAt: timeOf(repository["pushedAt"]) ?? 0,
    items,
    open,
    newest,
    cutAt,
  };
}

const short = (oid: string): string => oid.slice(0, WATCH_SHORT_OID);

type RepoEvent = Extract<WatchEventBody, { readonly kind: "repo" }>;

interface DueInput {
  readonly cursor: WatchRepoCursor;
  readonly now: RepoSnapshot;
  /** The poll before it: a commit has no time of its own, so a move is settled once two polls in a row show one. */
  readonly before: RepoSnapshot | null;
  /** The time up to which earlier polls of this term already found nothing to tell. */
  readonly quietAt: number;
  readonly clock: number;
}

/**
 * What `now` makes due since `cursor`, with the cursor to hold once it is told, or null for nothing. Recomputed from
 * the cursor at every poll until the daemon has taken it, so changes that come meanwhile join the same event.
 */
export function repoDue({ cursor, now, before, quietAt, clock }: DueInput): RepoEvent | null {
  const settled = clock - REPO_SETTLE_MS;
  const items = new Map<string, WatchRepoItem>();
  let at = cursor.at;
  let more = false;

  for (const read of now.items) {
    const changes = read.changes.filter((change) => change.at > cursor.at && change.at <= settled);
    if (changes.length === 0) continue;
    if ((read.cutAt !== null && read.cutAt > cursor.at) || changes.length > WATCH_REPO_ITEM_CHANGES_MAX) more = true;
    at = Math.max(at, ...changes.map((change) => change.at));
    const opened = changes.some((change) => change.what === "opened");
    items.set(`${read.type}${read.number}`, {
      type: read.type,
      number: read.number,
      changes: changes.slice(0, WATCH_REPO_ITEM_CHANGES_MAX),
      ...(opened && read.head !== undefined ? { head: { to: read.head } } : {}),
    });
  }

  const known = cursor.heads === undefined ? null : new Map(cursor.heads);
  const earlier = new Map(before?.open.map((pr) => [pr.number, short(pr.head)]));
  const heads: [number, string][] = [];
  for (const pr of now.open) {
    const key = `pr${pr.number}`;
    const from = known?.get(pr.number);
    let head: WatchRepoMove | undefined;
    if (from === undefined) {
      // Not yet settled as opened: left out, so it is still new to the next poll.
      if (pr.createdAt > cursor.at && items.get(key)?.head === undefined) continue;
      // Before the first read there is no head to compare with, so an update that could be a push is told as one.
      if (known === null && pr.createdAt <= cursor.at && pr.updatedAt > cursor.at) head = { to: pr.head };
    } else if (from !== short(pr.head)) {
      const seen = earlier.get(pr.number);
      if (seen === undefined || seen === from) {
        heads.push([pr.number, from]);
        continue;
      }
      head = { from, to: pr.head };
    }
    heads.push([pr.number, short(pr.head)]);
    if (head === undefined) continue;
    items.set(key, { type: "pr", number: pr.number, changes: items.get(key)?.changes ?? [], head });
  }

  let branch = cursor.branch;
  let moved: WatchRepoMove | undefined;
  if (now.branch !== null && branch !== short(now.branch)) {
    const seen = before === null || before.branch === null ? undefined : short(before.branch);
    if (branch === undefined) {
      if (known !== null || now.pushedAt > cursor.at) moved = { to: now.branch };
      branch = short(now.branch);
    } else if (seen !== undefined && seen !== branch) {
      moved = { from: branch, to: now.branch };
      branch = short(now.branch);
    }
  }

  // Issues or PRs updated since the last quiet poll that a full page no longer reaches.
  if (now.cutAt !== null && now.cutAt > Math.max(cursor.at, quietAt)) {
    more = true;
    at = Math.max(at, Math.min(now.cutAt, settled));
  }
  const told: WatchRepoItem[] = [];
  let room = WATCH_REPO_CHANGES_MAX;
  for (const item of items.values()) {
    if (told.length >= WATCH_REPO_ITEMS_MAX || item.changes.length > room) {
      more = true;
      break;
    }
    room -= item.changes.length;
    told.push(item);
  }
  if (known !== null && items.size === 0 && moved === undefined && !more) return null;
  return {
    kind: "repo",
    cursor: { n: cursor.n + 1, at, ...(branch === undefined ? {} : { branch }), heads },
    items: told,
    ...(moved === undefined ? {} : { branch: moved }),
    ...(more ? { more: true as const } : {}),
  };
}

/** How far a poll that had nothing to tell has looked: what a later full page is held against. */
export function quietUntil(now: RepoSnapshot, clock: number): number {
  return Math.min(now.newest, clock - REPO_SETTLE_MS);
}
