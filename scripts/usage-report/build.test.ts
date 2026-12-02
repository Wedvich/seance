import { describe, expect, test } from "bun:test";
import { build, parseConfig, parseSnapshot, type Snapshot } from "./build.ts";
import { COLUMNS, usageNotes } from "./collect.ts";
import { reassemble } from "./reassemble.ts";

const PAGE = "<p>Not counted: SNAPSHOT_OTHERS chats. Snapshot: collected SNAPSHOT_AT.</p>";
const CONFIG = parseConfig(
  JSON.stringify({
    accounts: { default: "Claude One", "codex (own)": "Codex (own login)" },
    projects: [{ match: "^~/ws/\\.wt-(\\w+)-", name: "owner/$1" }],
  }),
);

type Row = [string, number, number, number, number, number, number, number, number, number, number, number];

interface Fixture {
  machine?: string;
  at: string;
  rows: Row[];
  keep?: Record<string, number | null>;
  codex?: Record<string, string | null>;
  other?: string[];
}

/** a: 0 default, 1 work, 2 codex (own), 3 codex (séance); p: 0 owner/repo, 1 a deleted worktree's path */
function snapshot({
  machine = "Box",
  at,
  rows,
  keep = { default: null, work: null },
  codex,
  other = [],
}: Fixture): Snapshot {
  const json = JSON.stringify({
    v: 1,
    machine,
    tz: "Europe/Oslo",
    at,
    other,
    keep,
    ...(codex === undefined ? {} : { codex }),
    cols: COLUMNS,
    h: ["Claude Code", "Codex"],
    a: ["default", "work", "codex (own)", "codex (séance)"],
    m: ["claude-opus-5-5", "gpt-5.5-codex"],
    p: ["owner/repo", "~/ws/.wt-tool-fix"],
    rows,
  });
  return parseSnapshot(json, `snapshots/${at.slice(0, 10)}/usage-${machine}.json`);
}

const day = (base: string, n: number): string =>
  new Date(Date.parse(`${base}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** Collected 2 Dec 2026 11:37 Oslo: whole for `default` from 3 Nov, one row a day until the partial 2 Dec. */
const BASE_ROWS: Row[] = Array.from({ length: 30 }, (_, i): Row => [
  day("2026-11-03", i),
  0,
  0,
  0,
  0,
  100 + i,
  1,
  0,
  0,
  0,
  1,
  1,
]);
const base = snapshot({ at: "2026-12-02T10:37:00Z", rows: BASE_ROWS });

/** A later collection: days before `from` deleted, the old partial day finished (doubled), one new day. */
function later(at: string, from: string, extra: string, keep?: Record<string, number | null>): Snapshot {
  const rows = BASE_ROWS.filter((r) => r[0] >= from).map((r): Row =>
    r[0] === "2026-12-02" ? [r[0], 0, 0, 0, 0, r[5] * 2, 1, 0, 0, 0, 1, 1] : r,
  );
  rows.push([extra, 0, 0, 0, 0, 1000, 10, 0, 0, 0, 1, 1]);
  return snapshot({ at, rows, ...(keep === undefined ? {} : { keep: { default: null, work: null, ...keep } }) });
}

interface Parsed {
  readonly usage: Record<string, string>[];
  readonly retention: Record<string, string>[];
  readonly page: string;
}

function parseCsv(text: string): Record<string, string>[] {
  const [head = "", ...lines] = text.trimEnd().split("\n");
  const cols = head.split(",");
  return lines.map((l) => Object.fromEntries(l.split(",").map((v, i) => [cols[i] ?? "", v])));
}

function run(snaps: readonly Snapshot[]): Parsed {
  const built = build(snaps, CONFIG, PAGE);
  return { usage: parseCsv(built.usage), retention: parseCsv(built.retention), page: built.page };
}

function inputByDay(p: Parsed, account = "Claude One"): Map<string, number> {
  const days = new Map<string, number>();
  for (const r of p.usage)
    if (r["account"] === account) days.set(r["day"] ?? "", (days.get(r["day"] ?? "") ?? 0) + Number(r["input"]));
  return days;
}

const old = new Map(BASE_ROWS.map((r) => [r[0], r[5]]));
const retentionOf = (p: Parsed, account = "Claude One"): Record<string, string> | undefined =>
  p.retention.find((r) => r["account"] === account);

describe("build merges every snapshot", () => {
  test("a refresh within the retention period chains onto the older snapshot", () => {
    const p = run([base, later("2026-12-20T10:00:00Z", "2026-11-21", "2026-12-19")]);
    const days = inputByDay(p);
    for (const [d, v] of old) if (d < "2026-12-02") expect([d, days.get(d)]).toEqual([d, v]);
    expect(days.get("2026-12-02")).toBe(2 * (old.get("2026-12-02") ?? 0));
    expect(days.get("2026-12-19")).toBe(1000);
    expect(retentionOf(p)).toMatchObject({ complete_from: "2026-11-03", keep_days: "30", setting: "unset (default)" });
    expect(retentionOf(p)?.["collected_at"]).toStartWith("2026-12-20");
  });

  test("a gap longer than the retention period breaks the chain but keeps the old days", () => {
    const p = run([base, later("2027-01-15T10:00:00Z", "2026-12-17", "2027-01-14")]);
    expect(retentionOf(p)?.["complete_from"]).toBe("2026-12-17");
    const days = inputByDay(p);
    for (const [d, v] of old) if (d < "2026-12-02") expect(days.get(d)).toBe(v);
  });

  test("the newest snapshot holding a day whole wins even with no rows, and its keep counts", () => {
    const newer = later("2026-12-20T10:00:00Z", "2026-11-21", "2026-12-19", { default: 90 });
    const emptied = snapshot({
      at: "2026-12-20T10:00:00Z",
      keep: { default: 90, work: null },
      rows: BASE_ROWS.filter((r) => r[0] >= "2026-11-21" && r[0] !== "2026-11-25"),
    });
    const p = run([base, emptied]);
    expect(inputByDay(p).get("2026-11-25")).toBeUndefined();
    expect(retentionOf(p)).toMatchObject({ keep_days: "90", setting: "set", complete_from: "2026-09-22" });
    expect(run([base, newer]).usage.length).toBeGreaterThan(0);
  });

  test("a day no snapshot holds whole takes the copy with the most tokens", () => {
    const partial = snapshot({ at: "2026-12-02T10:37:00Z", rows: [["2026-10-01", 0, 0, 0, 0, 5, 0, 0, 0, 0, 1, 0]] });
    const fuller = snapshot({ at: "2026-11-30T10:00:00Z", rows: [["2026-10-01", 0, 0, 0, 0, 9, 0, 0, 0, 0, 1, 0]] });
    expect(inputByDay(run([partial, fuller])).get("2026-10-01")).toBe(9);
  });

  test("the order snapshots are given in does not matter", () => {
    const newer = later("2026-12-20T10:00:00Z", "2026-11-21", "2026-12-19");
    expect(build([base, newer], CONFIG, PAGE)).toEqual(build([newer, base], CONFIG, PAGE));
  });
});

describe("names", () => {
  const codexRows: Row[] = [
    ["2026-12-01", 1, 2, 1, 0, 10, 1, 0, 0, 0, 1, 1],
    ["2026-12-01", 1, 3, 1, 0, 20, 1, 0, 0, 0, 1, 1],
  ];

  test("two Codex logins of one account are one account", () => {
    const p = run([
      snapshot({
        at: "2026-12-02T10:00:00Z",
        rows: codexRows,
        codex: { "codex (own)": "aaaa", "codex (séance)": "aaaa" },
      }),
    ]);
    expect(p.usage.map((r) => [r["account"], r["provider"], r["input"]])).toEqual([["Codex", "OpenAI", "30"]]);
  });

  test("logins of different accounts stay apart, and a login an older snapshot did not hash keeps its name", () => {
    const two = run([
      snapshot({
        at: "2026-12-02T10:00:00Z",
        rows: codexRows,
        codex: { "codex (own)": "aaaaaaaa", "codex (séance)": "bbbbbbbb" },
      }),
    ]);
    expect(two.usage.map((r) => r["account"]).toSorted()).toEqual(["Codex (aaaaaa)", "Codex (bbbbbb)"]);
    const unhashed = run([snapshot({ at: "2026-12-02T10:00:00Z", rows: codexRows })]);
    expect(unhashed.usage.map((r) => r["account"]).toSorted()).toEqual(["Codex (own login)", "codex (séance)"]);
  });

  test("Codex accounts have no retention row; projects follow the configured rules", () => {
    const p = run([
      snapshot({ at: "2026-12-02T10:00:00Z", rows: [...codexRows, ["2026-12-01", 0, 1, 0, 1, 1, 1, 0, 0, 0, 1, 1]] }),
    ]);
    expect(p.retention.map((r) => r["account"])).toEqual(["Claude One", "work"]);
    expect(p.usage.find((r) => r["account"] === "work")?.["project"]).toBe("owner/tool");
  });

  test("the page names the snapshot and the harnesses not read", () => {
    const a = snapshot({ machine: "A", at: "2026-12-02T10:37:00Z", rows: [], other: ["Copilot CLI"] });
    const b = snapshot({ machine: "B", at: "2026-12-02T10:40:00Z", rows: [], other: ["Copilot CLI"] });
    expect(run([a, b]).page).toBe(
      "<p>Not counted: Copilot CLI sessions (found on A and B), which this report doesn’t read yet, and chats. " +
        "Snapshot: collected 2 Dec 2026 between 11:37 and 11:40 Oslo time, on A and B.</p>",
    );
    expect(() => build([a], CONFIG, "<p>no placeholders</p>")).toThrow("SNAPSHOT_OTHERS");
  });
});

describe("reassemble", () => {
  const json = JSON.stringify({ at: "2026-12-02T10:00:00Z", rows: "x".repeat(50_000) });
  const notes = usageNotes("Box", json);

  test("joins a machine's parts in any order, as the inbox shows them, and verifies the hash", () => {
    expect(notes).toHaveLength(3);
    const shown = notes.map((n) => `From task t:\n${n}\n\`\`\`\nmore`).toReversed();
    const r = reassemble(shown);
    expect(r.snapshots.get("Box")).toBe(json);
    expect(r.log.at(-1)).toEndWith("OK");
  });

  test("names missing parts, a changed part and a probe, and writes none of them", () => {
    expect(reassemble(notes.slice(1)).log).toEqual([expect.stringContaining("missing parts 1 of 3")]);
    const tampered = notes.map((n, i) => (i === 1 ? n.replace("xx", "xy") : n));
    expect(reassemble(tampered).log).toEqual([expect.stringContaining("MISMATCH")]);
    const probe = reassemble(usageNotes("Box", json, true));
    expect([probe.snapshots.size, probe.log]).toEqual([0, [expect.stringContaining("probe")]]);
  });

  test("of two complete snapshots of one machine, the later collection wins", () => {
    const newer = JSON.stringify({ at: "2026-12-03T10:00:00Z", rows: [] });
    expect(reassemble([...usageNotes("Box", newer), ...notes]).snapshots.get("Box")).toBe(newer);
  });
});
