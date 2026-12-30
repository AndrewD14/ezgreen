import { describe, expect, it } from "vitest";
import { millisecondsUntilNextClockSync } from "../../src/sun/dailyClockSync.js";

describe("daily clock sync", () =>
{
  it("schedules the next sync for 06:00 UTC", () =>
  {
    for(const [input, expected] of [
      ["2026-03-08T05:30:00Z", "2026-03-08T06:00:00.000Z"],
      ["2026-03-08T06:00:00Z", "2026-03-09T06:00:00.000Z"],
      ["2026-12-31T23:59:59Z", "2027-01-01T06:00:00.000Z"],
    ])
    {
      const now = new Date(input);
      expect(new Date(now.getTime() + millisecondsUntilNextClockSync(now)).toISOString()).toBe(expected);
    }
    expect(() => millisecondsUntilNextClockSync(new Date(Number.NaN))).toThrow("Invalid clock-sync time");
  });
});
