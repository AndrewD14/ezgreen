import type pg from "pg";

interface PlantMoistureChange
{
  board: string;
  at: string;
  item: { plant: number; value: number; wateringAttempt: number; timestamp: number };
}

function int32(value: unknown): value is number
{
  return typeof value === "number" && Number.isInteger(value) && value >= -2147483648 && value <= 2147483647;
}

export function plantMoistureChange(value: unknown): PlantMoistureChange | null
{
  if(!value || typeof value !== "object" || !("board" in value) || typeof value.board !== "string" || value.board.includes("\0") ||
    !("at" in value) || typeof value.at !== "string" || !("key" in value) ||
    !("item" in value) || !value.item || typeof value.item !== "object" || Array.isArray(value.item)) return null;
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
