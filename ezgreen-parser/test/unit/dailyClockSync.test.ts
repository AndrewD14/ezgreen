import { describe, expect, it } from "vitest";
import { millisecondsUntilNextClockSync } from "../../src/sun/dailyClockSync.js";

describe("daily clock sync", () =>
{
  it("schedules the next sync for local 02:00", () =>
  {
    const before = new Date(2026, 0, 1, 1, 30);
    const target = new Date(before.getTime() + millisecondsUntilNextClockSync(before));
    expect([target.getFullYear(), target.getMonth(), target.getDate(), target.getHours(), target.getMinutes()])
      .toEqual([2026, 0, 1, 2, 0]);

    const after = new Date(2026, 0, 1, 2, 0, 1);
    const nextDay = new Date(after.getTime() + millisecondsUntilNextClockSync(after));
    expect([nextDay.getFullYear(), nextDay.getMonth(), nextDay.getDate(), nextDay.getHours(), nextDay.getMinutes()])
      .toEqual([2026, 0, 2, 2, 0]);
    expect(() => millisecondsUntilNextClockSync(new Date(Number.NaN))).toThrow("Invalid clock-sync time");
  });
});
