import { describe, expect, it } from "vitest";
import { planSchedules, resolveScheduleTimes, type ScheduleSunDay, type ZoneSchedule } from "../src/sun/schedules.ts";

const now = new Date(2026, 4, 10, 2, 0);
const sunDay = (day: string, sunriseHour: number, sunsetHour: number): ScheduleSunDay => {
  const [year, month, date] = day.split("-").map(Number);
  return { day, sunrise: new Date(year, month - 1, date, sunriseHour, 17),
    sunset: new Date(year, month - 1, date, sunsetHour, 42) };
};
const schedules: ZoneSchedule[] = [
  { zone: 1, type: "temperature", mode: "automatic", manualDayStart: "09:00:00", manualNightStart: "19:00:00" },
  { zone: 1, type: "humidity", mode: "manual", manualDayStart: "07:15:00", manualNightStart: "20:45:00" },
  { zone: 2, type: "light", mode: "automatic", manualDayStart: null, manualNightStart: null },
];

describe("schedule planning", () =>
{
  it("exposes the same effective manual and fallback times used by board initialization", () =>
  {
    expect(resolveScheduleTimes(schedules[1], [], now, "initialization"))
      .toEqual({ start: [7, 15], end: [20, 45] });
    expect(resolveScheduleTimes(schedules[0], [sunDay("2026-05-09", 6, 20)], now, "initialization"))
      .toEqual({ start: [6, 17], end: [20, 42], notice: expect.stringContaining("2026-05-09") });
    expect(resolveScheduleTimes(schedules[0], [], now, "initialization"))
      .toEqual({ notice: expect.stringContaining("No usable") });
  });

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

  it("uses database zone IDs on commands while retaining local zone numbers in notices", () =>
  {
    const schedule: ZoneSchedule = {
      zone: 1002, noticeZone: 7, type: "temperature", mode: "automatic",
      manualDayStart: null, manualNightStart: null,
    };
    expect(planSchedules([schedule], [sunDay("2026-05-09", 6, 20)], now, "daily")).toEqual({
      commands: [],
      notices: [{ zone: 7, type: "temperature", message: expect.stringContaining("No usable") }],
    });
    expect(planSchedules([schedule], [sunDay("2026-05-10", 6, 20)], now, "daily").commands)
      .toEqual(["Tt;1002;6;17;20;42\n"]);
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

  it("rejects inverted and wrong-day sun times and falls back only during initialization", () =>
  {
    const invalid = sunDay("2026-05-10", 20, 6);
    const wrongDay = { ...sunDay("2026-05-08", 6, 20), day: "2026-05-10" };
    for(const bad of [invalid, wrongDay])
    {
      const days = [sunDay("2026-05-09", 5, 19), bad];
      const initial = planSchedules(schedules, days, now, "initialization");
      expect(initial.commands).toEqual(["Tt;1;5;17;19;42\n", "Ht;1;7;15;20;45\n", "sL;2;5;17;19;42\n"]);
      expect(initial.notices.every((notice) => notice.message.includes("2026-05-09"))).toBe(true);
      expect(planSchedules(schedules, days, now, "daily").commands).toEqual([]);
    }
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
