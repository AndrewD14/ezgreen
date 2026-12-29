import { describe, expect, it } from "vitest";
import { latestTemperatureTransition } from "../src/windowSchedule.ts";

describe("temperature schedule transitions", () =>
{
  const schedule = { dayStart: 6 * 60, nightStart: 18 * 60 };
  const observed = new Date(2026, 0, 1);

  it("uses the most recent local transition, including yesterday", () =>
  {
    expect(latestTemperatureTransition(schedule, observed, new Date(2026, 0, 2, 5, 59)))
      .toEqual(new Date(2026, 0, 1, 18));
    expect(latestTemperatureTransition(schedule, observed, new Date(2026, 0, 2, 6)))
      .toEqual(new Date(2026, 0, 2, 6));
    expect(latestTemperatureTransition(schedule, observed, new Date(2026, 0, 2, 20)))
      .toEqual(new Date(2026, 0, 2, 18));
  });

  it("does not infer transitions before the live schedule was observed", () =>
  {
    expect(latestTemperatureTransition(schedule, new Date(2026, 0, 2, 6, 1), new Date(2026, 0, 2, 17)))
      .toBeNull();
    expect(latestTemperatureTransition(schedule, new Date(2026, 0, 2, 6), new Date(2026, 0, 2, 6)))
      .toEqual(new Date(2026, 0, 2, 6));
  });

  it("rejects invalid schedules and dates", () =>
  {
    expect(() => latestTemperatureTransition({ dayStart: 1440, nightStart: 0 }, observed, new Date())).toThrow();
    expect(() => latestTemperatureTransition(schedule, new Date(NaN), new Date())).toThrow();
  });
});
