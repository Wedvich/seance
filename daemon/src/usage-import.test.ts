import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { USAGE_PROJECT_BUCKETS } from "@seance/shared";
import { usageImportAudit } from "./audit.ts";
import { parseImportArgs } from "./usage-cli.ts";
import {
  dayHours,
  parseProjectRules,
  parseSnapshot,
  planImport,
  SNAPSHOT_COLUMNS,
  type PlanInputs,
  type Snapshot,
} from "./usage-import.ts";
import { UsageStore, type FileMark, type UsageRecord } from "./usage-store.ts";

const cleanups: string[] = [];
afterAll(async () => {
  await Promise.all(cleanups.map((dir) => rm(dir, { recursive: true, force: true })));
});

const HOUR = 3600;
/** 2026-11-02 in Europe/Oslo (UTC+1 then): 2026-11-01T23:00Z to 2026-11-02T23:00Z. */
const NOV2 = Date.parse("2026-11-01T23:00:00Z") / 1000;
const MARK: FileMark = { ident: "1:1", offset: 0, state: null };

/** A snapshot as collect.ts writes it: dictionaries, then rows of indices and counts. */
function snapshotJson(
  rows: readonly (readonly [string, string, string, string, string, ...number[]])[],
  at = "2026-12-02T10:37:48.838Z",
): unknown {
  const dicts = { h: [] as string[], a: [] as string[], m: [] as string[], p: [] as string[] };
  const idx = (list: string[], value: string): number => {
    const i = list.indexOf(value);
    return i >= 0 ? i : list.push(value) - 1;
  };
  return {
    v: 1,
    machine: "WSL",
    tz: "Europe/Oslo",
    at,
    other: [],
    cols: SNAPSHOT_COLUMNS,
    ...dicts,
    rows: rows.map(([day, h, a, m, p, ...counts]) => [
      day,
      idx(dicts.h, h),
      idx(dicts.a, a),
      idx(dicts.m, m),
      idx(dicts.p, p),
      ...counts,
    ]),
  };
}

function snapshotOf(value: unknown): Snapshot {
  const snapshot = parseSnapshot(value);
  if (snapshot === null) throw new Error("fixture snapshot did not parse");
  return snapshot;
}

const INPUTS: PlanInputs = {
  known: new Set([
    "github.com/pengefix/pengefix-web",
    "dev.azure.com/pengefix/recruitment/_git/recruitment",
    "appfarm",
    "github.com/wedvich/seance",
  ]),
  spans: [
    { ag: "claude", x: "default", ac: "org:old", from: NOV2 - 90 * 24 * HOUR, to: NOV2 - 40 * 24 * HOUR },
    { ag: "claude", x: "default", ac: "org:one", from: NOV2 - 30 * 24 * HOUR, to: NOV2 + 30 * 24 * HOUR },
    { ag: "codex", x: "", ac: "codex:a:u", from: NOV2, to: NOV2 },
  ],
  rules: [{ match: /^~\/pengefix\d*\/\.?(?:wt-)?web-/u, name: "pengefix/pengefix-web" }],
};

function rec(fields: Partial<UsageRecord>): UsageRecord {
  return {
    ts: NOV2 + 10 * HOUR,
    ag: "claude",
    x: "default",
    ac: "org:one",
    e: "cli",
    m: "claude-opus-5-5",
    p: "github.com/pengefix/pengefix-web",
    key: null,
    session: null,
    in: 10,
    out: 10,
    cw5: 0,
    cw1: 0,
    cr: 0,
    ...fields,
  };
}

describe("parseSnapshot", () => {
  test("reads collect.ts's v1 rows by their dictionaries", () => {
    const snapshot = snapshotOf(
      snapshotJson([
        ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "pengefix/pengefix-web", 1, 2, 3, 4, 5, 6, 7],
      ]),
    );
    expect(snapshot).toEqual({
      machine: "WSL",
      tz: "Europe/Oslo",
      at: Math.floor(Date.parse("2026-12-02T10:37:48.838Z") / 1000),
      rows: [
        {
          day: "2026-11-02",
          harness: "Claude Code",
          account: "default",
          model: "claude-opus-5-5",
          project: "pengefix/pengefix-web",
          in: 1,
          out: 2,
          cw5: 3,
          cw1: 4,
          cr: 5,
          msgs: 6,
          sess: 7,
        },
      ],
    });
  });

  test("refuses the whole file for any row it cannot read", () => {
    const good = snapshotJson([["2026-11-02", "Claude Code", "default", "m", "p", 1, 1, 1, 1, 1, 1, 1]]);
    if (typeof good !== "object" || good === null) throw new Error("fixture");
    const variants: unknown[] = [
      { ...good, v: 2 },
      { ...good, cols: "day,h,a,m,p,in,out" },
      { ...good, tz: "Mars/Olympus" },
      { ...good, at: "yesterday" },
      { ...good, rows: [["2026-11-02", 9, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1]] },
      { ...good, rows: [["2026-11-02", 0, 0, 0, 0, -1, 1, 1, 1, 1, 1, 1]] },
      { ...good, rows: [["2026-11-02", 0, 0, 0, 0, 1.5, 1, 1, 1, 1, 1, 1]] },
      { ...good, rows: [["02.11.2026", 0, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1]] },
      { ...good, rows: [["2026-11-02", 0, 0, 0, 0, 1, 1, 1, 1, 1, 1]] },
    ];
    for (const value of variants) expect(parseSnapshot(value)).toBeNull();
  });
});

describe("dayHours", () => {
  test("a day in the zone as the UTC hours it spans, a daylight-saving day's 23 or 25 included", () => {
    const oslo = dayHours("Europe/Oslo");
    expect(oslo("2026-11-02")).toEqual({ from: NOV2, to: NOV2 + 24 * HOUR });
    const spring = oslo("2026-03-29");
    const autumn = oslo("2026-10-25");
    expect(spring === null ? null : (spring.to - spring.from) / HOUR).toBe(23);
    expect(autumn === null ? null : (autumn.to - autumn.from) / HOUR).toBe(25);
    expect(dayHours("UTC")("2026-11-02")).toEqual({ from: NOV2 + HOUR, to: NOV2 + 25 * HOUR });
  });

  test("a zone whose day starts off the hour cannot be cut from hourly rows", () => {
    expect(dayHours("Asia/Kolkata")("2026-11-02")).toBeNull();
  });
});

describe("planImport", () => {
  test("names rows the store's way: harness slugs, config dirs, accounts by time, projects it knows", () => {
    const snapshot = snapshotOf(
      snapshotJson([
        ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "pengefix/pengefix-web", 10, 0, 0, 0, 0, 1, 1],
        ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "~/pengefix2/web-perf", 5, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Claude Agent SDK", "default", "claude-opus-5-5", "~ (home)", 1, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Claude (seance)", "default", "claude-opus-5-5", "~/pengefix2", 1, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "recruitment/recruitment", 1, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "~/appfarm/appfarm", 1, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "~/ws/.wt-gone-thing", 7, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "(séance internals)", 1, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Codex", "codex (own)", "gpt-5.1-codex", "wedvich/seance", 2, 0, 0, 0, 0, 1, 1],
        ["2026-11-02", "Codex", "codex (séance)", "gpt-5.1-codex", "wedvich/seance", 3, 0, 0, 0, 0, 1, 1],
        ["2026-11-02", "Copilot", "default", "m", "p", 100, 0, 0, 0, 0, 1, 0],
        ["2026-11-02", "Claude Code", "not an id", "m", "p", 100, 0, 0, 0, 0, 1, 0],
        ["2026-12-02", "Claude Code", "default", "claude-opus-5-5", "pengefix/pengefix-web", 99, 0, 0, 0, 0, 1, 1],
      ]),
    );
    const plan = planImport(snapshot, INPUTS);
    expect(plan?.skipped).toBe(2);
    expect(plan?.other).toBe(7);
    // The snapshot's own day was cut short when it was taken: never imported.
    expect(plan?.days.map((day) => [day.day, day.ag, day.from, day.to])).toEqual([
      ["2026-11-02", "claude", NOV2, NOV2 + 24 * HOUR],
      ["2026-11-02", "codex", NOV2, NOV2 + 24 * HOUR],
    ]);
    const noon = NOV2 + 12 * HOUR;
    const [claude, codex] = plan?.days ?? [];
    expect(claude?.rows.map((row) => [row.h, row.x, row.ac, row.e, row.p, row.input, row.req, row.ses])).toEqual([
      [noon, "default", "org:one", "cli", "github.com/pengefix/pengefix-web", 15, 2, 1],
      [noon, "default", "org:one", "sdk-cli", USAGE_PROJECT_BUCKETS.home, 1, 1, 0],
      [noon, "default", "org:one", "seance", USAGE_PROJECT_BUCKETS.home, 1, 1, 0],
      [noon, "default", "org:one", "cli", "dev.azure.com/pengefix/recruitment/_git/recruitment", 1, 1, 0],
      [noon, "default", "org:one", "cli", "appfarm", 1, 1, 0],
      [noon, "default", "org:one", "cli", USAGE_PROJECT_BUCKETS.other, 7, 1, 0],
      [noon, "default", "org:one", "cli", USAGE_PROJECT_BUCKETS.seance, 1, 1, 0],
    ]);
    // Both Codex homes are one config dir to the store, filed under the account its logs named.
    expect(codex?.rows.map((row) => [row.x, row.ac, row.e, row.p, row.input, row.ses])).toEqual([
      ["", "codex:a:u", "codex", "github.com/wedvich/seance", 5, 2],
    ]);
  });

  test("an account the config dir held before the store's rows begin: the nearest one in time", () => {
    const snapshot = snapshotOf(
      snapshotJson([["2026-07-01", "Claude Code", "default", "m", "~ (home)", 1, 0, 0, 0, 0, 1, 0]]),
    );
    expect(planImport(snapshot, INPUTS)?.days[0]?.rows[0]?.ac).toBe("org:old");
    expect(planImport(snapshot, { ...INPUTS, spans: [] })?.days[0]?.rows[0]?.ac).toBe("");
  });
});

describe("UsageStore.replaceDays", () => {
  const snapshot = snapshotOf(
    snapshotJson([
      ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "pengefix/pengefix-web", 100, 0, 0, 0, 0, 4, 2],
      ["2026-11-03", "Claude Code", "default", "claude-opus-5-5", "pengefix/pengefix-web", 20, 0, 0, 0, 0, 1, 1],
    ]),
  );

  function seeded(): UsageStore {
    const store = UsageStore.memory();
    // Nov 2: part of the day survived on disk (two hours); Nov 3: all of it.
    store.apply("/a.jsonl", "/root", MARK, [
      rec({ key: "k1", ts: NOV2 + 2 * HOUR, session: "s1" }),
      rec({ key: "k2", ts: NOV2 + 20 * HOUR }),
      rec({ key: "k3", ts: NOV2 + 30 * HOUR, session: "s2" }),
    ]);
    return store;
  }

  test("a day the snapshot holds more of replaces the store's rows; a day the store holds whole stays", () => {
    const store = seeded();
    const before = store.page(0).rows;
    const cursor = Math.max(...before.map((row) => row.q));
    const plan = planImport(snapshot, INPUTS);
    if (plan === null) throw new Error("plan");
    expect(store.replaceDays(plan.days, false)).toEqual([
      { held: 40, snapshot: 100, replaced: true },
      { held: 20, snapshot: 20, replaced: false },
    ]);
    // A reader past every old row gets the zeroed hours and the day's row, each change a sequence number of its own.
    const changed = store.page(cursor).rows;
    expect(changed.map((row) => [row.h, row.in + row.out, row.req, row.ses])).toEqual([
      [NOV2 + 2 * HOUR, 0, 0, 0],
      [NOV2 + 20 * HOUR, 0, 0, 0],
      [NOV2 + 12 * HOUR, 100, 4, 2],
    ]);
    expect(new Set(changed.map((row) => row.q)).size).toBe(3);
    expect(Math.min(...changed.map((row) => row.q))).toBeGreaterThan(cursor);
    // Nov 3's row is as it was.
    expect(store.page(0).rows.find((row) => row.h === NOV2 + 30 * HOUR)).toEqual(
      before.find((row) => row.h === NOV2 + 30 * HOUR),
    );
    // A second import finds every day whole.
    expect(store.replaceDays(plan.days, false).map((outcome) => outcome.replaced)).toEqual([false, false]);
    expect(store.page(cursor).rows).toHaveLength(3);
  });

  test("an agent's day compares across its config dirs, so a response two readers filed under different dirs counts once", () => {
    // One session copied into two config dirs: the daemon credited its 40 tokens to default, the report to pengefix2.
    const store = UsageStore.memory();
    store.apply("/a.jsonl", "/root", MARK, [
      rec({ key: "k1", ts: NOV2 + 2 * HOUR }),
      rec({ key: "k2", ts: NOV2 + 3 * HOUR }),
      rec({ key: "k3", ts: NOV2 + 4 * HOUR, x: "pengefix2" }),
    ]);
    const tied = planImport(
      snapshotOf(
        snapshotJson([
          ["2026-11-02", "Claude Code", "pengefix2", "claude-opus-5-5", "pengefix/pengefix-web", 60, 0, 0, 0, 0, 3, 1],
        ]),
      ),
      INPUTS,
    );
    if (tied === null) throw new Error("plan");
    expect(store.replaceDays(tied.days, false)).toEqual([{ held: 60, snapshot: 60, replaced: false }]);

    // A snapshot with more of the day replaces every dir's rows, so the copy in default cannot stay beside it.
    const more = planImport(
      snapshotOf(
        snapshotJson([
          ["2026-11-02", "Claude Code", "pengefix2", "claude-opus-5-5", "pengefix/pengefix-web", 70, 0, 0, 0, 0, 3, 1],
          ["2026-11-02", "Claude Code", "default", "claude-opus-5-5", "pengefix/pengefix-web", 10, 0, 0, 0, 0, 1, 0],
        ]),
      ),
      INPUTS,
    );
    if (more === null) throw new Error("plan");
    expect(more.days).toHaveLength(1);
    expect(store.replaceDays(more.days, false)).toEqual([{ held: 60, snapshot: 80, replaced: true }]);
    const byDir = new Map<string, number>();
    for (const row of store.page(0).rows) byDir.set(row.x, (byDir.get(row.x) ?? 0) + row.in + row.out);
    expect(Object.fromEntries(byDir)).toEqual({ default: 10, pengefix2: 70 });
  });

  test("a dry run decides the same and writes nothing", () => {
    const store = seeded();
    const plan = planImport(snapshot, INPUTS);
    if (plan === null) throw new Error("plan");
    const before = store.page(0).rows;
    expect(store.replaceDays(plan.days, true).map((outcome) => outcome.replaced)).toEqual([true, false]);
    expect(store.page(0).rows).toEqual(before);
  });

  test("a row outside its day is refused and nothing is written", () => {
    const store = seeded();
    const before = store.page(0).rows;
    const day = {
      ag: "claude",
      from: NOV2,
      to: NOV2 + 24 * HOUR,
      rows: [
        {
          h: NOV2 + 24 * HOUR,
          x: "default",
          ac: "org:one",
          e: "cli",
          m: "m",
          p: "p",
          input: 1000,
          output: 0,
          cw5: 0,
          cw1: 0,
          cr: 0,
          req: 1,
          ses: 0,
        },
      ],
    };
    expect(() => store.replaceDays([day], false)).toThrow("outside its day");
    expect(store.page(0).rows).toEqual(before);
  });

  test("two processes writing one file never reuse a change sequence number", async () => {
    const dir = await mkdtemp(join(tmpdir(), "usage-import-"));
    cleanups.push(dir);
    const path = join(dir, "usage.sqlite");
    const daemon = await UsageStore.open(path);
    const cli = await UsageStore.open(path);
    daemon.apply("/a.jsonl", "/root", MARK, [rec({ key: "k1", ts: NOV2 + 2 * HOUR })]);
    const cursor = Math.max(...daemon.page(0).rows.map((row) => row.q));
    const plan = planImport(snapshot, INPUTS);
    if (plan === null) throw new Error("plan");
    cli.replaceDays(plan.days, false);
    // The daemon's next write goes on from the file's sequence, not from the count it held before the import.
    daemon.apply("/b.jsonl", "/root", MARK, [rec({ key: "k9", ts: NOV2 + 40 * HOUR })]);
    const after = daemon.page(cursor).rows;
    const qs = after.map((row) => row.q);
    expect(new Set(qs).size).toBe(qs.length);
    expect(after.at(-1)?.h).toBe(NOV2 + 40 * HOUR);
    expect(after.at(-1)?.q).toBe(Math.max(...qs));
    cli.close();
    daemon.close();
  });
});

test("the import's audit line: the owner's shell and counts, nothing the snapshot named", async () => {
  const lines: string[] = [];
  await usageImportAudit((line) => {
    lines.push(line);
  })(65, 3, 267_165_010);
  expect(lines).toEqual(["audit usage origin=cli op=import days=65 replaced=3 tokens=267165010"]);
});

describe("parseImportArgs", () => {
  test("a snapshot path, the rules file and the dry run, in any order", () => {
    expect(parseImportArgs(["s.json"])).toEqual({ file: "s.json", dryRun: false });
    expect(parseImportArgs(["--dry-run", "s.json", "--projects", "c.json"])).toEqual({
      file: "s.json",
      projects: "c.json",
      dryRun: true,
    });
    expect(parseImportArgs([])).toBeNull();
    expect(parseImportArgs(["a.json", "b.json"])).toBeNull();
    expect(parseImportArgs(["s.json", "--projects"])).toBeNull();
    expect(parseImportArgs(["s.json", "--force"])).toBeNull();
  });
});

describe("parseProjectRules", () => {
  test("the report config's ordered {match, name} rules; anything else is refused", () => {
    const rules = parseProjectRules({
      projects: [
        { match: "^~/x-", name: "o/r" },
        { match: "^~/(y)", name: "o/$1" },
      ],
      artifact: "ignored",
    });
    expect(rules?.map((rule) => [rule.match.test("~/x-1"), rule.match.unicode, rule.name])).toEqual([
      [true, true, "o/r"],
      [false, true, "o/$1"],
    ]);
    expect(parseProjectRules({ projects: [{ match: "(", name: "o/r" }] })).toBeNull();
    expect(parseProjectRules({ projects: [{ match: "x" }] })).toBeNull();
    expect(parseProjectRules({})).toBeNull();
  });
});
