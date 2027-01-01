import type pg from "pg";
import { validDatabaseId } from "../authorization.ts";
import { parseZoneSettings, type ZoneSettingChange } from "./zoneSettings.ts";

type ScheduleType = "temperature" | "humidity" | "light";
interface Schedule
{
  type: ScheduleType;
  mode: "manual" | "automatic";
  dayStart: string | null;
  nightStart: string | null;
}

export interface NewZone
{
  name: string;
  boardId: string;
  settings: ZoneSettingChange[];
  schedules: Schedule[];
  deviceIds: string[];
}

function record(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseNewZone(value: unknown): NewZone | null
{
  if(!record(value) || Object.keys(value).some((key) =>
    !["name", "boardId", "settings", "schedules", "deviceIds"].includes(key)) ||
    typeof value.name !== "string" || !value.name.trim() || value.name.length > 128 ||
    /[\0\r\n]/.test(value.name) || !validDatabaseId(value.boardId) ||
    !Array.isArray(value.settings) || !Array.isArray(value.schedules) ||
    (value.deviceIds !== undefined && !Array.isArray(value.deviceIds))) return null;
  const expected = ["cooling", "heating", "humidity", "lightThreshold", "lightInterval", "climateInterval"];
  if(value.settings.length !== expected.length) return null;
  const targets = value.settings.map((item) => record(item) ? item.target : undefined);
  if(expected.some((target) => targets.filter((item) => item === target).length !== 1)) return null;
  const settings = value.settings.map(parseZoneSettings);
  if(settings.some((item) => item === null)) return null;
  const schedules: Schedule[] = [];
  for(const item of value.schedules)
  {
    if(!record(item) || Object.keys(item).some((key) => !["type", "mode", "dayStart", "nightStart"].includes(key)) ||
      (item.type !== "temperature" && item.type !== "humidity" && item.type !== "light") ||
      (item.mode !== "manual" && item.mode !== "automatic") ||
      (item.dayStart === undefined) !== (item.nightStart === undefined) ||
      (item.mode === "manual" && item.dayStart === undefined) ||
      (item.dayStart !== undefined && (typeof item.dayStart !== "string" || typeof item.nightStart !== "string" ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.dayStart) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(item.nightStart))))
      return null;
    schedules.push({ type: item.type, mode: item.mode,
      dayStart: typeof item.dayStart === "string" ? item.dayStart : null,
      nightStart: typeof item.nightStart === "string" ? item.nightStart : null });
  }
  if(schedules.length !== 3 || new Set(schedules.map((item) => item.type)).size !== 3) return null;
  const deviceIds: unknown[] = value.deviceIds ?? [];
  if(!deviceIds.every(validDatabaseId) || new Set(deviceIds).size !== deviceIds.length) return null;
  return { name: value.name.trim(), boardId: value.boardId,
    settings: settings.filter((item): item is ZoneSettingChange => item !== null),
    schedules, deviceIds: deviceIds.filter(validDatabaseId) };
}

/** Locks registered hardware and refuses ambiguous physical locations or existing assignments. */
export async function assignZoneDevice(client: pg.PoolClient, zoneId: string, boardId: string, deviceId: string): Promise<boolean>
{
  const selected = (await client.query<{ usable: boolean }>(`
    SELECT d.board_id = $2::bigint AND d.enabled AND d.assigned_zone_id IS NULL AND d.assigned_plant_id IS NULL
      AND d.device_type IN ('fan', 'heater', 'humidifier', 'light', 'humidity_temperature_sensor', 'luminosity_sensor')
      AND d.serial_bus IS NOT NULL AND d.expander_board IS NOT NULL
      AND CASE WHEN d.device_type IN ('humidity_temperature_sensor', 'luminosity_sensor') THEN
        d.port IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM devices x WHERE x.id <> d.id AND x.deleted_at IS NULL AND x.board_id = d.board_id
            AND x.device_type IN ('moisture_sensor', 'water_level_sensor', 'humidity_temperature_sensor', 'luminosity_sensor')
            AND x.serial_bus = d.serial_bus AND x.expander_board = d.expander_board AND x.port = d.port)
      ELSE d.relay IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM devices x WHERE x.id <> d.id AND x.deleted_at IS NULL AND x.board_id = d.board_id
          AND ((x.serial_bus = d.serial_bus AND x.expander_board = d.expander_board AND x.relay = d.relay)
            OR (x.stage2_serial_bus = d.serial_bus AND x.stage2_expander_board = d.expander_board AND x.stage2_relay = d.relay)
            OR (d.heater_stage_count = 2 AND (
              (x.serial_bus = d.stage2_serial_bus AND x.expander_board = d.stage2_expander_board AND x.relay = d.stage2_relay)
              OR (x.stage2_serial_bus = d.stage2_serial_bus AND x.stage2_expander_board = d.stage2_expander_board
                AND x.stage2_relay = d.stage2_relay)))))
        AND (d.heater_stage_count IS DISTINCT FROM 2 OR
          (d.serial_bus, d.expander_board, d.relay) IS DISTINCT FROM
            (d.stage2_serial_bus, d.stage2_expander_board, d.stage2_relay))
      END AS usable
    FROM devices d WHERE d.id = $1::bigint AND d.deleted_at IS NULL FOR UPDATE
  `, [deviceId, boardId])).rows[0];
  if(selected?.usable !== true) return false;
  await client.query("UPDATE devices SET assigned_zone_id = $2::bigint, updated_at = now() WHERE id = $1::bigint",
    [deviceId, zoneId]);
  return true;
}
