import type pg from "pg";

interface PlantMoistureChange
{
  board: string;
  at: string;
  item: { plant: number; value: number; wateringAttempt: number; timestamp: number };
}

interface WaterLevelChange
{
  board: string;
  at: string;
  item: { sensor: number; value: number; timestamp: number };
}

const environmentReadings = {
  temperature: { table: "temperature", source: "sensor", other: "zone", dashboard: false },
  humidity: { table: "humidity", source: "sensor", other: "zone", dashboard: false },
  light: { table: "luminosity", source: "sensor", other: "zone", dashboard: false },
  zoneTemperature: { table: "temperature", source: "zone", other: "sensor", dashboard: true },
  zoneHumidity: { table: "humidity", source: "zone", other: "sensor", dashboard: true },
  zoneLight: { table: "luminosity", source: "zone", other: "sensor", dashboard: false },
} as const;

type EnvironmentKind = keyof typeof environmentReadings;

interface EnvironmentReadingChange
{
  kind: EnvironmentKind;
  board: string;
  at: string;
  source: number;
  value: number;
  timestamp: number;
}

export function isEnvironmentReadingKind(value: unknown): value is EnvironmentKind
{
  return typeof value === "string" && Object.hasOwn(environmentReadings, value);
}

function int32(value: unknown): value is number
{
  return typeof value === "number" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

function positiveId(value: unknown): value is number
{
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

export function waterLevelChange(value: unknown): WaterLevelChange | null
{
  if(!record(value) || value.kind !== "waterLevel" || typeof value.board !== "string" || value.board.includes("\0") ||
    typeof value.at !== "string" || typeof value.key !== "string" || !record(value.item)) return null;
  const item = value.item;
  if(item.kind !== "waterLevel" || !positiveId(item.sensor) ||
    typeof item.value !== "number" || !Number.isFinite(item.value) || Math.abs(item.value) > Number.MAX_SAFE_INTEGER / 100 ||
    typeof item.timestamp !== "number" || !Number.isSafeInteger(item.timestamp) ||
    value.key !== `waterLevel:${item.sensor}` ||
    Object.keys(item).some((key) => !["kind", "sensor", "value", "timestamp"].includes(key))) return null;
  return { board: value.board, at: value.at, item: { sensor: item.sensor, value: item.value, timestamp: item.timestamp } };
}

export async function storedWaterLevel(pool: pg.Pool, event: WaterLevelChange): Promise<boolean>
{
  const result = await pool.query<{ stored: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM water_level_readings r JOIN boards b ON b.id = r.board_id
      WHERE b.name = $1 AND b.deleted_at IS NULL AND r.sensor_number = $2 AND r.value = $3::real
        AND r.device_time = $4::bigint AND r.received_at = $5::timestamptz
    ) AS stored
  `, [event.board, event.item.sensor, event.item.value, event.item.timestamp, event.at]);
  return result.rows[0]?.stored === true;
}

function record(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function plantMoistureChange(value: unknown): PlantMoistureChange | null
{
  if(!value || typeof value !== "object" || !("board" in value) || typeof value.board !== "string" || value.board.includes("\0") ||
    !("at" in value) || typeof value.at !== "string" || !("key" in value) ||
    !("item" in value) || !record(value.item)) return null;
  const item = value.item;
  if(!("kind" in item) || item.kind !== "plantMoisture" || !("plant" in item) ||
    typeof item.plant !== "number" || !Number.isSafeInteger(item.plant) || item.plant <= 0 ||
    !("value" in item) || typeof item.value !== "number" || !Number.isFinite(item.value) ||
    Math.abs(item.value) > Number.MAX_SAFE_INTEGER / 100 ||
    !("wateringAttempt" in item) || !int32(item.wateringAttempt) ||
    !("timestamp" in item) || typeof item.timestamp !== "number" || !Number.isSafeInteger(item.timestamp) ||
    value.key !== `plantMoisture:${item.plant}` ||
    Object.keys(item).some((key) => !["kind", "plant", "value", "wateringAttempt", "timestamp"].includes(key))) return null;
  return { board: value.board, at: value.at, item: {
    plant: item.plant, value: item.value, wateringAttempt: item.wateringAttempt, timestamp: item.timestamp,
  } };
}

export async function storedPlantMoisture(pool: pg.Pool, event: PlantMoistureChange): Promise<{ stored: boolean; plantId: string | null }>
{
  const item = event.item;
  const result = await pool.query<{ stored: boolean; plantId: string | null }>(`
    SELECT count(*) > 0 AS stored,
      CASE WHEN count(DISTINCT plant_id) = 1 AND count(*) FILTER (WHERE plant_id IS NULL) = 0
        THEN min(plant_id)::text END AS "plantId"
    FROM plant_moisture
    WHERE device = $1 AND sensor_id = $2::bigint AND value = $3::real AND watering_attempt = $4
      AND device_time = $5::bigint AND received_at = $6::timestamptz
  `, [event.board, item.plant, item.value, item.wateringAttempt, item.timestamp, event.at]);
  if(!result.rows[0]) throw new Error("Missing plant moisture verification result");
  return result.rows[0];
}

export function environmentReadingChange(value: unknown): EnvironmentReadingChange | null
{
  if(!value || typeof value !== "object" || !("kind" in value) || !isEnvironmentReadingKind(value.kind) ||
    !("board" in value) || typeof value.board !== "string" || value.board.includes("\0") ||
    !("at" in value) || typeof value.at !== "string" || !("key" in value) ||
    !("item" in value) || !record(value.item)) return null;
  const item = value.item;
  const field = environmentReadings[value.kind].source;
  if(!("kind" in item) || item.kind !== value.kind || !(field in item) || !positiveId(item[field]) ||
    !("value" in item) || typeof item.value !== "number" || !Number.isFinite(item.value) ||
    Math.abs(item.value) > Number.MAX_SAFE_INTEGER / 100 ||
    !("timestamp" in item) || typeof item.timestamp !== "number" || !Number.isSafeInteger(item.timestamp) ||
    value.key !== `${value.kind}:${item[field]}` ||
    Object.keys(item).some((key) => !["kind", field, "value", "timestamp"].includes(key))) return null;
  return { kind: value.kind, board: value.board, at: value.at, source: item[field], value: item.value, timestamp: item.timestamp };
}

export async function storedEnvironmentReading(pool: pg.Pool, event: EnvironmentReadingChange): Promise<boolean>
{
  const { table, source, other } = environmentReadings[event.kind];
  const result = await pool.query<{ stored: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM ${table}
      WHERE device = $1 AND ${source} = $2 AND ${other} IS NULL AND value = $3::real
        AND device_time = $4::bigint AND received_at = $5::timestamptz
    ) AS stored
  `, [event.board, event.source, event.value, event.timestamp, event.at]);
  return result.rows[0]?.stored === true;
}

export function environmentReadingTopics(event: EnvironmentReadingChange): string[]
{
  return environmentReadings[event.kind].dashboard ? ["environment", "dashboard"] : ["environment"];
}

type StateKind = "zoneFan" | "zoneHeat" | "zoneHumidifier" | "zoneLightState" | "windowState" | "windowAutomatic";

type StateChange =
  | { kind: "zoneFan" | "zoneHeat" | "zoneHumidifier" | "zoneLightState"; board: string; at: string; zone: number;
      state: "on" | "off"; stage: number | null; timestamp: number }
  | { kind: "windowState"; board: string; at: string; position: "front" | "side" | "top";
      state: "open" | "closed"; timestamp: number }
  | { kind: "windowAutomatic"; board: string; at: string; states: boolean[] };

export function isStateKind(value: unknown): value is StateKind
{
  return value === "zoneFan" || value === "zoneHeat" || value === "zoneHumidifier" || value === "zoneLightState" ||
    value === "windowState" || value === "windowAutomatic";
}

export function stateChange(value: unknown): StateChange | null
{
  if(!record(value) || !isStateKind(value.kind) || typeof value.board !== "string" || value.board.includes("\0") ||
    typeof value.at !== "string" || !record(value.item)) return null;
  const item = value.item;
  if(item.kind !== value.kind) return null;
  const base = { board: value.board, at: value.at };
  if(value.kind === "zoneFan" || value.kind === "zoneHeat" || value.kind === "zoneHumidifier" ||
    value.kind === "zoneLightState")
  {
    if(typeof item.timestamp !== "number" || !Number.isSafeInteger(item.timestamp) ||
      !positiveId(item.zone) || (item.state !== "on" && item.state !== "off") ||
      value.key !== `${value.kind}:${item.zone}` ||
      Object.keys(item).some((key) => !["kind", "zone", "state", "stage", "timestamp"].includes(key))) return null;
    const stateBase = { ...base, timestamp: item.timestamp };
    if(value.kind === "zoneHeat")
    {
      if(item.state === "off")
        return item.stage === null ? { ...stateBase, kind: value.kind, zone: item.zone, state: item.state, stage: null } : null;
      if(item.stage !== 1 && item.stage !== 2) return null;
      return { ...stateBase, kind: value.kind, zone: item.zone, state: item.state, stage: item.stage };
    }
    if("stage" in item) return null;
    return { ...stateBase, kind: value.kind, zone: item.zone, state: item.state, stage: null };
  }
  if(value.kind === "windowState")
  {
    if(typeof item.timestamp !== "number" || !Number.isSafeInteger(item.timestamp)) return null;
    if((item.position !== "front" && item.position !== "side" && item.position !== "top") ||
      (item.state !== "open" && item.state !== "closed") || value.key !== `windowState:${item.position}` ||
      Object.keys(item).some((key) => !["kind", "position", "state", "timestamp"].includes(key))) return null;
    return { ...base, kind: value.kind, position: item.position, state: item.state, timestamp: item.timestamp };
  }
  const fields = ["frontOpen", "frontClose", "sideOpen", "sideClose", "topOpen", "topClose"] as const;
  if(value.key !== "windowAutomatic" || !fields.every((field) => typeof item[field] === "boolean") ||
    Object.keys(item).some((key) => !["kind", ...fields].includes(key))) return null;
  return { ...base, kind: value.kind, states: fields.map((field) => item[field] === true) };
}

export async function storedStateChange(pool: pg.Pool, event: StateChange): Promise<boolean>
{
  let sql: string;
  let parameters: unknown[];
  if(event.kind === "windowState")
  {
    sql = `SELECT 1 FROM window_position_readings r JOIN boards b ON b.id = r.board_id
      WHERE b.name = $1 AND b.deleted_at IS NULL AND r.position = $2 AND r.state = $3
        AND r.device_time = $4::bigint AND r.received_at = $5::timestamptz`;
    parameters = [event.board, event.position, event.state, event.timestamp, event.at];
  }
  else if(event.kind === "windowAutomatic")
  {
    sql = `SELECT 1 FROM window_automatic_readings r JOIN boards b ON b.id = r.board_id
      WHERE b.name = $1 AND b.deleted_at IS NULL
        AND r.front_open = $2 AND r.front_close = $3 AND r.side_open = $4
        AND r.side_close = $5 AND r.top_open = $6 AND r.top_close = $7
        AND r.device_time IS NULL AND r.received_at = $8::timestamptz`;
    parameters = [event.board, ...event.states, event.at];
  }
  else
  {
    const equipment = {
      zoneFan: "fan", zoneHeat: "heater", zoneHumidifier: "humidifier", zoneLightState: "light",
    }[event.kind];
    sql = `SELECT 1 FROM equipment_state_readings r JOIN boards b ON b.id = r.board_id
      WHERE b.name = $1 AND b.deleted_at IS NULL AND r.zone_number = $2 AND r.equipment = $3
        AND r.state = $4 AND r.stage IS NOT DISTINCT FROM $5::integer
        AND r.device_time = $6::bigint AND r.received_at = $7::timestamptz`;
    parameters = [event.board, event.zone, equipment, event.state, event.stage, event.timestamp, event.at];
  }
  const result = await pool.query<{ stored: boolean }>(`SELECT EXISTS (${sql}) AS stored`, parameters);
  return result.rows[0]?.stored === true;
}
