// Builds the usage report's two datasets and its page from every snapshot kept (README.md beside it).
//
//   bun build.ts --data <dir>
//
// Reads <dir>/config.json (optional) and every <dir>/snapshots/*/usage-*.json, and writes <dir>/out/:
//   fleet-usage.csv   the `usage` dataset
//   retention.csv     the `retention` dataset: per machine and Claude account, the first day from which the
//                     snapshots chain into whole history
//   index-doc.json    the `files/index.html` document ({"text": page}): page.html beside this file with its
//                     SNAPSHOT_AT and SNAPSHOT_OTHERS filled from each machine's newest snapshot
//
// Every snapshot, never only the newest: Claude Code deletes a transcript once it has gone untouched for
// cleanupPeriodDays (30 when unset), so an older snapshot is the only copy of the days a newer one has lost. Per
// machine, account and day:
// - the newest snapshot that holds the day whole wins, even with no rows for it (the day then had no usage). A
//   snapshot holds a day whole from (collected - keep days) + 1 day up to the day before it was collected; the
//   collection day itself is partial.
// - a day no snapshot holds whole takes the snapshot with the most tokens that day: each is a lower bound, one cut
//   by the clock, one by deletion.
// Codex keeps its session logs, so a Codex account has no retention and its newest snapshot wins.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { argOf, COLUMNS } from "./collect.ts";

const DEFAULT_KEEP = 30;
const DAY_MS = 86_400_000;
const SEP = "\u0001";

export interface Config {
  /** An exclave's name (`default` for ~/.claude) or a Codex login's hash -> the name the page shows. */
  readonly accounts: Readonly<Record<string, string>>;
  /** In order, the first whose `match` finds a project names it: `name`, with `$1`… its groups. */
  readonly projects: readonly { readonly match: RegExp; readonly name: string }[];
}

interface Row {
  readonly harness: string;
  readonly model: string;
  readonly project: string;
  /** input, output, cache write 5m, cache write 1h, cache read, messages, sessions */
  readonly counters: readonly number[];
}

export interface Snapshot {
  readonly path: string;
  readonly machine: string;
  readonly tz: string;
  readonly at: number;
  /** The collection's day and time in `tz`. */
  readonly dayAt: string;
  readonly timeAt: string;
  readonly other: readonly string[];
  /** Absent from snapshots before 2026-12-02, which had every account unset. */
  readonly keepReported: Readonly<Record<string, number | null>>;
  /** Codex exclave -> its login's hash; absent before 2026-12-02. */
  readonly codex: Readonly<Record<string, string | null>>;
  readonly exclaves: ReadonlySet<string>;
  /** `exclave SEP day` -> rows */
  readonly rows: ReadonlyMap<string, readonly Row[]>;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

function localParts(at: number, tz: string): { day: string; time: string } {
  const f = new Intl.DateTimeFormat("en-CA", {
    timeZone: tz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  });
  const p = Object.fromEntries(f.formatToParts(at).map((x) => [x.type, x.value]));
  return { day: `${p["year"]}-${p["month"]}-${p["day"]}`, time: `${p["hour"]}:${p["minute"]}` };
}

const addDays = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export function parseSnapshot(text: string, path: string): Snapshot {
  const d: unknown = JSON.parse(text);
  if (!isRecord(d) || d["cols"] !== COLUMNS) throw new Error(`${path}: not a snapshot with columns ${COLUMNS}`);
  const { machine, tz, at, h, a, m, p, rows } = d;
  if (typeof machine !== "string" || typeof tz !== "string" || typeof at !== "string")
    throw new Error(`${path}: no machine, tz or at`);
  if (!isStrings(h) || !isStrings(a) || !isStrings(m) || !isStrings(p) || !Array.isArray(rows))
    throw new Error(`${path}: malformed dictionaries or rows`);
  const atMs = Date.parse(at);
  const { day, time } = localParts(atMs, tz);
  const keepReported: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(isRecord(d["keep"]) ? d["keep"] : {}))
    keepReported[k] = typeof v === "number" ? v : null;
  const codex: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(isRecord(d["codex"]) ? d["codex"] : {}))
    codex[k] = typeof v === "string" ? v : null;
  const exclaves = new Set(Object.keys(keepReported));
  const byKey = new Map<string, Row[]>();
  for (const r of rows) {
    if (!Array.isArray(r) || r.length !== 12) throw new Error(`${path}: malformed row`);
    const [rowDay, hi, ai, mi, pi, ...counters] = r;
    const exclave = typeof ai === "number" ? a[ai] : undefined;
    const harness = typeof hi === "number" ? h[hi] : undefined;
    const model = typeof mi === "number" ? m[mi] : undefined;
    const project = typeof pi === "number" ? p[pi] : undefined;
    const nums = counters.filter((c) => typeof c === "number");
    if (
      typeof rowDay !== "string" ||
      exclave === undefined ||
      harness === undefined ||
      model === undefined ||
      project === undefined ||
      nums.length !== 7
    )
      throw new Error(`${path}: malformed row`);
    exclaves.add(exclave);
    const key = `${exclave}${SEP}${rowDay}`;
    const list = byKey.get(key) ?? [];
    list.push({ harness, model, project, counters: nums });
    byKey.set(key, list);
  }
  const other = isStrings(d["other"]) ? d["other"] : [];
  return { path, machine, tz, at: atMs, dayAt: day, timeAt: time, other, keepReported, codex, exclaves, rows: byKey };
}

export function parseConfig(text: string): Config {
  const d: unknown = JSON.parse(text);
  if (!isRecord(d)) throw new Error("config.json: not an object");
  const accounts: Record<string, string> = {};
  for (const [k, v] of Object.entries(isRecord(d["accounts"]) ? d["accounts"] : {}))
    if (typeof v === "string") accounts[k] = v;
  const projects: { match: RegExp; name: string }[] = [];
  for (const rule of Array.isArray(d["projects"]) ? d["projects"] : []) {
    if (!isRecord(rule) || typeof rule["match"] !== "string" || typeof rule["name"] !== "string")
      throw new Error("config.json: each projects entry is {match, name}");
    projects.push({ match: new RegExp(rule["match"], "u"), name: rule["name"] });
  }
  return { accounts, projects };
}

const isCodex = (exclave: string): boolean => exclave.startsWith("codex (");

/** Days of transcript retention; null for an account whose logs are never deleted. */
function keepOf(s: Snapshot, exclave: string): number | null {
  if (isCodex(exclave)) return null;
  return s.keepReported[exclave] ?? DEFAULT_KEEP;
}

function completeFrom(s: Snapshot, exclave: string): string {
  const keep = keepOf(s, exclave);
  return keep === null ? "0000-01-01" : addDays(s.dayAt, 1 - keep);
}

const whole = (s: Snapshot, exclave: string, day: string): boolean => completeFrom(s, exclave) <= day && day < s.dayAt;

const tokens = (s: Snapshot, exclave: string, day: string): number =>
  (s.rows.get(`${exclave}${SEP}${day}`) ?? []).reduce(
    (t, r) => t + r.counters.slice(0, 5).reduce((x, y) => x + y, 0),
    0,
  );

function pick(snaps: readonly Snapshot[], exclave: string, day: string): Snapshot | undefined {
  const wholeIn = snaps.filter((s) => whole(s, exclave, day));
  if (wholeIn.length > 0) return wholeIn.reduce((x, y) => (y.at > x.at ? y : x));
  const held = snaps.filter((s) => s.rows.has(`${exclave}${SEP}${day}`));
  return held.reduce<Snapshot | undefined>((x, y) => {
    if (x === undefined) return y;
    const tx = tokens(x, exclave, day);
    const ty = tokens(y, exclave, day);
    return ty > tx || (ty === tx && y.at > x.at) ? y : x;
  }, undefined);
}

function daysOf(snaps: readonly Snapshot[], exclave: string): Set<string> {
  const prefix = `${exclave}${SEP}`;
  return new Set(
    snaps.flatMap((s) => [...s.rows.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length))),
  );
}

/** First day from which the snapshots, newest back, cover every day whole with no gap. */
function chainedFrom(snaps: readonly Snapshot[], exclave: string): string {
  const [newest, ...older] = snaps.filter((s) => s.exclaves.has(exclave)).toSorted((x, y) => y.at - x.at);
  if (newest === undefined) throw new Error(`no snapshot holds ${exclave}`);
  let start = completeFrom(newest, exclave);
  for (const s of older) {
    if (start > s.dayAt) break;
    const from = completeFrom(s, exclave);
    if (from < start) start = from;
  }
  return start;
}

export function provider(model: string): string {
  if (model.startsWith("claude-")) return "Anthropic";
  if (["gpt-", "codex-", "o1", "o3", "o4"].some((p) => model.startsWith(p))) return "OpenAI";
  return "Other";
}

function projectName(p: string, config: Config): string {
  for (const rule of config.projects) {
    const m = rule.match.exec(p);
    if (m !== null) return rule.name.replaceAll(/\$(\d)/gu, (_, i: string) => m[Number(i)] ?? "");
  }
  return p;
}

/**
 * Account names per machine. A Codex login is named by its account, so two logins of one ChatGPT account (the
 * user's own and séance's) are one account; the hash comes from the machine's newest snapshot that carries one.
 */
function accountNames(
  byMachine: ReadonlyMap<string, readonly Snapshot[]>,
  config: Config,
): (machine: string, exclave: string) => string {
  const loginOf = new Map<string, string>();
  for (const [machine, snaps] of byMachine)
    for (const s of snaps.toSorted((x, y) => x.at - y.at))
      for (const [exclave, hash] of Object.entries(s.codex))
        if (hash !== null) loginOf.set(`${machine}${SEP}${exclave}`, hash);
  const distinct = new Set(loginOf.values());
  return (machine, exclave) => {
    const hash = loginOf.get(`${machine}${SEP}${exclave}`);
    if (hash === undefined) return config.accounts[exclave] ?? exclave;
    return config.accounts[hash] ?? (distinct.size === 1 ? "Codex" : `Codex (${hash.slice(0, 6)})`);
  };
}

function csv(rows: readonly (readonly (string | number)[])[]): string {
  const cell = (v: string | number): string => {
    const s = String(v);
    return /[",\r\n]/u.test(s) ? `"${s.replaceAll('"', '""')}"` : s;
  };
  return rows.map((r) => r.map(cell).join(",")).join("\n") + "\n";
}

const joinNames = (names: readonly string[]): string =>
  names.length <= 1 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;

function longDay(day: string): string {
  const d = new Date(`${day}T00:00:00Z`);
  return `${d.getUTCDate()} ${d.toLocaleString("en-GB", { month: "short", timeZone: "UTC" })} ${d.getUTCFullYear()}`;
}

const zoneName = (tz: string): string => `${(tz.split("/").at(-1) ?? tz).replaceAll("_", " ")} time`;

/** The page's SNAPSHOT_OTHERS and SNAPSHOT_AT, from each machine's newest snapshot. */
export function snapshotTexts(newest: ReadonlyMap<string, Snapshot>): { others: string; at: string } {
  const machines = [...newest.keys()].toSorted();
  const found = new Map<string, string[]>();
  for (const m of machines)
    for (const name of newest.get(m)?.other ?? []) found.set(name, [...(found.get(name) ?? []), m]);
  const parts = [...found.entries()]
    .toSorted(([x], [y]) => (x < y ? -1 : 1))
    .map(([name, ms]) => `${name} sessions (found on ${joinNames(ms)})`);
  const others = parts.length > 0 ? `${joinNames(parts)}, which this report doesn’t read yet, and` : "";
  const snaps = machines.flatMap((m) => newest.get(m) ?? []);
  const first = snaps[0];
  if (first === undefined) return { others, at: "" };
  if (snaps.every((s) => s.dayAt === first.dayAt)) {
    const times = snaps.map((s) => s.timeAt).toSorted();
    const when = times[0] === times.at(-1) ? `at ${times[0]}` : `between ${times[0]} and ${times.at(-1)}`;
    return { others, at: `${longDay(first.dayAt)} ${when} ${zoneName(first.tz)}, on ${joinNames(machines)}` };
  }
  return {
    others,
    at: `${snaps.map((s) => `${s.machine} on ${longDay(s.dayAt)} at ${s.timeAt}`).join("; ")} (${zoneName(first.tz)})`,
  };
}

export interface Built {
  readonly usage: string;
  readonly retention: string;
  readonly page: string;
  readonly log: readonly string[];
}

export function build(snapshots: readonly Snapshot[], config: Config, pageTemplate: string): Built {
  const byMachine = new Map<string, Snapshot[]>();
  for (const s of snapshots) byMachine.set(s.machine, [...(byMachine.get(s.machine) ?? []), s]);
  const accountOf = accountNames(byMachine, config);
  const agg = new Map<string, number[]>();
  const retention: (string | number)[][] = [];
  const log: string[] = [];
  for (const [machine, snaps] of [...byMachine].toSorted(([x], [y]) => (x < y ? -1 : 1))) {
    const exclaves = [...new Set(snaps.flatMap((s) => [...s.exclaves]))].toSorted();
    for (const exclave of exclaves) {
      for (const day of daysOf(snaps, exclave)) {
        const s = pick(snaps, exclave, day);
        for (const r of s?.rows.get(`${exclave}${SEP}${day}`) ?? []) {
          const key = [
            day,
            machine,
            r.harness,
            accountOf(machine, exclave),
            provider(r.model),
            r.model,
            projectName(r.project, config),
          ].join(SEP);
          const acc = agg.get(key) ?? [0, 0, 0, 0, 0, 0, 0];
          r.counters.forEach((c, i) => (acc[i] = (acc[i] ?? 0) + c));
          agg.set(key, acc);
        }
      }
      if (isCodex(exclave)) continue;
      const newest = snaps.filter((s) => s.exclaves.has(exclave)).reduce((x, y) => (y.at > x.at ? y : x));
      const reported = newest.keepReported[exclave];
      retention.push([
        machine,
        accountOf(machine, exclave),
        keepOf(newest, exclave) ?? "",
        reported === undefined || reported === null ? "unset (default)" : "set",
        chainedFrom(snaps, exclave),
        `${newest.dayAt} ${newest.timeAt}`,
      ]);
    }
    log.push(`${machine}: ${snaps.length} snapshot(s), newest ${snaps.reduce((x, y) => (y.at > x.at ? y : x)).path}`);
  }

  const usageRows = [...agg]
    .map(([k, v]): (string | number)[] => [k.split(SEP), v].flat())
    .toSorted((x, y) => {
      for (let i = 0; i < 7; i++) if (x[i] !== y[i]) return String(x[i]) < String(y[i]) ? -1 : 1;
      return 0;
    });
  const usage = csv([
    [
      "day",
      "machine",
      "harness",
      "account",
      "provider",
      "model",
      "project",
      "input",
      "output",
      "cache_write_5m",
      "cache_write_1h",
      "cache_read",
      "messages",
      "sessions",
    ],
    ...usageRows,
  ]);
  const retentionCsv = csv([
    ["machine", "account", "keep_days", "setting", "complete_from", "collected_at"],
    ...retention,
  ]);

  const newest = new Map([...byMachine].map(([m, snaps]) => [m, snaps.reduce((x, y) => (y.at > x.at ? y : x))]));
  const { others, at } = snapshotTexts(newest);
  let page = pageTemplate;
  for (const [placeholder, value] of [
    ["SNAPSHOT_OTHERS", others],
    ["SNAPSHOT_AT", at],
  ] as const) {
    if (!page.includes(placeholder)) throw new Error(`page.html has no ${placeholder}`);
    page = page.replace(placeholder, value);
  }
  log.push(
    `${usageRows.length} usage rows, ${retention.length} retention rows; page ${page.length} chars`,
    `snapshot: ${at}`,
    `not read: ${others || "(none)"}`,
  );
  return { usage, retention: retentionCsv, page, log };
}

if (import.meta.main) {
  const data = argOf("--data");
  if (data === undefined) throw new Error("--data <dir> is required");
  let config: Config = { accounts: {}, projects: [] };
  try {
    config = parseConfig(readFileSync(join(data, "config.json"), "utf8"));
  } catch (e) {
    if (!(e instanceof Error && "code" in e && e.code === "ENOENT")) throw e;
  }
  const paths = [...new Bun.Glob("snapshots/*/usage-*.json").scanSync({ cwd: data })].toSorted();
  if (paths.length === 0) throw new Error(`no snapshots under ${join(data, "snapshots")}`);
  const built = build(
    paths.map((p) => parseSnapshot(readFileSync(join(data, p), "utf8"), p)),
    config,
    readFileSync(join(import.meta.dir, "page.html"), "utf8"),
  );
  const out = join(data, "out");
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "fleet-usage.csv"), built.usage);
  writeFileSync(join(out, "retention.csv"), built.retention);
  writeFileSync(join(out, "index-doc.json"), JSON.stringify({ text: built.page }));
  for (const line of built.log) console.error(line);
}
