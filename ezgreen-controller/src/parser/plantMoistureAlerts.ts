import type pg from "pg";

type Queryable = Pick<pg.Pool, "query">;
const invalidRanges = new Set<string>();

/** Call with the plant moisture advisory lock held in the reading transaction. */
export async function checkPlantMoistureAlert(database: Queryable, plantId: string, refreshRange = false): Promise<boolean>
{
  const plant = await database.query<{ moisture_low: number | null; moisture_high: number | null }>(`
    SELECT moisture_low, moisture_high FROM plants WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
  `, [plantId]);
  const range = plant.rows[0];
  if(!range || range.moisture_low === null || range.moisture_high === null) return false;
  if(!Number.isFinite(range.moisture_low) || !Number.isFinite(range.moisture_high) ||
    range.moisture_low < 0 || range.moisture_high > 100 || range.moisture_low >= range.moisture_high)
  {
    if(!invalidRanges.has(plantId))
    {
      console.warn(`[alerts] plant ${plantId} has an invalid desired moisture range`);
      invalidRanges.add(plantId);
    }
    return false;
  }
  invalidRanges.delete(plantId);
  const latest = await database.query<{ percent: number | null }>(`
    SELECT moisture_percent AS percent FROM plant_moisture
    WHERE plant_id = $1::bigint ORDER BY received_at DESC, id DESC LIMIT 1
  `, [plantId]);
  const percent = latest.rows[0]?.percent;
  if(percent === null || percent === undefined) return false;
  if(!Number.isFinite(percent)) throw new Error("Invalid plant moisture percentage");
  const opened = await database.query(`
    INSERT INTO alerts (kind, category, message, plant_id, moisture_range_plant_id, reading_value, range_low, range_high,
      moisture_verified)
    SELECT 'moisture_range', 'plants',
      format('Plant %s: moisture %s%% is outside the desired range %s%% to %s%%',
        p.name, $2::real, p.moisture_low, p.moisture_high),
      p.id, p.id, $2::real, p.moisture_low, p.moisture_high, true
    FROM plants p WHERE p.id = $1::bigint AND p.deleted_at IS NULL
      AND ($2::real < p.moisture_low OR $2::real > p.moisture_high)
    ON CONFLICT (moisture_range_plant_id)
      WHERE moisture_range_plant_id IS NOT NULL AND closed_at IS NULL DO NOTHING
  `, [plantId, percent]);
  const closed = await database.query(`
    UPDATE alerts SET closed_at = now(), closing_reason = 'in_range'
    FROM plants p WHERE p.id = $1::bigint AND p.deleted_at IS NULL
      AND $2::real >= p.moisture_low AND $2::real <= p.moisture_high
      AND alerts.moisture_range_plant_id = p.id AND alerts.closed_at IS NULL
  `, [plantId, percent]);
  const updated = refreshRange ? await database.query(`
    UPDATE alerts SET message = format('Plant %s: moisture %s%% is outside the desired range %s%% to %s%%',
      p.name, $2::real, p.moisture_low, p.moisture_high),
      reading_value = $2::real, range_low = p.moisture_low, range_high = p.moisture_high, moisture_verified = true
    FROM plants p WHERE p.id = $1::bigint AND p.deleted_at IS NULL
      AND ($2::real < p.moisture_low OR $2::real > p.moisture_high)
      AND alerts.moisture_range_plant_id = p.id AND alerts.closed_at IS NULL AND alerts.moisture_verified
  `, [plantId, percent]) : null;
  return Boolean(opened.rowCount) || Boolean(closed.rowCount) || Boolean(updated?.rowCount);
}
