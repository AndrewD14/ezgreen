import { formatCommand } from "ezgreen-parser/protocol";
import type pg from "pg";
import { utcDay, type SunTimesSettings } from "./sunTimes.ts";

export interface ZoneSchedule
{
  zone: number;
  noticeZone?: number;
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

export interface BoardSchedulePlan extends SchedulePlan
{
  zoneIdentities: { zone: number; zoneId: string }[];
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
  const start = Date.parse(`${day.day}T00:00:00Z`);
  return day.sunrise instanceof Date && Number.isFinite(day.sunrise.getTime()) &&
    day.sunset instanceof Date && Number.isFinite(day.sunset.getTime()) &&
    day.sunrise < day.sunset && day.sunset.getTime() - day.sunrise.getTime() < 86_400_000 &&
    day.sunrise.getTime() >= start - 86_400_000 && day.sunset.getTime() < start + 2 * 86_400_000;
}

export function resolveScheduleTimes(
  schedule: ZoneSchedule, sunDays: readonly ScheduleSunDay[], now: Date, purpose: "initialization" | "daily",
): { start: [number, number]; end: [number, number]; notice?: string } | { notice: string } | null
{
  if(!Number.isFinite(now.getTime())) throw new Error("Invalid schedule date");
  if(!Number.isSafeInteger(schedule.zone) || schedule.zone <= 0) throw new Error("Invalid schedule zone");
  if(schedule.mode === "manual")
  {
    if(purpose === "daily") return null;
    return { start: manualTime(schedule.manualDayStart), end: manualTime(schedule.manualNightStart) };
  }
  const today = utcDay(now);
  const exact = sunDays.find((day) => day.day === today && usableSunDay(day));
  const fallback = purpose === "initialization"
    ? sunDays.filter((day) => day.day < today && usableSunDay(day)).sort((a, b) => b.day.localeCompare(a.day))[0]
    : undefined;
  const selected = exact ?? fallback;
  if(!selected || !usableSunDay(selected)) return { notice: `No usable sunrise and sunset for ${today}` };
  return {
    start: [selected.sunrise.getUTCHours(), selected.sunrise.getUTCMinutes()],
    end: [selected.sunset.getUTCHours(), selected.sunset.getUTCMinutes()],
    ...(selected.day === today ? {} : { notice: `Using sunrise and sunset from ${selected.day} instead of ${today}` }),
  };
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
  const plan: SchedulePlan = { commands: [], notices: [] };

  for(const schedule of schedules)
  {
    const resolved = resolveScheduleTimes(schedule, sunDays, now, purpose);
    if(!resolved) continue;
    if(resolved.notice)
      plan.notices.push({ zone: schedule.noticeZone ?? schedule.zone, type: schedule.type, message: resolved.notice });
    if(!("start" in resolved)) continue;
    const args = [schedule.zone, ...resolved.start, ...resolved.end] as const;
    switch(schedule.type)
    {
      case "temperature": plan.commands.push(formatCommand("environment.temperatureSchedule", ...args)); break;
      case "humidity": plan.commands.push(formatCommand("environment.humiditySchedule", ...args)); break;
      case "light": plan.commands.push(formatCommand("environment.lightSchedule", ...args)); break;
    }
  }
  return plan;
}

function validateScheduleRequest(boardId: string, location: SunTimesSettings | null, now: Date): void
{
  if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
  if(!Number.isFinite(now.getTime())) throw new Error("Invalid schedule date");
  if(location && (!Number.isFinite(location.lat) || location.lat < -90 || location.lat > 90 ||
    !Number.isFinite(location.lng) || location.lng < -180 || location.lng > 180))
    throw new Error("Invalid sun-times location");
}

export async function planBoardSchedules(
  client: pg.PoolClient,
  boardId: string,
  location: SunTimesSettings | null,
  now: Date,
  purpose: "initialization" | "daily",
): Promise<BoardSchedulePlan>
{
  validateScheduleRequest(boardId, location, now);
  const schedules = await client.query<Omit<ZoneSchedule, "zone"> & { zoneId: string; zoneNumber: number }>(`
    SELECT z.id::text AS "zoneId", z.zone_number AS "zoneNumber", s.schedule_type AS type, s.mode,
           s.manual_day_start::text AS "manualDayStart", s.manual_night_start::text AS "manualNightStart"
    FROM zones z JOIN zone_schedules s ON s.zone_id = z.id
    WHERE z.board_id = $1 AND z.deleted_at IS NULL
    ORDER BY z.zone_number, s.schedule_type
  `, [boardId]);
  const identities = new Map<number, string>();
  const plannedSchedules: ZoneSchedule[] = schedules.rows.map((schedule) => {
    const zone = Number(schedule.zoneId);
    if(!/^[1-9]\d*$/.test(schedule.zoneId) || !Number.isSafeInteger(zone))
      throw new Error(`Zone ID ${schedule.zoneId} cannot be represented by the serial protocol`);
    identities.set(zone, schedule.zoneId);
    return { ...schedule, zone, noticeZone: schedule.zoneNumber };
  });
  const sunDays = location ? await client.query<ScheduleSunDay>(`
    SELECT to_char(day, 'YYYY-MM-DD') AS day, sunrise, sunset
    FROM sun_times
    WHERE lat = $1 AND lng = $2 AND day <= $3::date AND sun_status = 'normal'
      AND sunrise IS NOT NULL AND sunset IS NOT NULL AND sunrise < sunset
      AND sunset - sunrise < interval '24 hours'
      AND sunrise >= (day::timestamp AT TIME ZONE 'UTC') - interval '1 day'
      AND sunset < (day::timestamp AT TIME ZONE 'UTC') + interval '2 days'
    ORDER BY day DESC LIMIT 1
  `, [location.lat, location.lng, utcDay(now)]) : { rows: [] };
  return { ...planSchedules(plannedSchedules, sunDays.rows, now, purpose),
    zoneIdentities: [...identities].map(([zone, zoneId]) => ({ zone, zoneId })) };
}

/** Loads one consistent configuration snapshot. This does not send commands. */
export async function loadSchedulePlan(
  pool: pg.Pool,
  boardId: string,
  location: SunTimesSettings | null,
  now: Date,
  purpose: "initialization" | "daily",
): Promise<BoardSchedulePlan>
{
  validateScheduleRequest(boardId, location, now);

  const client = await pool.connect();
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const board = await client.query<{ board_type: string; enabled: boolean; maintenance_disabled: boolean; deleted_at: Date | null }>(
      "SELECT board_type, enabled, maintenance_disabled, deleted_at FROM boards WHERE id = $1", [boardId],
    );
    const selected = board.rows[0];

    if(!selected || selected.board_type !== "environment" || !selected.enabled || selected.maintenance_disabled || selected.deleted_at)
    {
      throw new Error(`Environmental board ${boardId} is unavailable`);
    }

    const plan = await planBoardSchedules(client, boardId, location, now, purpose);

    await client.query("COMMIT");
    return plan;
  }
  catch(error)
  {
    try { await client.query("ROLLBACK"); }
    catch(rollbackError) { console.error("[schedule] rollback failed:", rollbackError); }
    throw error;
  }
  finally
  {
    client.release();
  }
}
