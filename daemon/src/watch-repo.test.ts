import { describe, expect, test } from "bun:test";
import {
  MESSAGE_PUSH_MAX,
  parseWatchEvent,
  watchJsonBytes,
  watchNote,
  WATCH_EVENT_JSON_MAX,
  type WatchEventBody,
  type WatchRepoCursor,
} from "@seance/shared";
import { REPO_QUERY, REPO_SETTLE_MS, repoDue, repoReadingOf, type RepoSnapshot } from "./watch-repo.ts";

const T0 = Date.parse("2026-12-28T12:00:00Z");
const iso = (ms: number): string => new Date(ms).toISOString();
const sha = (c: string): string => c.repeat(40);
const short = (c: string): string => c.repeat(12);
const ID = "5f0c1c1e-8a5f-4d3a-9d6e-0a3f4a2b7c11";

type Event = readonly [type: string, at: number];
interface IssueSpec {
  readonly n: number;
  readonly made?: number;
  readonly updated?: number;
  readonly events?: readonly Event[];
  readonly edits?: readonly number[];
}
interface PrSpec {
  readonly n: number;
  readonly made?: number;
  readonly updated?: number;
  readonly head?: string;
  readonly events?: readonly Event[];
  readonly state?: "open" | "closed";
}
interface RepoSpec {
  readonly issues?: readonly IssueSpec[];
  readonly prs?: readonly PrSpec[];
  readonly branch?: string | null;
  readonly pushedAt?: number;
}

const OLD = T0 - 86_400_000;
const nodes = (list: readonly unknown[]): object => ({ nodes: list });
const timeline = (events: readonly Event[]): object =>
  nodes(events.map(([type, at]) => ({ __typename: type, createdAt: iso(at) })));

/** GitHub's answer for a repository, as `REPO_QUERY` asks it. */
function answer({ issues = [], prs = [], branch = sha("0"), pushedAt = OLD }: RepoSpec): object {
  const pr = ({ n, made = OLD, updated = made, head = sha("a"), events = [] }: PrSpec): object => ({
    number: n,
    createdAt: iso(made),
    updatedAt: iso(updated),
    headRefOid: head,
    timelineItems: timeline(events),
  });
  return {
    pushedAt: iso(pushedAt),
    defaultBranchRef: branch === null ? null : { target: { oid: branch } },
    issues: nodes(
      issues.map(({ n, made = OLD, updated = made, events = [], edits = [] }) => ({
        number: n,
        createdAt: iso(made),
        updatedAt: iso(updated),
        // Newest first, and an edited body's history starts with the original.
        userContentEdits: nodes((edits.length === 0 ? [] : [...edits, made]).map((at) => ({ editedAt: iso(at) }))),
        timelineItems: timeline(events),
      })),
    ),
    prs: nodes(prs.map(pr)),
    open: nodes(prs.filter((each) => each.state !== "closed").map(pr)),
  };
}

function snapshot(spec: RepoSpec): RepoSnapshot {
  const reading = repoReadingOf(answer(spec));
  if (reading?.kind !== "read") throw new Error("test answer did not parse");
  return reading;
}

const told: WatchRepoCursor = { n: 4, at: T0, branch: short("0"), heads: [] };
interface Ask {
  readonly cursor?: WatchRepoCursor;
  readonly before?: RepoSpec | null;
  readonly quietAt?: number;
  readonly clock?: number;
}
/** What `now` makes due, an hour after the cursor unless said, the poll before it reading the same. */
const due = (now: RepoSpec, { cursor = told, before = now, quietAt = 0, clock = T0 + 3_600_000 }: Ask = {}) =>
  repoDue({ cursor, now: snapshot(now), before: before === null ? null : snapshot(before), quietAt, clock });
const words = (event: ReturnType<typeof due>): readonly string[] =>
  (event?.items ?? []).map((item) => `${item.type}${item.number}:${item.changes.map((c) => c.what).join(",")}`);

describe("repoReadingOf", () => {
  test("null is unreadable; an answer with any part missing is no reading, never an empty repository", () => {
    expect(repoReadingOf(null)).toEqual({ kind: "unreadable" });
    const whole = answer({ issues: [{ n: 1 }], prs: [{ n: 2 }] });
    expect(repoReadingOf(whole)?.kind).toBe("read");
    for (const part of ["issues", "prs", "open", "defaultBranchRef"]) {
      const cut = part === "defaultBranchRef" ? { target: null } : { nodes: [null] };
      expect(repoReadingOf({ ...whole, [part]: cut })).toBeNull();
      expect(repoReadingOf({ ...whole, [part]: undefined })).toBeNull();
    }
  });

  test("an empty repository, with no default branch, is a reading", () => {
    expect(repoReadingOf(answer({ branch: null }))).toMatchObject({ kind: "read", branch: null, items: [], newest: 0 });
  });

  test("the query selects no text, login or name", () => {
    expect(REPO_QUERY).not.toMatch(/\b(title|body|login|actor|author|editor|label|assignee|headRefName|diff)\b/u);
  });
});

describe("repoDue", () => {
  test("nothing changed is nothing due", () => {
    expect(due({ issues: [{ n: 1 }], prs: [{ n: 2 }] }, { cursor: { ...told, heads: [[2, short("a")]] } })).toBeNull();
  });

  test("each change to an issue is one entry, and a comment alone is none", () => {
    const at = T0 + 1_000;
    const event = due({
      issues: [
        {
          n: 1,
          updated: at,
          edits: [at + 4_000, at],
          events: [
            ["RenamedTitleEvent", at],
            ["LabeledEvent", at],
            ["LabeledEvent", at],
            ["UnlabeledEvent", at],
            ["AssignedEvent", at],
            ["ClosedEvent", at],
            ["ReopenedEvent", at + 1_000],
          ],
        },
        { n: 2, updated: at },
        { n: 3, made: at },
      ],
    });
    expect(words(event)).toEqual([
      "issue1:title,labels,labels,labels,assignees,closed,body,reopened,body",
      "issue3:opened",
    ]);
    expect(event?.cursor).toEqual({ n: 5, at: at + 4_000, branch: short("0"), heads: [] });
  });

  test("what came before the cursor is not told again", () => {
    const spec = { issues: [{ n: 1, updated: T0, events: [["ClosedEvent", T0] as const] }] };
    expect(due(spec)).toBeNull();
  });

  test("a PR opened is told with its head, and joins the heads that later polls compare", () => {
    const event = due({ prs: [{ n: 9, made: T0 + 1_000, head: sha("c") }] });
    expect(event?.items).toEqual([
      { type: "pr", number: 9, changes: [{ what: "opened", at: T0 + 1_000 }], head: { to: sha("c") } },
    ]);
    expect(event?.cursor.heads).toEqual([[9, short("c")]]);
  });

  test("a merge is one change, not a merge and a close, while an earlier close stays its own", () => {
    const merge = T0 + 60_000;
    const event = due({
      prs: [
        {
          n: 5,
          state: "closed",
          events: [
            ["ClosedEvent", T0 + 10_000],
            ["ReopenedEvent", T0 + 20_000],
            ["MergedEvent", merge],
            ["ClosedEvent", merge + 1_000],
          ],
        },
        { n: 6, state: "closed", events: [["ClosedEvent", T0 + 5_000]] },
      ],
    });
    expect(words(event)).toEqual(["pr5:closed,reopened,merged", "pr6:closed"]);
  });

  test("a change is told only once a minute old, and an unsettled one stays out of the cursor", () => {
    const clock = T0 + 600_000;
    const spec: RepoSpec = {
      issues: [{ n: 1, made: clock - REPO_SETTLE_MS + 1 }],
      prs: [{ n: 2, made: clock - REPO_SETTLE_MS + 1 }],
    };
    expect(due(spec, { clock })).toBeNull();
    const with3 = due({ ...spec, issues: [...(spec.issues ?? []), { n: 3, made: clock - 120_000 }] }, { clock });
    expect(words(with3)).toEqual(["issue3:opened"]);
    expect(with3?.cursor.heads).toEqual([]);
    if (with3 === null) throw new Error("nothing due");
    expect(words(due(spec, { cursor: with3.cursor, clock: clock + 1 }))).toEqual(["issue1:opened", "pr2:opened"]);
  });

  test("a head or branch move is told once two polls in a row show one, and its baseline is kept until then", () => {
    const cursor: WatchRepoCursor = { ...told, heads: [[2, short("a")]] };
    const moved: RepoSpec = { prs: [{ n: 2, head: sha("b") }], branch: sha("1") };
    const still: RepoSpec = { prs: [{ n: 2 }] };
    expect(due(moved, { cursor, before: still })).toBeNull();
    // A new leader has no poll before its first.
    expect(due(moved, { cursor, before: null })).toBeNull();
    const event = due(moved, { cursor });
    expect(event?.items).toEqual([{ type: "pr", number: 2, changes: [], head: { from: short("a"), to: sha("b") } }]);
    expect(event?.branch).toEqual({ from: short("0"), to: sha("1") });
    expect(event?.cursor).toMatchObject({ branch: short("1"), heads: [[2, short("b")]] });
    // Something else due meanwhile does not carry the unsettled move past.
    const beside = due({ ...moved, issues: [{ n: 7, made: T0 + 1 }] }, { cursor, before: still });
    expect(beside?.cursor).toMatchObject({ branch: short("0"), heads: [[2, short("a")]] });
    expect(beside?.branch).toBeUndefined();
  });

  test("the first read sets the baseline: silent for a quiet repository, and telling what moved since the watch", () => {
    const first: WatchRepoCursor = { n: 0, at: T0 };
    const quiet = due({ prs: [{ n: 2 }] }, { cursor: first, before: null });
    expect(quiet).toEqual({
      kind: "repo",
      cursor: { n: 1, at: T0, branch: short("0"), heads: [[2, short("a")]] },
      items: [],
    });
    const event = due(
      { prs: [{ n: 2, updated: T0 + 5 }, { n: 3 }], pushedAt: T0 + 5 },
      { cursor: first, before: null },
    );
    expect(event?.items).toEqual([{ type: "pr", number: 2, changes: [], head: { to: sha("a") } }]);
    expect(event?.branch).toEqual({ to: sha("0") });
  });

  test("a page that no longer reaches the last look says so once, and one that does is quiet", () => {
    const at = T0 + 1_000_000;
    const busy: RepoSpec = { issues: Array.from({ length: 50 }, (_, i) => ({ n: i + 1, updated: at + i })) };
    expect(due(busy, { quietAt: at + 10 })).toBeNull();
    const event = due(busy, { quietAt: at - 1 });
    expect(event).toMatchObject({ items: [], more: true, cursor: { at } });
    if (event === null) throw new Error("nothing due");
    expect(due(busy, { cursor: event.cursor })).toBeNull();
  });

  test("an item whose own history no longer reaches the cursor says there is more", () => {
    const events = Array.from({ length: 20 }, (_, i): Event => ["LabeledEvent", T0 + 1_000 + i]);
    expect(due({ issues: [{ n: 1, events }] })?.more).toBe(true);
    const older = events.with(0, ["LabeledEvent", T0 - 1]);
    expect(due({ issues: [{ n: 1, events: older }] })?.more).toBeUndefined();
  });

  test("the largest event fits a frame of its own and its note one push", () => {
    const at = T0 + 1_000;
    const events = Array.from({ length: 20 }, (_, i): Event => ["LabeledEvent", at + i]);
    const long = "f".repeat(64);
    const event = due(
      {
        issues: Array.from({ length: 50 }, (_, i) => ({ n: 900_000 + i, made: at, events, edits: [at + 1] })),
        prs: Array.from({ length: 50 }, (_, i) => ({ n: 800_000 + i, head: long, events: [["ReopenedEvent", at]] })),
        branch: long,
      },
      { cursor: { ...told, heads: Array.from({ length: 50 }, (_, i) => [800_000 + i, short("a")] as const) } },
    );
    if (event === null) throw new Error("nothing due");
    expect(event.more).toBe(true);
    const request = { events: [{ id: ID, key: `repo:${event.cursor.n}`, event }] };
    expect(watchJsonBytes(request)).toBeLessThan(WATCH_EVENT_JSON_MAX);
    expect(parseWatchEvent(request)).not.toBeNull();

    const change = (what: "opened" | "closed" | "reopened" | "merged") => ({ what, at });
    const wide: WatchEventBody = {
      ...event,
      items: Array.from({ length: 40 }, (_, i) => ({
        type: "pr",
        number: 900_000 + i,
        changes: [change("closed"), change("reopened"), change("closed"), change("reopened"), change("merged")],
        head: { from: short("a"), to: long },
      })),
    };
    const repo = { owner: "o".repeat(39), repo: "r".repeat(100) };
    const { text } = watchNote({ id: ID, target: { kind: "repo", repo }, events: [wide] });
    expect(Buffer.byteLength(text)).toBeLessThan(MESSAGE_PUSH_MAX);
  });
});
