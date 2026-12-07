import { describe, expect, test } from "bun:test";
import { REPEAT_LIMITS } from "@seance/shared";
import { formRepeat, REPEAT_DRAFT, repeatLabel, type FormRepeat } from "../src/repeat-form.ts";

const OSLO = "Europe/Oslo";
/** Monday 7 December 2026, 10:30 in Oslo (UTC+1). */
const NOW = Date.parse("2026-12-07T09:30:00Z");

function ok(result: FormRepeat): Extract<FormRepeat, { ok: true }> {
  if (!result.ok) throw new Error(result.error);
  return result;
}

describe("formRepeat", () => {
  test("a calendar schedule runs first at its next slot from the press, or from Not before", () => {
    const daily = ok(formRepeat({ ...REPEAT_DRAFT, kind: "daily", at: "09:00" }, null, NOW, OSLO));
    // 09:00 has passed today, so tomorrow's is first.
    expect(daily.firstRun).toBe(Date.parse("2026-12-08T08:00:00Z"));
    expect(daily.runs).toEqual([
      Date.parse("2026-12-08T08:00:00Z"),
      Date.parse("2026-12-09T08:00:00Z"),
      Date.parse("2026-12-10T08:00:00Z"),
    ]);
    // A Not before exactly on a slot runs at that slot.
    const anchored = ok(
      formRepeat({ ...REPEAT_DRAFT, kind: "daily", at: "09:00" }, Date.parse("2026-12-10T08:00:00Z"), NOW, OSLO),
    );
    expect(anchored.firstRun).toBe(Date.parse("2026-12-10T08:00:00Z"));

    const weekdays = ok(formRepeat({ ...REPEAT_DRAFT, kind: "weekdays", at: "11:00" }, null, NOW, OSLO));
    expect(weekdays.runs.at(-1)).toBe(Date.parse("2026-12-09T10:00:00Z"));
  });

  test("every N hours runs at once (null), or at Not before, and counts on from there", () => {
    const now = ok(formRepeat({ ...REPEAT_DRAFT, kind: "hours", every: "6" }, null, NOW, OSLO));
    expect(now.firstRun).toBeNull();
    expect(now.runs).toEqual([null, NOW + 6 * 3_600_000, NOW + 12 * 3_600_000]);
    const at = NOW + 3_600_000;
    const later = ok(formRepeat({ ...REPEAT_DRAFT, kind: "hours", every: "6" }, at, NOW, OSLO));
    expect(later.firstRun).toBe(at);
    expect(later.runs[1]).toBe(at + 6 * 3_600_000);
  });

  test("refuses what isn't a schedule, as a sentence", () => {
    const refused = (draft: Partial<typeof REPEAT_DRAFT>): string | null => {
      const result = formRepeat({ ...REPEAT_DRAFT, ...draft }, null, NOW, OSLO);
      return result.ok ? null : result.error;
    };
    expect(refused({ kind: "hours", every: "0" })).toContain(`1 to ${REPEAT_LIMITS.interval}`);
    expect(refused({ kind: "days", every: "1.5" })).toContain("whole number of days");
    expect(refused({ kind: "weekly", every: "1", days: [] })).toMatch(/^[A-Z]/u);
    expect(refused({ kind: "cron", cron: " " })).toBe("Type a cron expression");
    expect(refused({ kind: "rrule", rrule: "FREQ=SOMETIMES" })).toMatch(/^[A-Z]/u);
  });
});

describe("repeatLabel", () => {
  test("names a picker's schedule in its words, the zone when not this device's, and RRULE text otherwise", () => {
    const at = (draft: Partial<typeof REPEAT_DRAFT>): string =>
      repeatLabel(ok(formRepeat({ ...REPEAT_DRAFT, ...draft }, null, NOW, OSLO)).repeat, OSLO);
    expect(at({ kind: "hours", every: "5" })).toBe("Every 5 h");
    expect(at({ kind: "daily", at: "09:00" })).toBe("Daily at 09:00");
    expect(at({ kind: "weekly", every: "2", days: ["fr", "mo"], at: "08:15" })).toBe(
      "Every 2 weeks on Mon, Fri at 08:15",
    );
    expect(at({ kind: "monthly-day", monthDay: "-1", at: "18:00" })).toBe("Monthly on the last day at 18:00");
    expect(at({ kind: "monthly-nth", nth: 2, nthDay: "tu", at: "10:00" })).toBe("Monthly on the 2nd Tue at 10:00");

    const daily = ok(formRepeat({ ...REPEAT_DRAFT, kind: "daily", at: "09:00" }, null, NOW, OSLO)).repeat;
    expect(repeatLabel(daily, "America/New_York")).toBe("Daily at 09:00 (Europe/Oslo)");

    const hourly = ok(formRepeat({ ...REPEAT_DRAFT, kind: "rrule", rrule: "FREQ=DAILY;BYHOUR=9,17" }, null, NOW, OSLO));
    expect(repeatLabel(hourly.repeat, OSLO)).toContain("BYHOUR=9,17");
  });
});
