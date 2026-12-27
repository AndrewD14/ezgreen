import { formatCommand } from "../serial/commands.js";

export interface ZoneSchedule
{
  zone: number;
  type: "temperature" | "humidity" | "light";
  mode: "automatic" | "manual";
  manualDayStart: string | null;
  manualNightStart: string | null;
}

export interface ScheduleSunDay
{
  day: string;
  sunrise: Date | null;
  sunset: Date | null;
}

export interface SchedulePlan
{
  commands: string[];
  notices: { zone: number; type: ZoneSchedule["type"]; message: string }[];
}

function localDay(date: Date): string
{
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

function manualTime(time: string | null): [number, number]
{
  const match = time?.match(/^(\d{2}):(\d{2})(?::00(?:\.0+)?)?$/);

  if(!match) throw new Error("Manual schedule must contain an hour and minute");
  const hour = Number(match[1]);
  const minute = Number(match[2]);

  if(hour > 23 || minute > 59) throw new Error("Manual schedule time is out of range");
  return [hour, minute];
}

function usableSunDay(day: ScheduleSunDay): day is ScheduleSunDay & { sunrise: Date; sunset: Date }
{
  return day.sunrise instanceof Date && Number.isFinite(day.sunrise.getTime()) &&
    day.sunset instanceof Date && Number.isFinite(day.sunset.getTime());
}

/** Plans commands only; the connection supervisor is responsible for sending and reporting notices. */
export function planSchedules(
  schedules: readonly ZoneSchedule[],
  sunDays: readonly ScheduleSunDay[],
  now: Date,
  purpose: "initialization" | "daily",
): SchedulePlan
{
  if(!Number.isFinite(now.getTime())) throw new Error("Invalid schedule date");
  const today = localDay(now);
  const exact = sunDays.find((day) => day.day === today && usableSunDay(day));
  const fallback = purpose === "initialization"
    ? sunDays.filter((day) => day.day < today && usableSunDay(day)).sort((a, b) => b.day.localeCompare(a.day))[0]
    : undefined;
  const plan: SchedulePlan = { commands: [], notices: [] };

  for(const schedule of schedules)
  {
    if(!Number.isSafeInteger(schedule.zone) || schedule.zone < 0) throw new Error("Invalid schedule zone");
    let start: [number, number];
    let end: [number, number];

    if(schedule.mode === "manual")
    {
      if(purpose === "daily") continue;
      start = manualTime(schedule.manualDayStart);
      end = manualTime(schedule.manualNightStart);
    }
    else
    {
      const selected = exact ?? fallback;

      if(!selected || !usableSunDay(selected))
      {
        plan.notices.push({ zone: schedule.zone, type: schedule.type, message: `No usable sunrise and sunset for ${today}` });
        continue;
      }
      if(selected.day !== today)
      {
        plan.notices.push({ zone: schedule.zone, type: schedule.type, message: `Using sunrise and sunset from ${selected.day} instead of ${today}` });
      }
      start = [selected.sunrise.getHours(), selected.sunrise.getMinutes()];
      end = [selected.sunset.getHours(), selected.sunset.getMinutes()];
    }

    const args = [schedule.zone, ...start, ...end] as const;
    switch(schedule.type)
    {
      case "temperature": plan.commands.push(formatCommand("environment.temperatureSchedule", ...args)); break;
      case "humidity": plan.commands.push(formatCommand("environment.humiditySchedule", ...args)); break;
      case "light": plan.commands.push(formatCommand("environment.lightSchedule", ...args)); break;
    }
  }
  return plan;
}
