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
}

interface DeviceRow
{
  name: string;
  device_type: string;
  board_id: string | null;
  serial_bus: number | null;
  expander_board: number | null;
  port: number | null;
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
      SELECT id, device, plant, moisture_low, moisture_high
      FROM plants WHERE board_id = $1 AND deleted_at IS NULL ORDER BY plant
    `, [boardId]);
    const devices = await client.query<DeviceRow>(`
      SELECT name, device_type, board_id, serial_bus, expander_board, port,
             calibration_low, calibration_high, assigned_plant_id, enabled
      FROM devices
      WHERE deleted_at IS NULL AND device_type = 'moisture_sensor' AND (
        board_id = $1 OR assigned_plant_id IN (SELECT id FROM plants WHERE board_id = $1 AND deleted_at IS NULL)
      )
      ORDER BY id
    `, [boardId]);
    const waterSensors = await client.query<{
      name: string; device_number: number | null; serial_bus: number | null; expander_board: number | null; port: number | null;
    }>(`
      SELECT name, device_number, serial_bus, expander_board, port FROM devices
      WHERE board_id = $1 AND device_type = 'water_level_sensor' AND enabled AND deleted_at IS NULL
      ORDER BY id
    `, [boardId]);
    const pumps = await client.query<{
      name: string; device_number: number | null; serial_bus: number | null; expander_board: number | null; relay: number | null;
    }>(`
      SELECT name, device_number, serial_bus, expander_board, relay FROM devices
      WHERE board_id = $1 AND device_type = 'water_pump' AND enabled AND deleted_at IS NULL
      ORDER BY id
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
    const sensorNumbers = new Set<number>();
    for(const sensor of waterSensors.rows)
    {
      const number = required(sensor.device_number, `${sensor.name} sensor number`);
      if(sensorNumbers.has(number)) throw new Error(`Duplicate water-level sensor number ${number} on board ${board.name}`);
      sensorNumbers.add(number);
      plan.commands.push(formatCommand("plant.addWaterLevelSensor", number,
        required(sensor.serial_bus, `${sensor.name} serial bus`), required(sensor.expander_board, `${sensor.name} expander`),
        required(sensor.port, `${sensor.name} port`)));
    }
    const pumpNumbers = new Set<number>();
    for(const pump of pumps.rows)
    {
      const number = required(pump.device_number, `${pump.name} pump number`);
      if(pumpNumbers.has(number)) throw new Error(`Duplicate water-pump number ${number} on board ${board.name}`);
      pumpNumbers.add(number);
      plan.commands.push(formatCommand("plant.addPump", number,
        required(pump.serial_bus, `${pump.name} serial bus`), required(pump.expander_board, `${pump.name} expander`),
        required(pump.relay, `${pump.name} relay`)));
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
