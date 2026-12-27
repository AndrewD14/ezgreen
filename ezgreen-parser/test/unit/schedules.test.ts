import { describe, expect, it } from "vitest";
import { planSchedules, type ScheduleSunDay, type ZoneSchedule } from "../../src/sun/schedules.js";

const now = new Date(2026, 4, 10, 2, 0);
const sunDay = (day: string, sunriseHour: number, sunsetHour: number): ScheduleSunDay => ({
  day, sunrise: new Date(2026, 4, 10, sunriseHour, 17), sunset: new Date(2026, 4, 10, sunsetHour, 42),
});
const schedules: ZoneSchedule[] = [
  { zone: 1, type: "temperature", mode: "automatic", manualDayStart: "09:00:00", manualNightStart: "19:00:00" },
  { zone: 1, type: "humidity", mode: "manual", manualDayStart: "07:15:00", manualNightStart: "20:45:00" },
  { zone: 2, type: "light", mode: "automatic", manualDayStart: null, manualNightStart: null },
];

describe("schedule planning", () =>
{
  it("uses today's local sun times for automatic schedules and manual values only on initialization", () =>
  {
    const days = [sunDay("2026-05-10", 6, 20)];
    expect(planSchedules(schedules, days, now, "initialization")).toEqual({
      commands: ["Tt;1;6;17;20;42\n", "Ht;1;7;15;20;45\n", "sL;2;6;17;20;42\n"], notices: [],
    });
    expect(planSchedules(schedules, days, now, "daily")).toEqual({
      commands: ["Tt;1;6;17;20;42\n", "sL;2;6;17;20;42\n"], notices: [],
    });
  });

  it("uses the most recent usable earlier day on initialization and reports the fallback", () =>
  {
    const days = [
      sunDay("2026-05-08", 5, 19), sunDay("2026-05-09", 6, 20),
      { day: "2026-05-10", sunrise: null, sunset: null }, sunDay("2026-05-11", 7, 21),
    ];
    const plan = planSchedules(schedules, days, now, "initialization");
    expect(plan.commands).toEqual(["Tt;1;6;17;20;42\n", "Ht;1;7;15;20;45\n", "sL;2;6;17;20;42\n"]);
    expect(plan.notices).toHaveLength(2);
    expect(plan.notices.every((notice) => notice.message.includes("2026-05-09"))).toBe(true);
  });

  it("leaves automatic schedules unchanged on a daily update without today's sun times", () =>
  {
    const plan = planSchedules(schedules, [sunDay("2026-05-09", 6, 20)], now, "daily");
    expect(plan.commands).toEqual([]);
    expect(plan.notices).toHaveLength(2);
    expect(plan.notices.every((notice) => notice.message.includes("No usable"))).toBe(true);
  });

  it("still plans manual schedules when no usable sun times exist at initialization", () =>
  {
    const plan = planSchedules(schedules, [], now, "initialization");
    expect(plan.commands).toEqual(["Ht;1;7;15;20;45\n"]);
    expect(plan.notices).toHaveLength(2);
  });

  it("rejects invalid manual times and zones instead of sending malformed commands", () =>
  {
    expect(() => planSchedules([{ ...schedules[1], manualDayStart: "24:00:00" }], [], now, "initialization")).toThrow();
    expect(() => planSchedules([{ ...schedules[1], zone: -1 }], [], now, "initialization")).toThrow();
    expect(() => planSchedules(schedules, [], new Date(NaN), "initialization")).toThrow();
  });
});
