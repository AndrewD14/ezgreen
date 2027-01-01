import { describe, expect, it } from "vitest";
import { latestTemperatureTransition } from "../src/windowSchedule.ts";

describe("temperature schedule transitions", () =>
{
  const schedule = { dayStart: 6 * 60, nightStart: 18 * 60 };
  const observed = new Date("2026-01-01T00:00:00Z");

  it("uses the most recent UTC transition, including yesterday", () =>
  {
    expect(latestTemperatureTransition(schedule, observed, new Date("2026-01-02T05:59:00Z")))
      .toEqual(new Date("2026-01-01T18:00:00Z"));
    expect(latestTemperatureTransition(schedule, observed, new Date("2026-01-02T06:00:00Z")))
      .toEqual(new Date("2026-01-02T06:00:00Z"));
    expect(latestTemperatureTransition(schedule, observed, new Date("2026-01-02T20:00:00Z")))
      .toEqual(new Date("2026-01-02T18:00:00Z"));
  });

  it("does not infer transitions before the live schedule was observed", () =>
  {
    expect(latestTemperatureTransition(schedule, new Date("2026-01-02T06:01:00Z"), new Date("2026-01-02T17:00:00Z")))
      .toBeNull();
    expect(latestTemperatureTransition(schedule, new Date("2026-01-02T06:00:00Z"), new Date("2026-01-02T06:00:00Z")))
      .toEqual(new Date("2026-01-02T06:00:00Z"));
  });

  it("finds both transitions of a schedule crossing UTC midnight", () =>
  {
    const overnight = { dayStart: 23 * 60, nightStart: 6 * 60 };
    expect(latestTemperatureTransition(overnight, observed, new Date("2026-01-02T05:00:00Z")))
      .toEqual(new Date("2026-01-01T23:00:00Z"));
    expect(latestTemperatureTransition(overnight, observed, new Date("2026-01-02T06:01:00Z")))
      .toEqual(new Date("2026-01-02T06:00:00Z"));
  });
  it("rejects invalid schedules and dates", () =>
  {
    expect(() => latestTemperatureTransition({ dayStart: 1440, nightStart: 0 }, observed, new Date())).toThrow();
    expect(() => latestTemperatureTransition(schedule, new Date(NaN), new Date())).toThrow();
  });
});
