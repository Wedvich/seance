import {
  REPEAT_FREQUENCIES,
  REPEAT_LIMITS,
  REPEAT_WEEKDAYS,
  type Repeat,
  type RepeatDay,
  type RepeatRule,
  type RepeatWeekday,
  type SpawnClient,
} from "./types.ts";

/**
 * Repeating tasks (docs/triggers.md, Part 1; DESIGN.md, Scheduler, "Repeating tasks"): the rule's parser and
 * `nextSlot`, pure and clock-free (every caller passes its own `after`). Here, not in the scheduler library, because
 * clients need the same answer: the CLI names the first slot, the PWA shows the next three, and a client refuses a rule
 * with no slot in the horizon before it writes one. Our own code, no RRULE library: most of that grammar is refused.
 */

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;
/** Leap days included, so the horizon never falls short of eight calendar years. */
const HORIZON_MS = REPEAT_LIMITS.horizonYears * 366 * DAY_MS;

/**
 * The surfaces that may carry `repeat` at create or by amend (B4: the owner's own, PWA and `seance spawn`/`amend`).
 * The one allowlist every entry checks (`repeatSurfaceAllowed`): adding MCP later is its entry here, its tool schema's
 * field and its threat-model line. The broker is no surface of this list: its peer's claimed client is unverifiable.
 */
export const REPEAT_SURFACES: readonly SpawnClient[] = ["pwa", "cli"];

/** Whether `surface` may carry `repeat`; `broker` (the fleet broker, for any keyless peer) never may. */
export function repeatSurfaceAllowed(surface: SpawnClient | "broker"): boolean {
  return REPEAT_SURFACES.some((allowed) => allowed === surface);
}

/** A local date-time's fields; `mo` 1–12. */
export interface LocalTime {
  readonly y: number;
  readonly mo: number;
  readonly d: number;
  readonly h: number;
  readonly mi: number;
}

const LOCAL_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):00$/u;

/** `YYYY-MM-DDTHH:MM:00`, a real calendar date from 1970 on, or null. */
export function parseLocalDateTime(value: unknown): LocalTime | null {
  if (typeof value !== "string") return null;
  const m = LOCAL_PATTERN.exec(value);
  if (m === null) return null;
  const [y, mo, d, h, mi] = [m[1], m[2], m[3], m[4], m[5]].map(Number);
  if (y === undefined || mo === undefined || d === undefined || h === undefined || mi === undefined) return null;
  if (y < 1970 || mo < 1 || mo > 12 || d < 1 || d > daysInMonth(y, mo) || h > 23 || mi > 59) return null;
  return { y, mo, d, h, mi };
}

export function formatLocalDateTime(t: LocalTime): string {
  const p = (n: number, w = 2): string => String(n).padStart(w, "0");
  return `${p(t.y, 4)}-${p(t.mo)}-${p(t.d)}T${p(t.h)}:${p(t.mi)}:00`;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** A cached formatter for `timeZone`, or null for a name `Intl` does not know. */
function formatter(timeZone: string): Intl.DateTimeFormat | null {
  const cached = formatters.get(timeZone);
  if (cached !== undefined) return cached;
  let made: Intl.DateTimeFormat;
  try {
    made = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
    });
  } catch {
    return null;
  }
  formatters.set(timeZone, made);
  return made;
}

/** Whether `Intl` knows `timeZone`: constructing a formatter with it is the check (docs/triggers.md, "The field"). */
export function isTimeZone(value: unknown): value is string {
  return (
    typeof value === "string" && value !== "" && value.length <= REPEAT_LIMITS.timeZone && formatter(value) !== null
  );
}

/** `t`'s wall clock in `timeZone`. The zone must be one `isTimeZone` passed. */
export function localTime(t: number, timeZone: string): LocalTime {
  const parts = formatter(timeZone)?.formatToParts(new Date(t)) ?? [];
  const get = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((p) => p.type === type)?.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute") };
}

function wallMs(t: LocalTime): number {
  return Date.UTC(t.y, t.mo - 1, t.d, t.h, t.mi);
}

/** The zone's offset at `t`, ms, to the minute (slots are on whole minutes). */
function offsetAt(t: number, timeZone: string): number {
  const floored = Math.floor(t / MINUTE_MS) * MINUTE_MS;
  return wallMs(localTime(floored, timeZone)) - floored;
}

/**
 * The instant `local` names in `timeZone`. A wall time a change repeats is its first occurrence; one a change skips is
 * the first instant after the gap (02:30 on a spring-forward night is 03:00), as docs/triggers.md says.
 */
export function zonedInstant(local: LocalTime, timeZone: string): number {
  const wall = wallMs(local);
  const before = offsetAt(wall - DAY_MS, timeZone);
  const after = offsetAt(wall + DAY_MS, timeZone);
  const hits = [wall - before, wall - after]
    .filter((t) => wallMs(localTime(t, timeZone)) === wall)
    .toSorted((a, b) => a - b);
  const first = hits[0];
  if (first !== undefined) return first;
  // A gap: the offset grows from `before` to `after` somewhere in (wall - after, wall - before]; find the minute.
  let lo = wall - after;
  let hi = wall - before;
  while (hi - lo > MINUTE_MS) {
    const mid = lo + Math.floor((hi - lo) / 2 / MINUTE_MS) * MINUTE_MS;
    if (offsetAt(mid, timeZone) === after) hi = mid;
    else lo = mid;
  }
  return hi;
}

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y: number, mo: number): number {
  return [31, isLeap(y) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][mo - 1] ?? 0;
}

/** Days since the epoch of a calendar date (no zone: wall dates). */
function dayNumber(y: number, mo: number, d: number): number {
  return Math.floor(Date.UTC(y, mo - 1, d) / DAY_MS);
}

function dateOf(day: number): { readonly y: number; readonly mo: number; readonly d: number } {
  const date = new Date(day * DAY_MS);
  return { y: date.getUTCFullYear(), mo: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

/** 0 for Monday … 6 for Sunday. */
function weekdayIndex(day: number): number {
  return (new Date(day * DAY_MS).getUTCDay() + 6) % 7;
}

function weekdayOf(day: number): RepeatWeekday {
  return REPEAT_WEEKDAYS[weekdayIndex(day)] ?? "mo";
}

/**
 * The first slot of `repeat` strictly after `after` and not before `start`, the earliest across its rules, or null
 * when none falls within `REPEAT_LIMITS.horizonYears` of the later of the two. Hourly rules count elapsed time (every
 * 5 h stays 5 h apart across a DST change); daily and longer ones count the calendar in `timeZone` (09:00 stays 09:00).
 * `repeat` must be one `parseRepeat` kept.
 */
export function nextSlot(repeat: Repeat, after: number): number | null {
  const start = parseLocalDateTime(repeat.start);
  if (start === null || !isTimeZone(repeat.timeZone)) return null;
  const startAt = zonedInstant(start, repeat.timeZone);
  const from = Math.max(after + 1, startAt);
  const horizon = Math.max(after, startAt) + HORIZON_MS;
  let best: number | null = null;
  for (const rule of repeat.recurrenceRules) {
    const slot = ruleNext(rule, { start, startAt, from, horizon, timeZone: repeat.timeZone });
    if (slot !== null && (best === null || slot < best)) best = slot;
  }
  return best;
}

/** The next `count` slots after `after`, in order: what a client shows beside a schedule. */
export function nextSlots(repeat: Repeat, after: number, count: number): readonly number[] {
  const slots: number[] = [];
  let at = after;
  while (slots.length < count) {
    const slot = nextSlot(repeat, at);
    if (slot === null) break;
    slots.push(slot);
    at = slot;
  }
  return slots;
}

interface Search {
  readonly start: LocalTime;
  readonly startAt: number;
  /** The earliest instant a slot may be. */
  readonly from: number;
  /** The latest. */
  readonly horizon: number;
  readonly timeZone: string;
}

function ruleNext(rule: RepeatRule, search: Search): number | null {
  switch (rule.frequency) {
    case "hourly":
      return hourlyNext(rule, search);
    case "daily":
      return calendarNext(rule, search, 1, (day) => [day]);
    case "weekly":
      return calendarNext(rule, search, 7, (weekStart) => weekDays(rule, search.start, weekStart));
    case "monthly":
      return monthlyNext(rule, search);
  }
}

/** Whether a local date passes the rule's limiting keys for its frequency (`byMonth` always; `byDay` hourly and daily). */
function passesDayLimits(rule: RepeatRule, day: number): boolean {
  const { mo } = dateOf(day);
  if (rule.byMonth !== undefined && !rule.byMonth.includes(String(mo))) return false;
  const limitsDay = rule.frequency === "hourly" || rule.frequency === "daily";
  if (limitsDay && rule.byDay !== undefined && !rule.byDay.some((d) => d.day === weekdayOf(day))) return false;
  return true;
}

function hourlyNext(rule: RepeatRule, search: Search): number | null {
  const step = (rule.interval ?? 1) * HOUR_MS;
  const k = Math.max(0, Math.ceil((search.from - search.startAt) / step));
  for (let t = search.startAt + k * step; t <= search.horizon; t += step) {
    const local = localTime(t, search.timeZone);
    if (rule.byHour !== undefined && !rule.byHour.includes(local.h)) continue;
    if (passesDayLimits(rule, dayNumber(local.y, local.mo, local.d))) return t;
  }
  return null;
}

/** The slots of one local day, in order: each hour `byHour` lists (else `start`'s), at `start`'s minute. */
function daySlots(rule: RepeatRule, search: Search, day: number): readonly number[] {
  const { y, mo, d } = dateOf(day);
  const hours = rule.byHour === undefined ? [search.start.h] : rule.byHour.toSorted((a, b) => a - b);
  return hours.map((h) => zonedInstant({ y, mo, d, h, mi: search.start.mi }, search.timeZone));
}

function firstInDays(rule: RepeatRule, search: Search, days: readonly number[]): number | null | "past" {
  for (const day of days) {
    if (!passesDayLimits(rule, day)) continue;
    for (const slot of daySlots(rule, search, day)) {
      if (slot > search.horizon) return "past";
      if (slot >= search.from) return slot;
    }
  }
  return null;
}

/**
 * Daily and weekly rules: periods of `length` days, every `interval`th from `start`'s (a week starts on Monday), each
 * expanded to its days by `days`. Begins a period before the one `from` falls in, so no slot near it is skipped.
 */
function calendarNext(
  rule: RepeatRule,
  search: Search,
  length: number,
  days: (periodStart: number) => readonly number[],
): number | null {
  const startDay = dayNumber(search.start.y, search.start.mo, search.start.d);
  const anchor = length === 7 ? startDay - weekdayIndex(startDay) : startDay;
  const span = length * (rule.interval ?? 1);
  const local = localTime(search.from, search.timeZone);
  const fromDay = dayNumber(local.y, local.mo, local.d);
  const lastDay = Math.ceil(search.horizon / DAY_MS) + 1;
  for (let k = Math.max(0, Math.floor((fromDay - 1 - anchor) / span)); anchor + k * span <= lastDay; k += 1) {
    const found = firstInDays(rule, search, days(anchor + k * span));
    if (found === "past") return null;
    if (found !== null) return found;
  }
  return null;
}

function weekDays(rule: RepeatRule, start: LocalTime, weekStart: number): readonly number[] {
  const startDay = dayNumber(start.y, start.mo, start.d);
  const listed = rule.byDay === undefined ? [weekdayIndex(startDay)] : rule.byDay.map((d) => dayIndex(d.day));
  return [...new Set(listed)].toSorted((a, b) => a - b).map((i) => weekStart + i);
}

function dayIndex(day: RepeatWeekday): number {
  return REPEAT_WEEKDAYS.indexOf(day);
}

/** A month's days a monthly rule expands to, in order: `byMonthDay`, else `byDay` (an nth or every one), else `start`'s. */
function monthDays(rule: RepeatRule, start: LocalTime, y: number, mo: number): readonly number[] {
  const dim = daysInMonth(y, mo);
  const first = dayNumber(y, mo, 1);
  const picked = new Set<number>();
  if (rule.byMonthDay !== undefined) {
    for (const md of rule.byMonthDay) {
      const d = md > 0 ? md : dim + 1 + md;
      if (d >= 1 && d <= dim) picked.add(first + d - 1);
    }
  } else if (rule.byDay !== undefined) {
    for (const entry of rule.byDay) {
      const matching: number[] = [];
      for (let d = 0; d < dim; d += 1) if (weekdayOf(first + d) === entry.day) matching.push(first + d);
      const nth = entry.nthOfPeriod;
      if (nth === undefined) for (const day of matching) picked.add(day);
      else {
        const day = nth > 0 ? matching[nth - 1] : matching[matching.length + nth];
        if (day !== undefined) picked.add(day);
      }
    }
  } else if (start.d <= dim) picked.add(first + start.d - 1);
  return [...picked].toSorted((a, b) => a - b);
}

function monthlyNext(rule: RepeatRule, search: Search): number | null {
  const interval = rule.interval ?? 1;
  const anchor = search.start.y * 12 + (search.start.mo - 1);
  const local = localTime(search.from, search.timeZone);
  const fromMonth = local.y * 12 + (local.mo - 1);
  const last = localTime(search.horizon, search.timeZone);
  const lastMonth = last.y * 12 + (last.mo - 1);
  for (let k = Math.max(0, Math.floor((fromMonth - 1 - anchor) / interval)); anchor + k * interval <= lastMonth; k++) {
    const index = anchor + k * interval;
    const y = Math.floor(index / 12);
    const mo = (index % 12) + 1;
    if (rule.byMonth !== undefined && !rule.byMonth.includes(String(mo))) continue;
    const found = firstInDays(rule, search, monthDays(rule, search.start, y, mo));
    if (found === "past") return null;
    if (found !== null) return found;
  }
  return null;
}

/** A run's id: the series id, a dot, and the slot's epoch minutes in base 36 (8 characters until the year 5000). */
export function repeatRunId(series: string, slot: number): string {
  return `${series}.${Math.floor(slot / MINUTE_MS).toString(36)}`;
}

function isRecordValue(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function onlyKeys(value: Record<string, unknown>, keys: readonly string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

function isInt(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

/** A non-empty list of unique values `parse` keeps, at most `max`, or null. */
function uniqueList<T>(value: unknown, max: number, parse: (item: unknown) => T | null, key: (t: T) => string) {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) return null;
  const out: T[] = [];
  for (const item of value) {
    const parsed = parse(item);
    if (parsed === null) return null;
    out.push(parsed);
  }
  return new Set(out.map(key)).size === out.length ? out : null;
}

const RULE_KEYS = ["frequency", "interval", "byHour", "byDay", "byMonthDay", "byMonth"] as const;
const DAY_KEYS = ["day", "nthOfPeriod"] as const;
const REPEAT_KEYS = ["start", "timeZone", "recurrenceRules"] as const;

function parseDay(value: unknown, monthly: boolean): RepeatDay | null {
  if (!isRecordValue(value) || !onlyKeys(value, DAY_KEYS)) return null;
  const day = REPEAT_WEEKDAYS.find((d) => d === value["day"]);
  if (day === undefined) return null;
  const nth = value["nthOfPeriod"];
  if (nth === undefined) return { day };
  if (!monthly || !isInt(nth, -5, 5) || nth === 0) return null;
  return { day, nthOfPeriod: nth };
}

function parseRule(value: unknown): RepeatRule | null {
  if (!isRecordValue(value) || !onlyKeys(value, RULE_KEYS)) return null;
  const frequency = REPEAT_FREQUENCIES.find((f) => f === value["frequency"]);
  if (frequency === undefined) return null;
  const monthly = frequency === "monthly";
  const { interval, byHour, byDay, byMonthDay, byMonth } = value;
  if (interval !== undefined && !isInt(interval, 1, REPEAT_LIMITS.interval)) return null;
  const hours =
    byHour === undefined
      ? undefined
      : uniqueList(byHour, REPEAT_LIMITS.byHour, (h) => (isInt(h, 0, 23) ? h : null), String);
  const days =
    byDay === undefined
      ? undefined
      : uniqueList(
          byDay,
          REPEAT_LIMITS.byDay,
          (d) => parseDay(d, monthly),
          (d) => `${d.nthOfPeriod ?? 0}${d.day}`,
        );
  const monthDaysListed =
    byMonthDay === undefined
      ? undefined
      : uniqueList(byMonthDay, REPEAT_LIMITS.byMonthDay, (d) => (isInt(d, -31, 31) && d !== 0 ? d : null), String);
  const months =
    byMonth === undefined
      ? undefined
      : uniqueList(
          byMonth,
          REPEAT_LIMITS.byMonth,
          (m) => (typeof m === "string" && /^(?:[1-9]|1[0-2])$/u.test(m) ? m : null),
          String,
        );
  if (hours === null || days === null || monthDaysListed === null || months === null) return null;
  // `byMonthDay` only monthly, and never beside `byDay`: their union is two rules.
  if (monthDaysListed !== undefined && (!monthly || days !== undefined)) return null;
  return {
    frequency,
    ...(interval === undefined ? {} : { interval }),
    ...(hours === undefined ? {} : { byHour: hours }),
    ...(days === undefined ? {} : { byDay: days }),
    ...(monthDaysListed === undefined ? {} : { byMonthDay: monthDaysListed }),
    ...(months === undefined ? {} : { byMonth: months }),
  };
}

function gcd(a: number, b: number): number {
  return b === 0 ? a : gcd(b, a % b);
}

/** The most days month `mo` ever has. */
function maxDays(mo: number): number {
  return mo === 2 ? 29 : daysInMonth(2001, mo);
}

/**
 * Whether some date satisfies `rule` from `start`, judged without a clock or a zone (so a record never reads
 * differently a year later): a monthly rule needs a reachable month (`interval` steps from `start`'s, within
 * `byMonth`) holding one of its days; an hourly rule's `byHour` needs an hour its steps reach, DST aside.
 */
function satisfiable(rule: RepeatRule, start: LocalTime): boolean {
  if (rule.frequency === "hourly" && rule.byHour !== undefined) {
    const step = gcd((rule.interval ?? 1) % 24, 24) || 24;
    if (!rule.byHour.some((h) => (((h - start.h) % step) + step) % step === 0)) return false;
  }
  if (rule.frequency !== "monthly") return true;
  const step = gcd((rule.interval ?? 1) % 12, 12) || 12;
  const months = Array.from({ length: 12 }, (_, i) => i + 1).filter(
    (mo) => (((mo - start.mo) % step) + step) % step === 0 && (rule.byMonth?.includes(String(mo)) ?? true),
  );
  const fits = (mo: number): boolean => {
    if (rule.byMonthDay !== undefined) return rule.byMonthDay.some((d) => Math.abs(d) <= maxDays(mo));
    if (rule.byDay !== undefined) return true;
    return start.d <= maxDays(mo);
  };
  return months.some(fits);
}

/**
 * `TaskSpec.repeat` built field by field, or null for anything outside the subset (docs/triggers.md, "The field"):
 * an unknown key anywhere (`count`, `until`, `byMinute`, `@type` and the rest included), a frequency past the four, a
 * value out of range, a list empty, too long or repeating a value, `nthOfPeriod` outside a monthly rule, `byMonthDay`
 * outside one or beside `byDay`, a rule no date satisfies, an unknown zone, or a `start` that is no local date-time.
 * Clock-free, so a record reads the same any day.
 */
export function parseRepeat(value: unknown): Repeat | null {
  if (!isRecordValue(value) || !onlyKeys(value, REPEAT_KEYS)) return null;
  const start = parseLocalDateTime(value["start"]);
  const timeZone = value["timeZone"];
  if (start === null || !isTimeZone(timeZone)) return null;
  const listed = value["recurrenceRules"];
  if (!Array.isArray(listed) || listed.length === 0 || listed.length > REPEAT_LIMITS.rules) return null;
  const rules: RepeatRule[] = [];
  for (const raw of listed) {
    const rule = parseRule(raw);
    if (rule === null || !satisfiable(rule, start)) return null;
    rules.push(rule);
  }
  return { start: formatLocalDateTime(start), timeZone, recurrenceRules: rules };
}

/** Whether two parsed rules are the same schedule: what the mint compares a record it finds at a run's id against. */
export function sameRepeat(a: Repeat | undefined, b: Repeat | undefined): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
