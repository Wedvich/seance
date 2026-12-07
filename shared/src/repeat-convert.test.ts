import { describe, expect, test } from "bun:test";
import {
  cronRepeat,
  dailyRepeat,
  everyRepeat,
  parseDays,
  repeatFromFlags,
  repeatText,
  rruleRepeat,
  type RepeatConversion,
} from "./repeat-convert.ts";
import { nextSlots, parseRepeat } from "./repeat.ts";
import type { Repeat } from "./types.ts";

/** What a person types, converted to the one stored form (docs/triggers.md, "What the clients convert"). */

const OSLO = "Europe/Oslo";
// Monday 2026-12-07 11:17:30 in Oslo.
const NOW = Date.parse("2026-12-07T10:17:30Z");

function ok(result: RepeatConversion | null): Repeat {
  if (result === null || !result.ok) throw new Error(`refused: ${result === null ? "none" : result.error}`);
  // Every conversion is a rule the leader's parser keeps unchanged.
  expect(parseRepeat(result.repeat)).toEqual(result.repeat);
  return result.repeat;
}

function refused(result: RepeatConversion | null): string {
  if (result === null || result.ok) throw new Error("not refused");
  return result.error;
}

describe("everyRepeat", () => {
  test("5h is hourly every 5 from the minute it was given; 3d is daily every 3 at that clock time", () => {
    expect(ok(everyRepeat("5h", NOW, OSLO, NOW))).toEqual({
      start: "2026-12-07T11:17:00",
      timeZone: OSLO,
      recurrenceRules: [{ frequency: "hourly", interval: 5 }],
    });
    expect(ok(everyRepeat("3d", NOW, OSLO, NOW)).recurrenceRules).toEqual([{ frequency: "daily", interval: 3 }]);
    expect(ok(everyRepeat("1d", NOW, OSLO, NOW)).recurrenceRules).toEqual([{ frequency: "daily" }]);
  });

  test("refuses 0, minutes, past 999 and an unknown zone", () => {
    for (const value of ["0h", "30m", "1000h", "h", "5"]) refused(everyRepeat(value, NOW, OSLO, NOW));
    expect(refused(everyRepeat("5h", NOW, "Mars/Olympus", NOW))).toContain("time zone");
  });
});

describe("dailyRepeat and parseDays", () => {
  test("daily at a time, or weekly on the days given", () => {
    const daily = ok(dailyRepeat("09:00", undefined, OSLO, NOW));
    expect(daily).toEqual({ start: "2026-12-07T09:00:00", timeZone: OSLO, recurrenceRules: [{ frequency: "daily" }] });
    const weekdays = ok(dailyRepeat("9:30", "mon-fri", OSLO, NOW));
    expect(weekdays.recurrenceRules).toEqual([
      { frequency: "weekly", byDay: (["mo", "tu", "we", "th", "fr"] as const).map((day) => ({ day })) },
    ]);
    // Monday 11:17 is past 09:30: the first run is Tuesday's.
    expect(nextSlots(weekdays, NOW, 1)).toEqual([Date.parse("2026-12-08T08:30:00Z")]);
  });

  test("days in week order, de-duplicated; a backwards range or unknown name is refused", () => {
    expect(parseDays("fri,mon,wed-thu,mon")).toEqual(["mo", "we", "th", "fr"]);
    expect(parseDays("sat-sun")).toEqual(["sa", "su"]);
    expect(parseDays("fri-mon")).toBeNull();
    expect(parseDays("funday")).toBeNull();
    refused(dailyRepeat("25:00", undefined, OSLO, NOW));
    refused(dailyRepeat("09:00", "someday", OSLO, NOW));
  });
});

describe("rruleRepeat", () => {
  test("the subset's keys, an RRULE: prefix and several rules", () => {
    const rule = ok(rruleRepeat("RRULE:FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,TH", NOW, OSLO, NOW));
    expect(rule.recurrenceRules).toEqual([{ frequency: "weekly", interval: 2, byDay: [{ day: "mo" }, { day: "th" }] }]);
    const lastFriday = ok(rruleRepeat("FREQ=MONTHLY;BYDAY=-1FR;BYHOUR=17", NOW, OSLO, NOW));
    expect(lastFriday.recurrenceRules).toEqual([
      { frequency: "monthly", byHour: [17], byDay: [{ day: "fr", nthOfPeriod: -1 }] },
    ]);
    const two = ok(rruleRepeat("FREQ=DAILY;BYHOUR=9 | FREQ=DAILY;BYHOUR=17", NOW, OSLO, NOW));
    expect(two.recurrenceRules).toHaveLength(2);
  });

  test("refuses a key outside the subset by name, and what the parser refuses", () => {
    expect(refused(rruleRepeat("FREQ=DAILY;COUNT=3", NOW, OSLO, NOW))).toBe("COUNT is not supported in a repeat");
    expect(refused(rruleRepeat("FREQ=DAILY;UNTIL=20270101", NOW, OSLO, NOW))).toBe(
      "UNTIL is not supported in a repeat",
    );
    expect(refused(rruleRepeat("FREQ=MINUTELY", NOW, OSLO, NOW))).toContain("FREQ");
    // nthOfPeriod outside a monthly rule: the parser's refusal.
    refused(rruleRepeat("FREQ=DAILY;BYDAY=1MO", NOW, OSLO, NOW));
    refused(rruleRepeat("FREQ=MONTHLY;BYMONTH=2;BYMONTHDAY=30", NOW, OSLO, NOW));
  });

  test("repeatText reads back as an --rrule that converts to the same rules", () => {
    const rule = ok(rruleRepeat("FREQ=MONTHLY;BYDAY=-1FR;BYHOUR=17", NOW, OSLO, NOW));
    const text = repeatText(rule);
    expect(text).toBe("FREQ=MONTHLY;BYDAY=-1FR;BYHOUR=17 (from 2026-12-07 11:17 Europe/Oslo)");
    const again = ok(rruleRepeat(text.slice(0, text.indexOf(" (from")), NOW, OSLO, NOW));
    expect(again.recurrenceRules).toEqual(rule.recurrenceRules);
  });
});

describe("cronRepeat", () => {
  test("day of month and day of week both given is two rules (cron's either)", () => {
    const both = ok(cronRepeat("30 9 1,15 * mon", OSLO, NOW));
    expect(both).toEqual({
      start: "2026-12-07T09:30:00",
      timeZone: OSLO,
      recurrenceRules: [
        { frequency: "monthly", byHour: [9], byMonthDay: [1, 15] },
        { frequency: "weekly", byHour: [9], byDay: [{ day: "mo" }] },
      ],
    });
  });

  test("neither day field is daily; Sunday is 0 or 7; months by name; hour steps as cron means them", () => {
    expect(ok(cronRepeat("0 */5 * * *", OSLO, NOW)).recurrenceRules).toEqual([
      { frequency: "daily", byHour: [0, 5, 10, 15, 20] },
    ]);
    expect(ok(cronRepeat("0 8 * * 0,7", OSLO, NOW)).recurrenceRules).toEqual([
      { frequency: "weekly", byHour: [8], byDay: [{ day: "su" }] },
    ]);
    expect(ok(cronRepeat("0 8 1 jan,jul *", OSLO, NOW)).recurrenceRules).toEqual([
      { frequency: "monthly", byHour: [8], byMonthDay: [1], byMonth: ["1", "7"] },
    ]);
  });

  test("refuses a minute step (under the hour), a short expression and a date that never comes", () => {
    expect(refused(cronRepeat("*/5 * * * *", OSLO, NOW))).toContain("minute");
    refused(cronRepeat("0 9 * *", OSLO, NOW));
    refused(cronRepeat("0 9 31 2 *", OSLO, NOW));
  });
});

describe("repeatFromFlags", () => {
  test("none given is null; one is converted; two, or --days without --daily, are refused", () => {
    expect(repeatFromFlags({}, NOW, OSLO, NOW)).toBeNull();
    expect(ok(repeatFromFlags({ every: "5h" }, NOW, OSLO, NOW)).recurrenceRules).toEqual([
      { frequency: "hourly", interval: 5 },
    ]);
    expect(refused(repeatFromFlags({ every: "5h", cron: "0 9 * * *" }, NOW, OSLO, NOW))).toContain("give one");
    expect(refused(repeatFromFlags({ days: "mon-fri" }, NOW, OSLO, NOW))).toContain("--daily");
  });
});
