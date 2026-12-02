import { isRecord, USAGE_LIMITS, USAGE_PROJECT_BUCKETS } from "@seance/shared";
import { DEFAULT_EXCLAVE, EXCLAVE_NAME } from "./exclaves.ts";
import { usageLabel } from "./usage-read.ts";
import type { AccountSpan, ImportDay, ImportRow } from "./usage-store.ts";

/**
 * The interim usage report's snapshots into this machine's usage store (DESIGN.md, Daemon, "Token usage", the import):
 * days Claude Code deleted the transcripts of before the daemon's first read, which only a snapshot still holds. Pure:
 * `seance usage import` reads the file and the store, and the store decides and writes (`UsageStore.replaceDays`).
 *
 * A snapshot is `scripts/usage-report/collect.ts`'s `v: 1` JSON: one machine's rows per day in the report's time zone,
 * harness, config dir, model and project, named the report's way. Each becomes a row of the store's own: its day's
 * noon hour, the store's harness slug, the account the store files that config dir under, and a project the store
 * already knows by name or a bucket, never the path a snapshot keeps for a deleted worktree.
 */

/** `collect.ts`'s column order; any other is refused. */
export const SNAPSHOT_COLUMNS = "day,h,a,m,p,in,out,cw5,cw1,cr,msgs,sess";

export interface SnapshotRow {
  readonly day: string;
  readonly harness: string;
  readonly account: string;
  readonly model: string;
  readonly project: string;
  readonly in: number;
  readonly out: number;
  readonly cw5: number;
  readonly cw1: number;
  readonly cr: number;
  readonly msgs: number;
  readonly sess: number;
}

export interface Snapshot {
  readonly machine: string;
  readonly tz: string;
  /** When it was collected, Unix seconds: its own day was cut short and is never imported. */
  readonly at: number;
  readonly rows: readonly SnapshotRow[];
}

/** The report's `projects` rules (its config.json): the first whose `match` finds a project names it, `$1` its group. */
export interface ProjectRule {
  readonly match: RegExp;
  readonly name: string;
}

export interface ImportPlan {
  /** Every day before the snapshot's own, per agent and config dir, sorted. */
  readonly days: readonly (ImportDay & { readonly day: string })[];
  /** Rows left out: a config dir or harness the store has no name for. */
  readonly skipped: number;
  /** Tokens filed under `(other)`: a project the store knows no repo for. */
  readonly other: number;
}

const DAY = /^\d{4}-\d{2}-\d{2}$/u;
const HOUR = 3600;
/** Where in its day a snapshot row is put: noon is that same date in any zone within eleven hours of the report's. */
const NOON = 12 * HOUR;

const isCount = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) >= 0;

function stringList(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string") ? value : null;
}

/** A Unix time's date in the zone, as the report wrote its days; null for a zone this runtime does not know. */
function zoneDay(zone: string): ((s: number) => string) | null {
  let format: Intl.DateTimeFormat;
  try {
    format = new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" });
  } catch {
    return null;
  }
  return (s) => format.format(new Date(s * 1000));
}

/** All or nothing: a row this cannot read would be a day imported short. */
export function parseSnapshot(value: unknown): Snapshot | null {
  if (!isRecord(value) || value["v"] !== 1 || value["cols"] !== SNAPSHOT_COLUMNS) return null;
  const { machine, tz } = value;
  const at = typeof value["at"] === "string" ? Date.parse(value["at"]) : Number.NaN;
  if (typeof machine !== "string" || machine === "" || typeof tz !== "string" || !Number.isFinite(at)) return null;
  if (zoneDay(tz) === null) return null;
  const harnesses = stringList(value["h"]);
  const accounts = stringList(value["a"]);
  const models = stringList(value["m"]);
  const projects = stringList(value["p"]);
  if (harnesses === null || accounts === null || models === null || projects === null) return null;
  if (!Array.isArray(value["rows"])) return null;
  const rows: SnapshotRow[] = [];
  for (const row of value["rows"]) {
    if (!Array.isArray(row) || row.length !== 12) return null;
    const [day, h, a, m, p]: unknown[] = row;
    const counts = row.slice(5).filter(isCount);
    if (typeof day !== "string" || !DAY.test(day) || counts.length !== 7) return null;
    const harness = isCount(h) ? harnesses[h] : undefined;
    const account = isCount(a) ? accounts[a] : undefined;
    const model = isCount(m) ? models[m] : undefined;
    const project = isCount(p) ? projects[p] : undefined;
    if (harness === undefined || account === undefined || model === undefined || project === undefined) return null;
    const [input = 0, out = 0, cw5 = 0, cw1 = 0, cr = 0, msgs = 0, sess = 0] = counts;
    rows.push({ day, harness, account, model, project, in: input, out, cw5, cw1, cr, msgs, sess });
  }
  return { machine, tz, at: Math.floor(at / 1000), rows };
}

/**
 * A zone's day as UTC hours `[from, to)`; null for a day that does not start and end on the hour (a zone a half hour
 * off UTC), which hourly rows cannot cut, or a zone this runtime does not know.
 */
export function dayHours(zone: string): (day: string) => { readonly from: number; readonly to: number } | null {
  const dayOf = zoneDay(zone);
  return (day) => {
    if (dayOf === null) return null;
    const midnight = Date.parse(`${day}T00:00:00Z`) / 1000;
    if (!Number.isFinite(midnight)) return null;
    const hours: number[] = [];
    // Every zone's day lies within fifteen hours either side of the UTC one.
    for (let h = midnight - 15 * HOUR; h < midnight + 39 * HOUR; h += HOUR) {
      if (dayOf(h) === day) hours.push(h);
    }
    const from = hours[0];
    const last = hours.at(-1);
    if (from === undefined || last === undefined) return null;
    const to = last + HOUR;
    return dayOf(from - 1) !== day && dayOf(to) !== day && dayOf(to - 1) === day ? { from, to } : null;
  };
}

/** The report's harness names, as the store's slugs. Every `sdk-*` entrypoint was one name there; Claude Code's CLI's is the one kept. */
const HARNESS: Readonly<Record<string, string>> = {
  "Claude Code": "cli",
  "Claude Code (IDE)": "claude-vscode",
  "Claude Desktop": "claude-desktop",
  "Claude Agent SDK": "sdk-cli",
  Codex: "codex",
};
const OTHER_CLAUDE = /^Claude \((.+)\)$/u;

function harnessOf(name: string): string | null {
  const known = HARNESS[name];
  if (known !== undefined) return known;
  return usageLabel(OTHER_CLAUDE.exec(name)?.[1], USAGE_LIMITS.label);
}

/** The report's account names: a Claude config dir's id, or one of the two Codex homes, which the store keeps as one. */
function dirOf(account: string): { readonly ag: string; readonly x: string } | null {
  if (account === "codex (own)" || account === "codex (séance)") return { ag: "codex", x: "" };
  return account === DEFAULT_EXCLAVE || EXCLAVE_NAME.test(account) ? { ag: "claude", x: account } : null;
}

/** The report's fixed names for a cwd no repo claimed. */
const BUCKETS: Readonly<Record<string, string>> = {
  "~ (home)": USAGE_PROJECT_BUCKETS.home,
  "(tmp)": USAGE_PROJECT_BUCKETS.tmp,
  "(séance custodian)": USAGE_PROJECT_BUCKETS.seance,
  "(séance internals)": USAGE_PROJECT_BUCKETS.seance,
  "(unknown)": USAGE_PROJECT_BUCKETS.unknown,
};
const OWNER_REPO = /^[^~(/][^/]*\/[^/]+$/u;
const HOME_DIR = /^~\/[^/]+$/u;

/** A store project by the `owner/repo` the report names it: its origin's last two parts, Azure's `_git` dropped. */
function byOwnerRepo(known: Iterable<string>): ReadonlyMap<string, string | null> {
  const map = new Map<string, string | null>();
  for (const label of known) {
    if (!label.includes("/")) continue;
    const key = label.replace("/_git/", "/").split("/").slice(-2).join("/").toLowerCase();
    // Two origins that end alike (one repo on two hosts) name neither.
    map.set(key, map.has(key) && map.get(key) !== label ? null : label);
  }
  return map;
}

function projectNamer(known: ReadonlySet<string>, rules: readonly ProjectRule[]): (name: string) => string {
  const owners = byOwnerRepo(known);
  const resolve = (name: string): string => {
    const bucket = BUCKETS[name];
    if (bucket !== undefined) return bucket;
    if (OWNER_REPO.test(name)) return owners.get(name.toLowerCase()) ?? USAGE_PROJECT_BUCKETS.other;
    // A checkout with no origin: the store names it by its directory, as the report's path ends.
    const tail = name.startsWith("~/") ? name.slice(name.lastIndexOf("/") + 1) : name;
    return known.has(tail) && !tail.includes("/") ? tail : USAGE_PROJECT_BUCKETS.other;
  };
  return (name) => {
    // A directory straight in home is no checkout: the store's home bucket, whatever a rule calls it.
    if (HOME_DIR.test(name)) return USAGE_PROJECT_BUCKETS.home;
    for (const rule of rules) {
      const hit = rule.match.exec(name);
      if (hit !== null) return resolve(rule.name.replaceAll(/\$(\d)/gu, (_, i: string) => hit[Number(i)] ?? ""));
    }
    return resolve(name);
  };
}

/** The account a config dir filed rows under nearest the hour: the one it held then, else the closest in time. */
function accountAt(spans: readonly AccountSpan[], ag: string, x: string, h: number): string {
  let best: AccountSpan | null = null;
  let gap = Number.POSITIVE_INFINITY;
  for (const span of spans) {
    if (span.ag !== ag || span.x !== x) continue;
    const distance = h < span.from ? span.from - h : h > span.to ? h - span.to : 0;
    if (distance < gap) {
      best = span;
      gap = distance;
    }
  }
  return best?.ac ?? "";
}

export interface PlanInputs {
  /** Projects the store or the scan set knows: a snapshot's project becomes one of these or a bucket. */
  readonly known: ReadonlySet<string>;
  readonly spans: readonly AccountSpan[];
  readonly rules: readonly ProjectRule[];
}

/** Null when the snapshot's zone has a day that does not start on the hour. */
export function planImport(snapshot: Snapshot, inputs: PlanInputs): ImportPlan | null {
  const hoursOf = dayHours(snapshot.tz);
  const today = zoneDay(snapshot.tz)?.(snapshot.at);
  if (today === undefined) return null;
  const projectOf = projectNamer(inputs.known, inputs.rules);
  const days = new Map<
    string,
    { day: string; ag: string; x: string; from: number; to: number; rows: Map<string, ImportRow> }
  >();
  let skipped = 0;
  let other = 0;
  for (const row of snapshot.rows) {
    if (row.day >= today) continue;
    const dir = dirOf(row.account);
    const e = harnessOf(row.harness);
    if (dir === null || e === null) {
      skipped++;
      continue;
    }
    const hours = hoursOf(row.day);
    if (hours === null) return null;
    const id = `${dir.ag}\u001F${dir.x}\u001F${row.day}`;
    let held = days.get(id);
    if (held === undefined) {
      held = { day: row.day, ...dir, ...hours, rows: new Map() };
      days.set(id, held);
    }
    const h = hours.from + NOON;
    const p = projectOf(row.project);
    const tokens = row.in + row.out + row.cw5 + row.cw1 + row.cr;
    if (p === USAGE_PROJECT_BUCKETS.other) other += tokens;
    const key = {
      h,
      ac: accountAt(inputs.spans, dir.ag, dir.x, h),
      e,
      m: usageLabel(row.model, USAGE_LIMITS.model) ?? "(unknown)",
      p,
    };
    const rowId = JSON.stringify(key);
    const sum = held.rows.get(rowId);
    held.rows.set(rowId, {
      ...key,
      input: (sum?.input ?? 0) + row.in,
      output: (sum?.output ?? 0) + row.out,
      cw5: (sum?.cw5 ?? 0) + row.cw5,
      cw1: (sum?.cw1 ?? 0) + row.cw1,
      cr: (sum?.cr ?? 0) + row.cr,
      req: (sum?.req ?? 0) + row.msgs,
      ses: (sum?.ses ?? 0) + row.sess,
    });
  }
  const planned: (ImportDay & { readonly day: string })[] = [];
  for (const { day, ag, x, from, to, rows } of days.values())
    planned.push({ day, ag, x, from, to, rows: [...rows.values()] });
  planned.sort((a, b) => (a.day === b.day ? `${a.ag}:${a.x}`.localeCompare(`${b.ag}:${b.x}`) : a.day < b.day ? -1 : 1));
  return { days: planned, skipped, other };
}

/** The report's config.json `projects` rules; null when the file holds none it can read. */
export function parseProjectRules(value: unknown): ProjectRule[] | null {
  if (!isRecord(value) || !Array.isArray(value["projects"])) return null;
  const rules: ProjectRule[] = [];
  for (const rule of value["projects"]) {
    if (!isRecord(rule) || typeof rule["match"] !== "string" || typeof rule["name"] !== "string") return null;
    try {
      rules.push({ match: new RegExp(rule["match"], "u"), name: rule["name"] });
    } catch {
      return null;
    }
  }
  return rules;
}
