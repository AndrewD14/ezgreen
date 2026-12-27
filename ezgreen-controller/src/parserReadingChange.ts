import type pg from "pg";

interface PlantMoistureChange
{
  board: string;
  at: string;
  item: { plant: number; value: number; wateringAttempt: number; timestamp: number };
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
  if(!("kind" in item) || item.kind !== "plantMoisture" || !("plant" in item) || !int32(item.plant) ||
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

export async function storedPlantMoisture(pool: pg.Pool, event: PlantMoistureChange): Promise<boolean>
{
  const item = event.item;
  const result = await pool.query<{ stored: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM plant_moisture
      WHERE device = $1 AND plant = $2 AND value = $3::real AND watering_attempt = $4
        AND device_time = $5::bigint AND received_at = $6::timestamptz
    ) AS stored
  `, [event.board, item.plant, item.value, item.wateringAttempt, item.timestamp, event.at]);
  return result.rows[0]?.stored === true;
}

export function environmentReadingChange(value: unknown): EnvironmentReadingChange | null
{
  if(!value || typeof value !== "object" || !("kind" in value) || !isEnvironmentReadingKind(value.kind) ||
    !("board" in value) || typeof value.board !== "string" || value.board.includes("\0") ||
    !("at" in value) || typeof value.at !== "string" || !("key" in value) ||
    !("item" in value) || !record(value.item)) return null;
  const item = value.item;
  const field = environmentReadings[value.kind].source;
  if(!("kind" in item) || item.kind !== value.kind || !(field in item) || !int32(item[field]) ||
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
