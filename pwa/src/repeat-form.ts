import {
  localTimeZone,
  nextSlot,
  nextSlots,
  pickedRepeat,
  pickOfRepeat,
  pickRunsAtOnce,
  repeatText,
  REPEAT_LIMITS,
  type Repeat,
  type RepeatPick,
  type RepeatPickKind,
  type RepeatWeekday,
} from "@seance/shared";

/**
 * The Prompt screen's Repeat control (docs/triggers.md, "Clients"; DESIGN.md, Scheduler, "Repeating tasks"): the
 * draft as typed, converted by `shared/`'s `pickedRepeat` to the one stored form in the device's zone, with the runs
 * it names. Every field is kept across a change of kind, so switching back finds what was typed.
 */
export interface RepeatDraft {
  readonly kind: RepeatPickKind;
  /** N hours, days or weeks, as typed. */
  readonly every: string;
  /** `HH:MM`, the `time` input's value. */
  readonly at: string;
  readonly days: readonly RepeatWeekday[];
  /** A day of the month, `"1"`…`"31"`, or `"-1"` for the last. */
  readonly monthDay: string;
  /** Which weekday of the month: 1–5, or −1 for the last. */
  readonly nth: number;
  readonly nthDay: RepeatWeekday;
  readonly cron: string;
  readonly rrule: string;
}

/** What turning Repeat on starts from: daily at 09:00. */
export const REPEAT_DRAFT: RepeatDraft = {
  kind: "daily",
  every: "1",
  at: "09:00",
  days: ["mo"],
  monthDay: "1",
  nth: 1,
  nthDay: "mo",
  cron: "",
  rrule: "",
};

/** The kinds in the sheet's order, with the words the sheet offers each by. */
export const REPEAT_KIND_LABELS: Readonly<Record<RepeatPickKind, string>> = {
  hours: "Every N hours",
  days: "Every N days",
  daily: "Daily",
  weekdays: "Weekdays",
  weekly: "Weekly",
  "monthly-day": "Monthly on a day",
  "monthly-nth": "Monthly on a weekday",
  cron: "Cron",
  rrule: "RRULE",
};

export const WEEKDAY_LABELS: Readonly<Record<RepeatWeekday, string>> = {
  mo: "Mon",
  tu: "Tue",
  we: "Wed",
  th: "Thu",
  fr: "Fri",
  sa: "Sat",
  su: "Sun",
};

const WHOLE = /^\d{1,3}$/u;

/** The draft as a pick `pickedRepeat` takes, or why it can't be one yet. */
export function pickOfDraft(draft: RepeatDraft): RepeatPick | string {
  const every = WHOLE.test(draft.every.trim()) ? Number(draft.every.trim()) : Number.NaN;
  const everyOk = every >= 1 && every <= REPEAT_LIMITS.interval;
  const unit = { hours: "hours", days: "days", weekly: "weeks" } as const;
  switch (draft.kind) {
    case "hours":
    case "days":
    case "weekly":
      if (!everyOk) return `Every takes a whole number of ${unit[draft.kind]}, 1 to ${REPEAT_LIMITS.interval}`;
      return draft.kind === "weekly"
        ? { kind: "weekly", every, days: draft.days, at: draft.at }
        : draft.kind === "days"
          ? { kind: "days", every, at: draft.at }
          : { kind: "hours", every };
    case "daily":
    case "weekdays":
      return { kind: draft.kind, at: draft.at };
    case "monthly-day":
      return { kind: "monthly-day", day: Number(draft.monthDay), at: draft.at };
    case "monthly-nth":
      return { kind: "monthly-nth", nth: draft.nth, day: draft.nthDay, at: draft.at };
    case "cron":
      return draft.cron.trim() === "" ? "Type a cron expression" : { kind: "cron", text: draft.cron };
    case "rrule":
      return draft.rrule.trim() === "" ? "Type an RRULE" : { kind: "rrule", text: draft.rrule };
  }
}

export type FormRepeat =
  | {
      readonly ok: true;
      readonly repeat: Repeat;
      /** When the first run may start: null is at once (every N hours with no Not before), else its first slot. */
      readonly firstRun: number | null;
      /** The first three runs; null is "now". */
      readonly runs: readonly (number | null)[];
    }
  | { readonly ok: false; readonly error: string };

/**
 * The draft converted at `now`, anchored at Not before (`notBefore`) when one is set: every N hours runs first then
 * (or at once), as `seance spawn --every` does; every other schedule runs first at its first slot from then on.
 */
export function formRepeat(
  draft: RepeatDraft,
  notBefore: number | null,
  now: number,
  timeZone: string = localTimeZone(),
): FormRepeat {
  const pick = pickOfDraft(draft);
  if (typeof pick === "string") return { ok: false, error: pick };
  const from = notBefore ?? now;
  const converted = pickedRepeat(pick, from, timeZone, now);
  if (!converted.ok) return { ok: false, error: sentenceCase(converted.error) };
  const { repeat } = converted;
  if (pickRunsAtOnce(pick)) {
    return { ok: true, repeat, firstRun: notBefore, runs: [notBefore, ...nextSlots(repeat, from, 2)] };
  }
  const firstRun = nextSlot(repeat, from - 1);
  if (firstRun === null) return { ok: false, error: "The schedule has no time after Not before" };
  return { ok: true, repeat, firstRun, runs: nextSlots(repeat, from - 1, 3) };
}

function sentenceCase(text: string): string {
  return `${text.slice(0, 1).toUpperCase()}${text.slice(1)}`;
}

function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${{ 1: "st", 2: "nd", 3: "rd" }[n % 10] ?? "th"}`;
}

function pickLabel(pick: RepeatPick): string {
  switch (pick.kind) {
    case "hours":
      return pick.every === 1 ? "Every hour" : `Every ${pick.every} h`;
    case "days":
      return `Every ${pick.every} days at ${pick.at}`;
    case "daily":
      return `Daily at ${pick.at}`;
    case "weekdays":
      return `Weekdays at ${pick.at}`;
    case "weekly": {
      const days = pick.days.map((day) => WEEKDAY_LABELS[day]).join(", ");
      return `${pick.every === 1 ? "Weekly" : `Every ${pick.every} weeks`} on ${days} at ${pick.at}`;
    }
    case "monthly-day":
      return `Monthly on the ${pick.day === -1 ? "last day" : ordinal(pick.day)} at ${pick.at}`;
    case "monthly-nth":
      return `Monthly on the ${pick.nth === -1 ? "last" : ordinal(pick.nth)} ${WEEKDAY_LABELS[pick.day]} at ${pick.at}`;
    case "cron":
    case "rrule":
      return pick.text;
  }
}

/**
 * A stored rule in words: as the picker that makes it, its zone named when it is not this device's, else its RRULE text
 * (docs/triggers.md, "Clients": a rule no picker matches is shown as its RRULE).
 */
export function repeatLabel(repeat: Repeat, timeZone: string = localTimeZone()): string {
  const pick = pickOfRepeat(repeat);
  if (pick === null) return repeatText(repeat);
  const label = pickLabel(pick);
  // Every N hours counts elapsed time: no clock time in it to read in a zone.
  return pick.kind === "hours" || repeat.timeZone === timeZone ? label : `${label} (${repeat.timeZone})`;
}
