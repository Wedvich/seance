import { describe, expect, test } from "bun:test";
import { nextSlot, nextSlots, parseRepeat, repeatRunId, repeatSurfaceAllowed, zonedInstant } from "./repeat.ts";
import { REPEAT_LIMITS, ROUTING_ID_MAX_LENGTH, type Repeat, type RepeatRule } from "./types.ts";

/** `nextSlot` and the field's parser (docs/triggers.md, "The field", "When the next run is"): clock-free throughout. */

const OSLO = "Europe/Oslo";
const HOUR = 3_600_000;

function repeat(start: string, ...rules: RepeatRule[]): Repeat {
  return { start, timeZone: OSLO, recurrenceRules: rules };
}

function iso(slots: readonly number[]): string[] {
  return slots.map((t) => new Date(t).toISOString());
}

describe("nextSlot", () => {
  test("hourly counts elapsed time: every hour stays an hour apart across both DST changes", () => {
    const spring = repeat("2026-03-29T00:30:00", { frequency: "hourly" });
    const springSlots = nextSlots(spring, Date.parse("2026-03-28T23:00:00Z"), 4);
    expect(iso(springSlots)).toEqual([
      "2026-03-28T23:30:00.000Z",
      "2026-03-29T00:30:00.000Z",
      "2026-03-29T01:30:00.000Z",
      "2026-03-29T02:30:00.000Z",
    ]);

    const autumn = repeat("2026-10-25T01:30:00", { frequency: "hourly", interval: 5 });
    const autumnSlots = nextSlots(autumn, Date.parse("2026-10-24T00:00:00Z"), 3);
    expect(autumnSlots.slice(1).map((t, i) => t - (autumnSlots[i] ?? 0))).toEqual([5 * HOUR, 5 * HOUR]);
  });

  test("daily counts the calendar: 09:00 stays 09:00 local across a DST change", () => {
    const daily = repeat("2026-03-27T09:00:00", { frequency: "daily" });
    expect(iso(nextSlots(daily, Date.parse("2026-03-27T00:00:00Z"), 3))).toEqual([
      "2026-03-27T08:00:00.000Z",
      "2026-03-28T08:00:00.000Z",
      "2026-03-29T07:00:00.000Z",
    ]);
  });

  test("a skipped local time runs at the first instant after the gap; a repeated one at its first occurrence", () => {
    const skipped = repeat("2026-03-28T02:30:00", { frequency: "daily" });
    expect(iso(nextSlots(skipped, Date.parse("2026-03-28T12:00:00Z"), 2))).toEqual([
      "2026-03-29T01:00:00.000Z",
      "2026-03-30T00:30:00.000Z",
    ]);

    const repeated = repeat("2026-10-24T02:30:00", { frequency: "daily" });
    expect(iso(nextSlots(repeated, Date.parse("2026-10-24T12:00:00Z"), 2))).toEqual([
      "2026-10-25T00:30:00.000Z",
      "2026-10-26T01:30:00.000Z",
    ]);
  });

  test("the 31st skips the months without one", () => {
    const monthly = repeat("2027-01-31T09:00:00", { frequency: "monthly" });
    expect(iso(nextSlots(monthly, Date.parse("2027-01-01T00:00:00Z"), 3))).toEqual([
      "2027-01-31T08:00:00.000Z",
      "2027-03-31T07:00:00.000Z",
      "2027-05-31T07:00:00.000Z",
    ]);
  });

  test("the last Friday of each month", () => {
    const lastFriday = repeat("2026-12-01T17:00:00", {
      frequency: "monthly",
      byDay: [{ day: "fr", nthOfPeriod: -1 }],
    });
    expect(iso(nextSlots(lastFriday, Date.parse("2026-12-01T00:00:00Z"), 3))).toEqual([
      "2026-12-25T16:00:00.000Z",
      "2027-01-29T16:00:00.000Z",
      "2027-02-26T16:00:00.000Z",
    ]);
  });

  test("every two weeks on Monday and Thursday counts weeks from start's", () => {
    const fortnightly = repeat("2026-12-07T09:00:00", {
      frequency: "weekly",
      interval: 2,
      byDay: [{ day: "mo" }, { day: "th" }],
    });
    expect(iso(nextSlots(fortnightly, Date.parse("2026-12-07T00:00:00Z"), 4))).toEqual([
      "2026-12-07T08:00:00.000Z",
      "2026-12-10T08:00:00.000Z",
      "2026-12-21T08:00:00.000Z",
      "2026-12-24T08:00:00.000Z",
    ]);
  });

  test("the earliest slot across rules, strictly after `after` and never before start", () => {
    const two = repeat(
      "2026-12-07T09:00:00",
      { frequency: "daily", byHour: [9] },
      { frequency: "daily", byHour: [17] },
    );
    const nine = Date.parse("2026-12-07T08:00:00Z");
    expect(nextSlot(two, nine - 1)).toBe(nine);
    expect(nextSlot(two, nine)).toBe(Date.parse("2026-12-07T16:00:00Z"));
    expect(nextSlot(two, 0)).toBe(nine);
  });

  test("no slot within the 8-year horizon answers null", () => {
    // Every fourth February from 2029 never meets a leap year before 2041.
    const never = repeat("2029-02-01T09:00:00", { frequency: "monthly", interval: 48, byMonthDay: [29] });
    expect(parseRepeat(never)).not.toBeNull();
    expect(nextSlot(never, Date.parse("2026-12-07T00:00:00Z"))).toBeNull();
    expect(REPEAT_LIMITS.horizonYears).toBe(8);
  });
});

describe("repeatRunId", () => {
  test("a series id at its bound plus a slot fits a routing id, and the same slot gives the same id", () => {
    const series = "s".repeat(REPEAT_LIMITS.seriesId);
    const slot = zonedInstant({ y: 4999, mo: 12, d: 31, h: 23, mi: 59 }, OSLO);
    const id = repeatRunId(series, slot);
    expect(id.length).toBeLessThanOrEqual(ROUTING_ID_MAX_LENGTH);
    expect(repeatRunId(series, slot + 59_999)).toBe(id);
  });
});

describe("parseRepeat", () => {
  const ok = repeat("2026-12-07T09:00:00", { frequency: "daily" });

  test("keeps a rule in the subset", () => {
    expect(parseRepeat(ok)).toEqual(ok);
  });

  test.each([
    ["an unknown top-level key", { ...ok, "@type": "Event" }],
    ["an unknown rule key (count)", { ...ok, recurrenceRules: [{ frequency: "daily", count: 3 }] }],
    ["until", { ...ok, recurrenceRules: [{ frequency: "daily", until: "2027-01-01T00:00:00" }] }],
    ["byMinute", { ...ok, recurrenceRules: [{ frequency: "daily", byMinute: [5] }] }],
    ["a fifth frequency", { ...ok, recurrenceRules: [{ frequency: "yearly" }] }],
    ["no rules", { ...ok, recurrenceRules: [] }],
    ["too many rules", { ...ok, recurrenceRules: Array.from({ length: 5 }, () => ({ frequency: "daily" })) }],
    ["interval 0", { ...ok, recurrenceRules: [{ frequency: "daily", interval: 0 }] }],
    ["interval over 999", { ...ok, recurrenceRules: [{ frequency: "daily", interval: 1000 }] }],
    ["hour 24", { ...ok, recurrenceRules: [{ frequency: "daily", byHour: [24] }] }],
    ["a repeated hour", { ...ok, recurrenceRules: [{ frequency: "daily", byHour: [9, 9] }] }],
    ["an empty list", { ...ok, recurrenceRules: [{ frequency: "daily", byHour: [] }] }],
    [
      "nthOfPeriod on a weekly rule",
      { ...ok, recurrenceRules: [{ frequency: "weekly", byDay: [{ day: "mo", nthOfPeriod: 1 }] }] },
    ],
    ["nthOfPeriod 0", { ...ok, recurrenceRules: [{ frequency: "monthly", byDay: [{ day: "mo", nthOfPeriod: 0 }] }] }],
    ["an unknown weekday", { ...ok, recurrenceRules: [{ frequency: "weekly", byDay: [{ day: "xx" }] }] }],
    ["byMonthDay on a daily rule", { ...ok, recurrenceRules: [{ frequency: "daily", byMonthDay: [1] }] }],
    [
      "byMonthDay beside byDay",
      { ...ok, recurrenceRules: [{ frequency: "monthly", byMonthDay: [1], byDay: [{ day: "mo" }] }] },
    ],
    ["month 13", { ...ok, recurrenceRules: [{ frequency: "monthly", byMonth: ["13"] }] }],
    ["a numeric month", { ...ok, recurrenceRules: [{ frequency: "monthly", byMonth: [2] }] }],
    [
      "a rule no date satisfies",
      repeat("2026-12-07T09:00:00", { frequency: "monthly", byMonth: ["2"], byMonthDay: [30] }),
    ],
    [
      "an hour an hourly rule never reaches",
      repeat("2026-12-07T09:00:00", { frequency: "hourly", interval: 2, byHour: [10] }),
    ],
    ["an unknown zone", { ...ok, timeZone: "Mars/Olympus" }],
    ["a start with an offset", { ...ok, start: "2026-12-07T09:00:00Z" }],
    ["a start with seconds", { ...ok, start: "2026-12-07T09:00:30" }],
    ["no object", "FREQ=DAILY"],
  ])("refuses %s", (_name, value) => {
    expect(parseRepeat(value)).toBeNull();
  });
});

describe("repeatSurfaceAllowed (B4)", () => {
  test("the app and the CLI, never MCP or the broker", () => {
    expect(repeatSurfaceAllowed("pwa")).toBe(true);
    expect(repeatSurfaceAllowed("cli")).toBe(true);
    expect(repeatSurfaceAllowed("mcp")).toBe(false);
    expect(repeatSurfaceAllowed("broker")).toBe(false);
  });
});
