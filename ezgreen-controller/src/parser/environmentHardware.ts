import type pg from "pg";
import { formatCommand } from "ezgreen-parser/protocol";
import { planBoardSchedules, type SchedulePlan } from "../sun/schedules.ts";
import type { SunTimesSettings } from "../sun/sunTimes.ts";

interface DeviceRow
{
  id: string;
  name: string;
  device_type: string;
  board_id: string | null;
  assigned_zone_id: string | null;
  serial_bus: number | null;
  expander_board: number | null;
  port: number | null;
  relay: number | null;
  sensor_model: string | null;
  i2c_address: string | null;
  heater_stage_count: number | null;
  stage2_serial_bus: number | null;
  stage2_expander_board: number | null;
  stage2_relay: number | null;
  enabled: boolean;
}

export interface EnvironmentHardwarePlan
{
  commands: string[];
  notices: { device: string; message: string }[];
  zoneIdentities: { zone: number; zoneId: string }[];
}

interface ZoneSettingsRow
{
  id: string;
  zone_number: number;
  day_cool_on: number | null;
  day_cool_off: number | null;
  night_cool_on: number | null;
  night_cool_off: number | null;
  day_heat_on: number | null;
  day_heat_off: number | null;
  night_heat_on: number | null;
  night_heat_off: number | null;
  stage2_temperature_differential: number | null;
  stage2_delay_seconds: number | null;
  day_humidity_target: number | null;
  night_humidity_target: number | null;
  light_threshold: number | null;
  light_interval_ms: number | null;
  climate_interval_ms: number | null;
  automatic_cooling: boolean | null;
  automatic_heating: boolean | null;
  automatic_humidity: boolean | null;
  automatic_lighting: boolean | null;
  schedule_count: number;
}

export interface EnvironmentConfiguration
{
  commands: string[];
  hardwareNotices: EnvironmentHardwarePlan["notices"];
  scheduleNotices: SchedulePlan["notices"];
  zoneIdentities: EnvironmentHardwarePlan["zoneIdentities"];
}

function required(value: number | null, description: string): number
{
  if(value === null || !Number.isSafeInteger(value) || value < 0) throw new Error(`Missing or invalid ${description}`);
  return value;
}

function protocolId(id: string, description: string): number
{
  const value = Number(id);
  if(!/^[1-9]\d*$/.test(id) || !Number.isSafeInteger(value))
    throw new Error(`${description} ID cannot be represented by the serial protocol`);
  return value;
}

function address(value: string | null, device: string): [string, string]
{
  const match = value?.match(/^(?:0x)?([0-9a-f])([0-9a-f])$/i);
  if(!match) throw new Error(`Missing or invalid ${device} I2C address`);
  return [match[0].slice(-2, -1), match[0].slice(-1)];
}

async function planEnvironmentHardware(client: pg.PoolClient, boardId: string): Promise<EnvironmentHardwarePlan>
{
  if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
  const board = (await client.query<{ board_type: string; enabled: boolean; maintenance_disabled: boolean; deleted_at: Date | null }>(
    "SELECT board_type, enabled, maintenance_disabled, deleted_at FROM boards WHERE id = $1", [boardId],
  )).rows[0];
  if(!board || board.board_type !== "environment" || !board.enabled || board.maintenance_disabled || board.deleted_at)
    throw new Error(`Environmental board ${boardId} is unavailable`);
  const expanders = await client.query<{ serial_bus: number; expander_board: number; relay_count: number }>(
    "SELECT serial_bus, expander_board, relay_count FROM board_relay_expanders WHERE board_id = $1 ORDER BY serial_bus, expander_board",
    [boardId],
  );
  const zones = await client.query<{ id: string; zone_number: number }>(
    "SELECT id::text AS id, zone_number FROM zones WHERE board_id = $1 AND deleted_at IS NULL ORDER BY zone_number", [boardId],
  );
  const devices = await client.query<DeviceRow>(`
    SELECT id::text AS id, name, device_type, board_id, assigned_zone_id, serial_bus, expander_board,
      port, relay, sensor_model, i2c_address, heater_stage_count, stage2_serial_bus, stage2_expander_board,
      stage2_relay, enabled
    FROM devices WHERE deleted_at IS NULL AND (
      board_id = $1 OR assigned_zone_id IN (SELECT id FROM zones WHERE board_id = $1 AND deleted_at IS NULL)
    ) ORDER BY devices.id
  `, [boardId]);
  const plan: EnvironmentHardwarePlan = {
    commands: [], notices: [], zoneIdentities: zones.rows.map((zone) => ({
      zone: protocolId(zone.id, "Zone"), zoneId: zone.id,
    })),
  };
  for(const expander of expanders.rows)
    plan.commands.push(formatCommand("environment.relayExpanders", expander.serial_bus, expander.expander_board, expander.relay_count));
  for(const zone of zones.rows) plan.commands.push(formatCommand("environment.addZone", protocolId(zone.id, "Zone")));

  const numbered = new Set<string>();
  for(const device of devices.rows)
  {
    if(!device.enabled) continue;
    if(!["fan", "heater", "humidifier", "light", "humidity_temperature_sensor", "luminosity_sensor"].includes(device.device_type))
    {
      plan.notices.push({ device: device.name, message: "Device type is not supported on an environmental board; not configured" });
      continue;
    }
    const zone = zones.rows.find((row) => row.id === device.assigned_zone_id);
    if(!zone || device.board_id !== boardId)
    {
      plan.notices.push({ device: device.name, message: "Device has no active zone and board assignment on this board; not configured" });
      continue;
    }
    const number = protocolId(device.id, device.name);
    const key = `${device.device_type}:${number}`;
    if(numbered.has(key)) throw new Error(`Duplicate ${device.device_type} number ${number}`);
    numbered.add(key);
    const bus = required(device.serial_bus, `${device.name} serial bus`);
    const expander = required(device.expander_board, `${device.name} expander`);
    if(device.device_type === "humidity_temperature_sensor" || device.device_type === "luminosity_sensor")
    {
      const port = required(device.port, `${device.name} port`);
      if(device.device_type === "luminosity_sensor")
        plan.commands.push(formatCommand("environment.addLuminositySensor", number, protocolId(zone.id, "Zone"), bus, expander, port, ...address(device.i2c_address, device.name)));
      else if(device.sensor_model === "dht22")
        plan.commands.push(formatCommand("environment.addDht22", number, protocolId(zone.id, "Zone"), bus, expander, port));
      else if(device.sensor_model === "cht832x")
        plan.commands.push(formatCommand("environment.addCht832x", number, protocolId(zone.id, "Zone"), bus, expander, port, ...address(device.i2c_address, device.name)));
      else if(device.sensor_model === "sht45")
        plan.commands.push(formatCommand("environment.addSht45", number, protocolId(zone.id, "Zone"), bus, expander, port, ...address(device.i2c_address, device.name)));
      else throw new Error(`Missing or invalid ${device.name} sensor model`);
      continue;
    }
    const relay = required(device.relay, `${device.name} relay`);
    switch(device.device_type)
    {
      case "fan": plan.commands.push(formatCommand("environment.addFan", number, protocolId(zone.id, "Zone"), bus, expander, relay)); break;
      case "humidifier": plan.commands.push(formatCommand("environment.addHumidifier", number, protocolId(zone.id, "Zone"), bus, expander, relay)); break;
      case "light": plan.commands.push(formatCommand("environment.addLight", number, protocolId(zone.id, "Zone"), bus, expander, relay)); break;
      case "heater":
        if(device.heater_stage_count !== 1 && device.heater_stage_count !== 2)
          throw new Error(`Missing or invalid ${device.name} heater stage count`);
        plan.commands.push(formatCommand("environment.addHeater", number, device.heater_stage_count, protocolId(zone.id, "Zone"), bus, expander, relay,
          device.heater_stage_count === 1 ? 0 : required(device.stage2_serial_bus, `${device.name} stage-2 serial bus`),
          device.heater_stage_count === 1 ? 0 : required(device.stage2_expander_board, `${device.name} stage-2 expander`),
          device.heater_stage_count === 1 ? 0 : required(device.stage2_relay, `${device.name} stage-2 relay`)));
        break;
    }
  }
  return plan;
}

/** Plans environmental hardware only; settings, schedules and transmission are separate. */
export async function loadEnvironmentHardware(pool: pg.Pool, boardId: string): Promise<EnvironmentHardwarePlan>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transaction = true;
    const plan = await planEnvironmentHardware(client, boardId);
    await client.query("COMMIT");
    transaction = false;
    return plan;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[environment hardware] rollback failed:", error);
      }
    }
    client.release(discard);
  }
}

/** Plans hardware, settings, and schedules from one database snapshot. */
export async function loadEnvironmentConfiguration(
  pool: pg.Pool, boardId: string, location: SunTimesSettings | null, now: Date,
): Promise<EnvironmentConfiguration>
{
  if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transaction = true;
    const plan = await planEnvironmentConfiguration(client, boardId, location, now);
    await client.query("COMMIT");
    transaction = false;
    return plan;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[environment configuration] rollback failed:", error);
      }
    }
    client.release(discard);
  }
}

export async function planEnvironmentConfiguration(
  client: pg.PoolClient, boardId: string, location: SunTimesSettings | null, now: Date,
): Promise<EnvironmentConfiguration>
{
  const hardware = await planEnvironmentHardware(client, boardId);
  const { rows } = await client.query<ZoneSettingsRow>(`
    SELECT z.id::text AS id, z.zone_number, z.day_cool_on, z.day_cool_off, z.night_cool_on, z.night_cool_off,
      z.day_heat_on, z.day_heat_off, z.night_heat_on, z.night_heat_off,
      z.stage2_temperature_differential, z.stage2_delay_seconds, z.day_humidity_target,
      z.night_humidity_target, z.light_threshold, z.light_interval_ms::float8 AS light_interval_ms,
      z.climate_interval_ms::float8 AS climate_interval_ms, z.automatic_cooling, z.automatic_heating,
      z.automatic_humidity, z.automatic_lighting,
      (SELECT count(*)::int FROM zone_schedules s WHERE s.zone_id = z.id) AS schedule_count
    FROM zones z WHERE z.board_id = $1 AND z.deleted_at IS NULL ORDER BY z.zone_number
  `, [boardId]);
  const commands = [...hardware.commands];
  const controls: string[] = [];
  for(const zone of rows)
  {
    const number = zone.zone_number;
    const zoneId = protocolId(zone.id, "Zone");
    const value = (item: number | null, name: string): number => {
      if(item === null || !Number.isFinite(item)) throw new Error(`Missing or invalid ${name} for zone ${number}`);
      return item;
    };
    const enabled = (item: boolean | null, name: string): boolean => {
      if(typeof item !== "boolean") throw new Error(`Missing ${name} for zone ${number}`);
      return item;
    };
    const dayCoolOn = value(zone.day_cool_on, "day cool-on");
    const dayCoolOff = value(zone.day_cool_off, "day cool-off");
    const nightCoolOn = value(zone.night_cool_on, "night cool-on");
    const nightCoolOff = value(zone.night_cool_off, "night cool-off");
    const dayHeatOn = value(zone.day_heat_on, "day heat-on");
    const dayHeatOff = value(zone.day_heat_off, "day heat-off");
    const nightHeatOn = value(zone.night_heat_on, "night heat-on");
    const nightHeatOff = value(zone.night_heat_off, "night heat-off");
    if(dayCoolOn <= dayCoolOff || nightCoolOn <= nightCoolOff ||
      dayHeatOn >= dayHeatOff || nightHeatOn >= nightHeatOff)
      throw new Error(`Invalid heating or cooling temperatures for zone ${number}`);
    if(zone.schedule_count !== 3) throw new Error(`Incomplete schedules for zone ${number}`);
    commands.push(
      formatCommand("environment.coolingTemperatures", zoneId, dayCoolOn, dayCoolOff, nightCoolOn, nightCoolOff),
      formatCommand("environment.heatingTemperatures", zoneId, dayHeatOn, dayHeatOff, nightHeatOn, nightHeatOff,
        value(zone.stage2_temperature_differential, "stage-2 temperature differential"),
        value(zone.stage2_delay_seconds, "stage-2 delay")),
      formatCommand("environment.humidityTargets", zoneId, value(zone.day_humidity_target, "day humidity target"),
        value(zone.night_humidity_target, "night humidity target")),
      formatCommand("environment.lightThreshold", zoneId, value(zone.light_threshold, "light threshold")),
      formatCommand("environment.lightInterval", zoneId, value(zone.light_interval_ms, "light interval")),
      formatCommand("environment.climateInterval", zoneId, value(zone.climate_interval_ms, "climate interval")),
    );
    controls.push(
      formatCommand("environment.autoCooling", zoneId, enabled(zone.automatic_cooling, "automatic cooling")),
      formatCommand("environment.autoHeating", zoneId, enabled(zone.automatic_heating, "automatic heating")),
      formatCommand("environment.autoHumidity", zoneId, enabled(zone.automatic_humidity, "automatic humidity")),
      formatCommand("environment.autoLighting", zoneId, enabled(zone.automatic_lighting, "automatic lighting")),
    );
  }
  const schedules = await planBoardSchedules(client, boardId, location, now, "initialization");
  if(schedules.commands.length !== rows.length * 3)
    throw new Error(`Environmental board ${boardId} has schedules without usable sunrise and sunset`);
  commands.push(...schedules.commands, ...controls);
  return { commands, hardwareNotices: hardware.notices, scheduleNotices: schedules.notices,
    zoneIdentities: hardware.zoneIdentities };
}
