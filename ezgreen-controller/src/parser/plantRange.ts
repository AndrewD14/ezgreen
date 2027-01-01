import type pg from "pg";
import { lockAlarmReading } from "./readingAlarms.ts";
import { checkPlantMoistureAlert } from "./plantMoistureAlerts.ts";

export class PlantAssignmentChanged extends Error {}

export async function savePlantMoistureRange(
  pool: pg.Pool, plantId: string, boardId: string | null, low: number, high: number,
): Promise<{ low: number; high: number; alertChanged: boolean }>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    await lockAlarmReading(client, { measurement: "moisture", resource: "plant", id: plantId });
    const updated = await client.query<{ low: number; high: number }>(`
      UPDATE plants SET moisture_low = $3, moisture_high = $4, updated_at = now()
      WHERE id = $1::bigint AND deleted_at IS NULL AND board_id IS NOT DISTINCT FROM $2::bigint
      RETURNING moisture_low AS low, moisture_high AS high
    `, [plantId, boardId, low, high]);
    const row = updated.rows[0];
    if(!row) throw new PlantAssignmentChanged("Plant or board assignment changed");
    const alertChanged = await checkPlantMoistureAlert(client, plantId, true);
    await client.query("COMMIT");
    transaction = false;
    return { ...row, alertChanged };
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[plant range] rollback failed:", error instanceof Error ? error.message : error);
      }
    }
    client.release(discard);
  }
}
