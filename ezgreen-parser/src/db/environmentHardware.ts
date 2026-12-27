import type pg from "pg";
import { formatCommand } from "../serial/commands.js";

interface DeviceRow
{
  id: string;
  name: string;
  device_type: string;
  board_id: string | null;
  assigned_zone_id: string | null;
  device_number: number | null;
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
}

function required(value: number | null, description: string): number
{
  if(value === null || !Number.isSafeInteger(value) || value < 0) throw new Error(`Missing or invalid ${description}`);
  return value;
}

function address(value: string | null, device: string): [string, string]
{
  const match = value?.match(/^(?:0x)?([0-9a-f])([0-9a-f])$/i);
  if(!match) throw new Error(`Missing or invalid ${device} I2C address`);
  return [match[1], match[2]];
}

/** Plans environmental hardware only; settings, schedules and transmission are separate. */
export async function loadEnvironmentHardware(pool: pg.Pool, boardId: string): Promise<EnvironmentHardwarePlan>
{
  if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transaction = true;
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
      "SELECT id, zone_number FROM zones WHERE board_id = $1 AND deleted_at IS NULL ORDER BY zone_number", [boardId],
    );
    const devices = await client.query<DeviceRow>(`
      SELECT id, name, device_type, board_id, assigned_zone_id, device_number, serial_bus, expander_board,
        port, relay, sensor_model, i2c_address, heater_stage_count, stage2_serial_bus, stage2_expander_board,
        stage2_relay, enabled
      FROM devices WHERE deleted_at IS NULL AND (
        board_id = $1 OR assigned_zone_id IN (SELECT id FROM zones WHERE board_id = $1 AND deleted_at IS NULL)
      ) ORDER BY id
    `, [boardId]);
    const plan: EnvironmentHardwarePlan = { commands: [], notices: [] };
    for(const expander of expanders.rows)
      plan.commands.push(formatCommand("environment.relayExpanders", expander.serial_bus, expander.expander_board, expander.relay_count));
    for(const zone of zones.rows) plan.commands.push(formatCommand("environment.addZone", zone.zone_number));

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
      if(device.device_type === "heater" && device.heater_stage_count === 1)
      {
        plan.notices.push({ device: device.name, message: "One-stage heater fields require firmware confirmation; not configured" });
        continue;
      }
      const number = required(device.device_number, `${device.name} number`);
      const key = `${device.device_type}:${number}`;
      if(numbered.has(key)) throw new Error(`Duplicate ${device.device_type} number ${number}`);
      numbered.add(key);
      const bus = required(device.serial_bus, `${device.name} serial bus`);
      const expander = required(device.expander_board, `${device.name} expander`);
      if(device.device_type === "humidity_temperature_sensor" || device.device_type === "luminosity_sensor")
      {
        const port = required(device.port, `${device.name} port`);
        if(device.device_type === "luminosity_sensor")
          plan.commands.push(formatCommand("environment.addLuminositySensor", number, zone.zone_number, bus, expander, port, ...address(device.i2c_address, device.name)));
        else if(device.sensor_model === "dht22")
          plan.commands.push(formatCommand("environment.addDht22", number, zone.zone_number, bus, expander, port));
        else if(device.sensor_model === "cht832x")
          plan.commands.push(formatCommand("environment.addCht832x", number, zone.zone_number, bus, expander, port, ...address(device.i2c_address, device.name)));
        else if(device.sensor_model === "sht45")
          plan.commands.push(formatCommand("environment.addSht45", number, zone.zone_number, bus, expander, port, ...address(device.i2c_address, device.name)));
        else throw new Error(`Missing or invalid ${device.name} sensor model`);
        continue;
      }
      const relay = required(device.relay, `${device.name} relay`);
      switch(device.device_type)
      {
        case "fan": plan.commands.push(formatCommand("environment.addFan", number, zone.zone_number, bus, expander, relay)); break;
        case "humidifier": plan.commands.push(formatCommand("environment.addHumidifier", number, zone.zone_number, bus, expander, relay)); break;
        case "light": plan.commands.push(formatCommand("environment.addLight", number, zone.zone_number, bus, expander, relay)); break;
        case "heater":
          if(device.heater_stage_count !== 2) throw new Error(`Missing or invalid ${device.name} heater stage count`);
          plan.commands.push(formatCommand("environment.addHeater", number, 2, zone.zone_number, bus, expander, relay,
            required(device.stage2_serial_bus, `${device.name} stage-2 serial bus`),
            required(device.stage2_expander_board, `${device.name} stage-2 expander`),
            required(device.stage2_relay, `${device.name} stage-2 relay`)));
          break;
      }
    }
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
