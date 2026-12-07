import {
  formatLocalDateTime,
  isTimeZone,
  localTime,
  nextSlot,
  parseRepeat,
  zonedInstant,
  type LocalTime,
} from "./repeat.ts";
import {
  REPEAT_LIMITS,
  REPEAT_WEEKDAYS,
  type Repeat,
  type RepeatDay,
  type RepeatFrequency,
  type RepeatRule,
  type RepeatWeekday,
} from "./types.ts";

/**
 * What a person types for a schedule, converted to the one stored form (docs/triggers.md, "What the clients
 * convert"): every N hours or days, daily or on some weekdays at a time, an RRULE string, a cron expression. Client
 * code, never the record's: every surface converts here, then holds the result to `parseRepeat` and to a slot within
 * the horizon (`checkedRepeat`), so a client never writes a rule the leader would refuse or never run.
 */

export type RepeatConversion =
  | { readonly ok: true; readonly repeat: Repeat }
  | { readonly ok: false; readonly error: string };

const MINUTE_MS = 60_000;

function refuse(error: string): RepeatConversion {
  return { ok: false, error };
}

/** `now`'s wall clock in `timeZone`, to the minute: the anchor a schedule that starts now counts from. */
function startNow(now: number, timeZone: string): LocalTime {
  return localTime(Math.floor(now / MINUTE_MS) * MINUTE_MS, timeZone);
}

/**
 * The rule held to the leader's parser and to a slot after `now` within the horizon: what every conversion ends in,
 * and what a client checks a rule it already holds with before it writes one.
 */
export function checkedRepeat(candidate: unknown, now: number): RepeatConversion {
  const repeat = parseRepeat(candidate);
  if (repeat === null) return refuse("the schedule is outside what Séance repeats on, or no date ever matches it");
  if (nextSlot(repeat, now) === null) {
    return refuse(`the schedule has no time in the next ${REPEAT_LIMITS.horizonYears} years`);
  }
  return { ok: true, repeat };
}

function build(start: LocalTime, timeZone: string, rules: readonly unknown[], now: number): RepeatConversion {
  if (!isTimeZone(timeZone)) return refuse(`unknown time zone: ${timeZone}`);
  return checkedRepeat({ start: formatLocalDateTime(start), timeZone, recurrenceRules: rules }, now);
}

const EVERY_PATTERN = /^([1-9]\d{0,2})([hd])$/u;

/**
 * `--every 5h` (hourly, `interval` 5) or `--every 3d` (daily, `interval` 3), anchored at `from` (the first run's
 * time: now, or `--at`), so every run keeps that minute and, for days, that clock time.
 */
export function everyRepeat(value: string, from: number, timeZone: string, now: number): RepeatConversion {
  const m = EVERY_PATTERN.exec(value.trim());
  const count = Number(m?.[1]);
  if (m === null || count > REPEAT_LIMITS.interval) return refuse("--every takes N h or N d, N from 1 to 999 (5h, 3d)");
  const frequency: RepeatFrequency = m[2] === "h" ? "hourly" : "daily";
  return build(startNow(from, timeZone), timeZone, [{ frequency, ...(count === 1 ? {} : { interval: count }) }], now);
}

const CLOCK_PATTERN = /^([01]?\d|2[0-3]):([0-5]\d)$/u;

const DAY_NAMES: ReadonlyMap<string, RepeatWeekday> = new Map(
  REPEAT_WEEKDAYS.flatMap((day, i) => {
    const long = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"][i] ?? day;
    return [
      [day, day],
      [long, day],
    ];
  }),
);

/** `mon-fri`, `mon,wed,fri`, `sat-sun`: weekdays in week order (Monday first), or null. */
export function parseDays(value: string): readonly RepeatWeekday[] | null {
  const picked = new Set<number>();
  for (const part of value.toLowerCase().split(",")) {
    const [a, b, extra] = part.trim().split("-");
    if (a === undefined || extra !== undefined) return null;
    const from = DAY_NAMES.get(a);
    const to = b === undefined ? from : DAY_NAMES.get(b);
    if (from === undefined || to === undefined) return null;
    const i = REPEAT_WEEKDAYS.indexOf(from);
    const j = REPEAT_WEEKDAYS.indexOf(to);
    if (j < i) return null;
    for (let k = i; k <= j; k += 1) picked.add(k);
  }
  return [...picked].toSorted((x, y) => x - y).flatMap((k) => REPEAT_WEEKDAYS[k] ?? []);
}

/** `--daily 09:00` (daily) or `--daily 09:00 --days mon-fri` (weekly on those days), at that local time. */
export function dailyRepeat(clock: string, days: string | undefined, timeZone: string, now: number): RepeatConversion {
  const m = CLOCK_PATTERN.exec(clock.trim());
  if (m === null) return refuse("--daily takes a time as HH:MM (09:00)");
  const today = startNow(now, timeZone);
  const start = { ...today, h: Number(m[1]), mi: Number(m[2]) };
  if (days === undefined) return build(start, timeZone, [{ frequency: "daily" }], now);
  const listed = parseDays(days);
  if (listed === null || listed.length === 0) return refuse("--days takes weekdays like mon-fri or mon,wed,fri");
  return build(start, timeZone, [{ frequency: "weekly", byDay: listed.map((day) => ({ day })) }], now);
}

const RRULE_KEYS: Readonly<Record<string, keyof RepeatRule | "freq">> = {
  FREQ: "freq",
  INTERVAL: "interval",
  BYHOUR: "byHour",
  BYDAY: "byDay",
  BYMONTHDAY: "byMonthDay",
  BYMONTH: "byMonth",
};

const RRULE_FREQUENCIES: Readonly<Record<string, RepeatFrequency>> = {
  HOURLY: "hourly",
  DAILY: "daily",
  WEEKLY: "weekly",
  MONTHLY: "monthly",
};

function intList(value: string, min: number, max: number): number[] | null {
  const out = value.split(",").map((v) => (/^[+-]?\d+$/u.test(v) ? Number(v) : Number.NaN));
  return out.every((n) => Number.isInteger(n) && n >= min && n <= max) ? out : null;
}

function rruleDay(value: string): RepeatDay | null {
  const m = /^([+-]?[1-5])?(MO|TU|WE|TH|FR|SA|SU)$/u.exec(value);
  if (m === null) return null;
  const day = REPEAT_WEEKDAYS.find((d) => d === m[2]?.toLowerCase());
  if (day === undefined) return null;
  return m[1] === undefined ? { day } : { day, nthOfPeriod: Number(m[1]) };
}

/**
 * One RRULE's keys as a candidate rule, or why not. Only the subset's keys: any other (COUNT, UNTIL, BYMINUTE …) is
 * refused by name. Unchecked past that: `parseRepeat` holds it (ranges, `nthOfPeriod` outside monthly, a rule no date
 * satisfies) in `build`.
 */
function rruleRule(text: string): Record<string, unknown> | string {
  const fields = new Map<string, string>();
  for (const part of text.split(";")) {
    if (part === "") continue;
    const [key, value, extra] = part.split("=");
    if (key === undefined || value === undefined || extra !== undefined || value === "")
      return `bad RRULE part: ${part}`;
    const upper = key.toUpperCase();
    if (RRULE_KEYS[upper] === undefined) return `${upper} is not supported in a repeat`;
    if (fields.has(upper)) return `${upper} is given twice`;
    fields.set(upper, value.toUpperCase());
  }
  const frequency = RRULE_FREQUENCIES[fields.get("FREQ") ?? ""];
  if (frequency === undefined) return "FREQ must be HOURLY, DAILY, WEEKLY or MONTHLY";
  const rule: Record<string, unknown> = { frequency };
  const interval = fields.get("INTERVAL");
  if (interval !== undefined) {
    const n = intList(interval, 1, REPEAT_LIMITS.interval);
    if (n?.length !== 1) return "INTERVAL must be one number from 1 to 999";
    if (n[0] !== 1) rule["interval"] = n[0];
  }
  const hours = fields.get("BYHOUR");
  if (hours !== undefined) rule["byHour"] = intList(hours, 0, 23) ?? "bad";
  const monthDays = fields.get("BYMONTHDAY");
  if (monthDays !== undefined) rule["byMonthDay"] = intList(monthDays, -31, 31) ?? "bad";
  const months = fields.get("BYMONTH");
  if (months !== undefined) rule["byMonth"] = intList(months, 1, 12)?.map(String) ?? "bad";
  const days = fields.get("BYDAY");
  if (days !== undefined) {
    const parsed = days.split(",").map(rruleDay);
    rule["byDay"] = parsed.every((d) => d !== null) ? parsed : "bad";
  }
  return rule;
}

/**
 * `--rrule 'FREQ=HOURLY;INTERVAL=5'`, or several joined by newlines or ` | `, an optional `RRULE:` before each,
 * anchored at `from` (now, or the first run's time).
 */
export function rruleRepeat(text: string, from: number, timeZone: string, now: number): RepeatConversion {
  const parts = text
    .split(/\n|\s\|\s/u)
    .map((p) => p.trim().replace(/^RRULE:/iu, ""))
    .filter((p) => p !== "");
  if (parts.length === 0 || parts.length > REPEAT_LIMITS.rules) {
    return refuse(`--rrule takes 1 to ${REPEAT_LIMITS.rules} rules`);
  }
  const rules: Record<string, unknown>[] = [];
  for (const part of parts) {
    const rule = rruleRule(part);
    if (typeof rule === "string") return refuse(rule);
    rules.push(rule);
  }
  return build(startNow(from, timeZone), timeZone, rules, now);
}

const MONTH_NAMES = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
const CRON_DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

/** A cron field's values: `*`, lists, ranges and steps (`*\/5`, `1-10/2`), names by `names` (index + `base`). */
function cronField(field: string, min: number, max: number, names?: readonly string[]): number[] | "all" | null {
  if (field === "*") return "all";
  const picked = new Set<number>();
  const value = (v: string): number => {
    const named = names?.indexOf(v.toLowerCase()) ?? -1;
    if (named >= 0) return named + min;
    return /^\d+$/u.test(v) ? Number(v) : Number.NaN;
  };
  for (const part of field.split(",")) {
    const [range, step, extra] = part.split("/");
    if (range === undefined || extra !== undefined) return null;
    const by = step === undefined ? 1 : Number(step);
    if (!Number.isInteger(by) || by < 1) return null;
    let lo: number;
    let hi: number;
    if (range === "*") {
      lo = min;
      hi = max;
    } else {
      const [a, b, more] = range.split("-");
      if (a === undefined || more !== undefined) return null;
      lo = value(a);
      hi = b === undefined ? (step === undefined ? lo : max) : value(b);
    }
    if (!Number.isInteger(lo) || !Number.isInteger(hi) || lo < min || hi > max || hi < lo) return null;
    for (let n = lo; n <= hi; n += by) picked.add(n);
  }
  return [...picked].toSorted((x, y) => x - y);
}

/**
 * A cron expression (`m h dom mon dow`) as rules (docs/triggers.md, "What the clients convert"): the minute field a
 * single number, `start`'s minute; hours `byHour` (`*` every hour, `*\/5` [0, 5, 10, 15, 20] as cron means it); months
 * `byMonth`; day of month alone a monthly `byMonthDay` rule, day of week alone a weekly `byDay` rule, neither a daily
 * rule, both (cron's "either") two rules.
 */
export function cronRepeat(expression: string, timeZone: string, now: number): RepeatConversion {
  const fields = expression.trim().split(/\s+/u);
  if (fields.length !== 5) return refuse("--cron takes five fields: minute hour day-of-month month day-of-week");
  const [minuteField, hourField, domField, monthField, dowField] = fields;
  if (minuteField === undefined || hourField === undefined || domField === undefined) return refuse("bad cron");
  if (monthField === undefined || dowField === undefined) return refuse("bad cron");
  if (!/^\d{1,2}$/u.test(minuteField) || Number(minuteField) > 59) {
    return refuse("the cron minute must be one number (0-59): repeats are an hour or more apart");
  }
  const hours = cronField(hourField, 0, 23);
  const dom = cronField(domField, 1, 31);
  const months = cronField(monthField, 1, 12, MONTH_NAMES);
  const dowRaw = cronField(dowField, 0, 7, CRON_DAY_NAMES);
  if (hours === null || dom === null || months === null || dowRaw === null)
    return refuse("a cron field could not be read");
  const byHour = hours === "all" ? Array.from({ length: 24 }, (_, h) => h) : hours;
  const byMonth = months === "all" ? undefined : months.map(String);
  const shared = { byHour, ...(byMonth === undefined ? {} : { byMonth }) };
  const rules: RepeatRule[] = [];
  if (dom !== "all") rules.push({ frequency: "monthly", byMonthDay: dom, ...shared });
  if (dowRaw !== "all") {
    // Cron's Sunday is 0 or 7; the rule's week starts on Monday.
    const days = [...new Set(dowRaw.map((d) => (d + 6) % 7))].toSorted((a, b) => a - b);
    rules.push({
      frequency: "weekly",
      byDay: days.flatMap((i) => (REPEAT_WEEKDAYS[i] ? [{ day: REPEAT_WEEKDAYS[i] }] : [])),
      ...shared,
    });
  }
  if (rules.length === 0) rules.push({ frequency: "daily", ...shared });
  const today = startNow(now, timeZone);
  return build({ ...today, h: byHour[0] ?? 0, mi: Number(minuteField) }, timeZone, rules, now);
}

function rruleOf(rule: RepeatRule): string {
  const parts = [`FREQ=${rule.frequency.toUpperCase()}`];
  if (rule.interval !== undefined) parts.push(`INTERVAL=${rule.interval}`);
  if (rule.byMonth !== undefined) parts.push(`BYMONTH=${rule.byMonth.join(",")}`);
  if (rule.byMonthDay !== undefined) parts.push(`BYMONTHDAY=${rule.byMonthDay.join(",")}`);
  if (rule.byDay !== undefined) {
    parts.push(`BYDAY=${rule.byDay.map((d) => `${d.nthOfPeriod ?? ""}${d.day.toUpperCase()}`).join(",")}`);
  }
  if (rule.byHour !== undefined) parts.push(`BYHOUR=${rule.byHour.join(",")}`);
  return parts.join(";");
}

/**
 * A stored rule as text a person reads back (and `--rrule` takes again): each rule's RRULE, joined by ` | `, then
 * where it counts from. `start`'s minute is every slot's.
 */
export function repeatText(repeat: Repeat): string {
  const rules = repeat.recurrenceRules.map(rruleOf).join(" | ");
  return `${rules} (from ${repeat.start.slice(0, 16).replace("T", " ")} ${repeat.timeZone})`;
}

/** The CLI's schedule flags, as typed: at most one of `every`, `daily`, `rrule` and `cron`; `days` only beside `daily`. */
export interface RepeatFlags {
  readonly every?: string;
  readonly daily?: string;
  readonly days?: string;
  readonly rrule?: string;
  readonly cron?: string;
}

/** The host's zone: a schedule typed on a device counts its days where that device is. */
export function localTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** Whether any schedule flag was given. */
export function hasRepeatFlags(flags: RepeatFlags): boolean {
  return [flags.every, flags.daily, flags.days, flags.rrule, flags.cron].some((v) => v !== undefined);
}

/**
 * The flags as one rule, null when none was given. `from` anchors `--every` and `--rrule` (the first run's time: now,
 * or `--at`); `--daily` and `--cron` name their own times.
 */
export function repeatFromFlags(
  flags: RepeatFlags,
  from: number,
  timeZone: string,
  now: number,
): RepeatConversion | null {
  const given = [flags.every, flags.daily, flags.rrule, flags.cron].filter((v) => v !== undefined).length;
  if (given > 1) return refuse("give one of --every, --daily, --rrule and --cron");
  if (flags.days !== undefined && flags.daily === undefined) return refuse("--days goes with --daily");
  if (flags.every !== undefined) return everyRepeat(flags.every, from, timeZone, now);
  if (flags.daily !== undefined) return dailyRepeat(flags.daily, flags.days, timeZone, now);
  if (flags.rrule !== undefined) return rruleRepeat(flags.rrule, from, timeZone, now);
  if (flags.cron !== undefined) return cronRepeat(flags.cron, timeZone, now);
  return null;
}

/**
 * The PWA's Repeat pickers (docs/triggers.md, "Clients"), one shape per row of "What the clients convert", and the two
 * text forms. `at` is `HH:MM` local; `every` 1–999; a month's `day` 1–31 or −1 (the last); `nth` 1–5 or −1 (the last).
 */
export type RepeatPick =
  | { readonly kind: "hours"; readonly every: number }
  | { readonly kind: "days"; readonly every: number; readonly at: string }
  | { readonly kind: "daily"; readonly at: string }
  | { readonly kind: "weekdays"; readonly at: string }
  | {
      readonly kind: "weekly";
      readonly every: number;
      readonly days: readonly RepeatWeekday[];
      readonly at: string;
    }
  | { readonly kind: "monthly-day"; readonly day: number; readonly at: string }
  | { readonly kind: "monthly-nth"; readonly nth: number; readonly day: RepeatWeekday; readonly at: string }
  | { readonly kind: "cron"; readonly text: string }
  | { readonly kind: "rrule"; readonly text: string };

export type RepeatPickKind = RepeatPick["kind"];

const WORK_WEEK: readonly RepeatWeekday[] = ["mo", "tu", "we", "th", "fr"];

/** `today` moved by `days` calendar days, its clock kept. */
function addDays(today: LocalTime, days: number): LocalTime {
  const date = new Date(Date.UTC(today.y, today.mo - 1, today.d + days));
  return { ...today, y: date.getUTCFullYear(), mo: date.getUTCMonth() + 1, d: date.getUTCDate() };
}

function intervalOf(every: number): { readonly interval?: number } | null {
  if (!Number.isInteger(every) || every < 1 || every > REPEAT_LIMITS.interval) return null;
  return every === 1 ? {} : { interval: every };
}

/**
 * Whether a pick's first run is at once (or at Not before) rather than at its first slot: every N hours counts from
 * when it is queued, as `--every` does; every other schedule names its own times.
 */
export function pickRunsAtOnce(pick: RepeatPick): boolean {
  return pick.kind === "hours";
}

/**
 * A picker's choice as the one stored form, anchored at `from` (when the first run may start: now, or Not before).
 * Every N days starts on the first day from `from` whose time is still ahead, so "every 3 days at 09:00" picked at
 * 10:00 runs first tomorrow, not in three days; the calendar picks count weeks from `from`'s date.
 */
export function pickedRepeat(pick: RepeatPick, from: number, timeZone: string, now: number): RepeatConversion {
  if (pick.kind === "cron") return cronRepeat(pick.text, timeZone, now);
  if (pick.kind === "rrule") return rruleRepeat(pick.text, from, timeZone, now);
  if (!isTimeZone(timeZone)) return refuse(`unknown time zone: ${timeZone}`);
  if (pick.kind === "hours") {
    const interval = intervalOf(pick.every);
    if (interval === null) return refuse(`every takes a number of hours from 1 to ${REPEAT_LIMITS.interval}`);
    return build(startNow(from, timeZone), timeZone, [{ frequency: "hourly", ...interval }], now);
  }
  const m = CLOCK_PATTERN.exec(pick.at.trim());
  if (m === null) return refuse("the time must be HH:MM (09:00)");
  const today = { ...startNow(from, timeZone), h: Number(m[1]), mi: Number(m[2]) };
  switch (pick.kind) {
    case "days": {
      const interval = intervalOf(pick.every);
      if (interval === null) return refuse(`every takes a number of days from 1 to ${REPEAT_LIMITS.interval}`);
      const start = zonedInstant(today, timeZone) > from ? today : addDays(today, 1);
      return build(start, timeZone, [{ frequency: "daily", ...interval }], now);
    }
    case "daily":
      return build(today, timeZone, [{ frequency: "daily" }], now);
    case "weekdays":
      return build(today, timeZone, [{ frequency: "weekly", byDay: WORK_WEEK.map((day) => ({ day })) }], now);
    case "weekly": {
      const interval = intervalOf(pick.every);
      if (interval === null) return refuse(`every takes a number of weeks from 1 to ${REPEAT_LIMITS.interval}`);
      const days = REPEAT_WEEKDAYS.filter((day) => pick.days.includes(day));
      if (days.length === 0) return refuse("pick at least one day of the week");
      return build(today, timeZone, [{ frequency: "weekly", ...interval, byDay: days.map((day) => ({ day })) }], now);
    }
    case "monthly-day":
      return build(today, timeZone, [{ frequency: "monthly", byMonthDay: [pick.day] }], now);
    case "monthly-nth":
      return build(today, timeZone, [{ frequency: "monthly", byDay: [{ day: pick.day, nthOfPeriod: pick.nth }] }], now);
  }
}

/**
 * A stored rule as the picker that makes it, or null when none does (several rules, a limit, a monthly interval): the
 * PWA then shows its RRULE text (`repeatText`). The inverse of `pickedRepeat`, up to `start`'s date.
 */
export function pickOfRepeat(repeat: Repeat): RepeatPick | null {
  const [rule, ...more] = repeat.recurrenceRules;
  if (rule === undefined || more.length > 0) return null;
  if (rule.byHour !== undefined || rule.byMonth !== undefined) return null;
  const every = rule.interval ?? 1;
  const at = repeat.start.slice(11, 16);
  const byDay = rule.byDay ?? [];
  const byMonthDay = rule.byMonthDay ?? [];
  switch (rule.frequency) {
    case "hourly":
      return byDay.length === 0 ? { kind: "hours", every } : null;
    case "daily":
      if (byDay.length > 0) return null;
      return every === 1 ? { kind: "daily", at } : { kind: "days", every, at };
    case "weekly": {
      if (byDay.length === 0 || byDay.some((d) => d.nthOfPeriod !== undefined)) return null;
      const days = REPEAT_WEEKDAYS.filter((day) => byDay.some((d) => d.day === day));
      if (days.length !== byDay.length) return null;
      if (every === 1 && days.join() === WORK_WEEK.join()) return { kind: "weekdays", at };
      return { kind: "weekly", every, days, at };
    }
    case "monthly": {
      if (every !== 1) return null;
      const [monthDay, ...moreDays] = byMonthDay;
      if (monthDay !== undefined && moreDays.length === 0 && byDay.length === 0) {
        return { kind: "monthly-day", day: monthDay, at };
      }
      const [nth, ...moreNth] = byDay;
      if (nth?.nthOfPeriod !== undefined && moreNth.length === 0 && byMonthDay.length === 0) {
        return { kind: "monthly-nth", nth: nth.nthOfPeriod, day: nth.day, at };
      }
      return null;
    }
  }
}
