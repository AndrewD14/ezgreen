import type pg from "pg";
import { formatCommand } from "ezgreen-parser/protocol";

interface BoardRow
{
  name: string;
  board_type: string;
  enabled: boolean;
  maintenance_disabled: boolean;
  deleted_at: Date | null;
  plant_read_interval_seconds: number | null;
}

interface PlantRow
{
  id: string;
  device: string;
  plant: number;
  moisture_low: number | null;
  moisture_high: number | null;
  watering_enabled: boolean;
  pot_size: number | null;
  plant_type: number | null;
}

interface DeviceRow
{
  id: string;
  name: string;
  device_type: string;
  board_id: string | null;
  device_number: number | null;
  serial_bus: number | null;
  expander_board: number | null;
  port: number | null;
  relay: number | null;
  calibration_low: number | null;
  calibration_high: number | null;
  assigned_plant_id: string | null;
  enabled: boolean;
}

export interface PlantConfiguration
{
  commands: string[];
  notices: { plant: number; message: string }[];
  moistureIdentities: { plant: number; plantId: string }[];
}

function required(value: number | null, description: string): number
{
  if(value === null || !Number.isFinite(value)) throw new Error(`Missing or invalid ${description}`);
  return value;
}

/** Loads one complete plant-board configuration snapshot without writing to a board. */
export async function loadPlantConfiguration(pool: pg.Pool, boardId: string): Promise<PlantConfiguration>
{
  if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
  const client = await pool.connect();
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const board = (await client.query<BoardRow>(
      "SELECT name, board_type, enabled, maintenance_disabled, deleted_at, plant_read_interval_seconds FROM boards WHERE id = $1",
      [boardId],
    )).rows[0];

    if(!board || board.board_type !== "plant" || !board.enabled || board.maintenance_disabled || board.deleted_at)
    {
      throw new Error(`Plant board ${boardId} is unavailable`);
    }

    const expanders = await client.query<{ serial_bus: number; expander_board: number; relay_count: number }>(
      "SELECT serial_bus, expander_board, relay_count FROM board_relay_expanders WHERE board_id = $1 ORDER BY serial_bus, expander_board",
      [boardId],
    );
    const plants = await client.query<PlantRow>(`
      SELECT id, device, plant, moisture_low, moisture_high, watering_enabled, pot_size, plant_type
      FROM plants WHERE board_id = $1 AND deleted_at IS NULL ORDER BY plant
    `, [boardId]);
    const devices = await client.query<DeviceRow>(`
      SELECT id, name, device_type, board_id, device_number, serial_bus, expander_board, port, relay,
             calibration_low, calibration_high, assigned_plant_id, enabled
      FROM devices
      WHERE deleted_at IS NULL AND (
        board_id = $1 OR assigned_plant_id IN (SELECT id FROM plants WHERE board_id = $1 AND deleted_at IS NULL)
        OR id IN (
          SELECT pw.pump_device_id FROM plant_water_pumps pw JOIN plants p ON p.id = pw.plant_id
          WHERE p.board_id = $1 AND p.deleted_at IS NULL AND pw.deleted_at IS NULL
        )
      )
      ORDER BY id
    `, [boardId]);
    const pumps = await client.query<{ plant_id: string; pump_device_id: string }>(`
      SELECT pw.plant_id, pw.pump_device_id FROM plant_water_pumps pw
      JOIN plants p ON p.id = pw.plant_id
      WHERE p.board_id = $1 AND p.deleted_at IS NULL AND pw.deleted_at IS NULL
    `, [boardId]);
    const plan: PlantConfiguration = { commands: [], notices: [], moistureIdentities: [] };

    for(const expander of expanders.rows)
    {
      plan.commands.push(formatCommand("plant.relayExpanders", expander.serial_bus, expander.expander_board, expander.relay_count));
    }
    if(board.plant_read_interval_seconds !== null)
    {
      plan.commands.push(formatCommand("plant.interval", board.plant_read_interval_seconds));
    }
    const numberedDevices = new Set<string>();
    for(const device of devices.rows)
    {
      if(device.board_id !== boardId || !device.enabled) continue;
      if(device.device_type !== "water_level_sensor" && device.device_type !== "water_pump") continue;
      const number = required(device.device_number, `${device.name} number`);
      const key = `${device.device_type}:${number}`;
      if(numberedDevices.has(key)) throw new Error(`Duplicate ${device.device_type} number ${number}`);
      numberedDevices.add(key);
      if(device.device_type === "water_level_sensor")
      {
        plan.commands.push(formatCommand("plant.addWaterLevelSensor", number,
          required(device.serial_bus, `${device.name} serial bus`), required(device.expander_board, `${device.name} expander`),
          required(device.port, `${device.name} port`)));
      }
      else
      {
        plan.commands.push(formatCommand("plant.addPump", number,
          required(device.serial_bus, `${device.name} serial bus`), required(device.expander_board, `${device.name} expander`),
          required(device.relay, `${device.name} relay`)));
      }
    }
    for(const plant of plants.rows)
    {
      if(plant.device !== board.name) throw new Error(`Plant ${plant.plant} board name does not match its registry board`);
      const sensor = devices.rows.find((device) => device.device_type === "moisture_sensor" && device.assigned_plant_id === plant.id);

      if(!sensor || !sensor.enabled || sensor.board_id !== boardId)
      {
        plan.notices.push({ plant: plant.plant, message: "No enabled moisture sensor on this board; plant was not configured" });
        continue;
      }
      plan.commands.push(formatCommand("plant.addPlant", plant.plant,
        required(sensor.serial_bus, `${sensor.name} serial bus`), required(sensor.expander_board, `${sensor.name} expander`),
        required(sensor.port, `${sensor.name} port`), required(sensor.calibration_low, `${sensor.name} dry calibration`),
        required(sensor.calibration_high, `${sensor.name} wet calibration`), required(plant.moisture_low, `plant ${plant.plant} low moisture`),
        required(plant.moisture_high, `plant ${plant.plant} high moisture`)));
      plan.moistureIdentities.push({ plant: plant.plant, plantId: plant.id });
      plan.commands.push(formatCommand("plant.watering", plant.plant, plant.watering_enabled));

      const valve = devices.rows.find((device) => device.device_type === "valve" && device.assigned_plant_id === plant.id);
      const assignment = pumps.rows.find((row) => row.plant_id === plant.id);
      const pump = devices.rows.find((device) => device.id === assignment?.pump_device_id);

      if(valve || assignment)
      {
        if(!valve || !valve.enabled || valve.board_id !== boardId || !pump || !pump.enabled ||
          pump.device_type !== "water_pump" || pump.board_id !== boardId)
        {
          plan.notices.push({ plant: plant.plant, message: "Valve or assigned pump is unavailable; watering hardware was not configured" });
          continue;
        }
        plan.commands.push(formatCommand("plant.valve", plant.plant,
          required(plant.pot_size, `plant ${plant.plant} pot size`), required(plant.plant_type, `plant ${plant.plant} type`),
          required(valve.expander_board, `${valve.name} expander`), required(valve.relay, `${valve.name} relay`),
          required(pump.device_number, `${pump.name} number`)));
      }
    }
    await client.query("COMMIT");
    return plan;
  }
  catch(error)
  {
    try { await client.query("ROLLBACK"); }
    catch(rollbackError) { console.error("[plant configuration] rollback failed:", rollbackError); }
    throw error;
  }
  finally
  {
    client.release();
  }
}
