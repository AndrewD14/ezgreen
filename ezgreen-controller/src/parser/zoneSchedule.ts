import type pg from "pg";

export type ScheduleType = "temperature" | "humidity" | "light";
export type ScheduleMode = "automatic" | "manual";

export class ZoneScheduleAssignmentChanged extends Error {}
export class ZoneScheduleTimesRequired extends Error {}
export class ZoneScheduleProtocolIdInvalid extends Error {}

export async function saveZoneSchedule(
  pool: pg.Pool, zoneId: string, boardId: string | null, type: ScheduleType, mode: ScheduleMode,
  times: { day: string; night: string } | null,
): Promise<number>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    const zone = (await client.query<{ boardId: string | null; id: string }>(`
      SELECT board_id AS "boardId", id::text AS id FROM zones
      WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
    `, [zoneId])).rows[0];
    if(!zone || zone.boardId !== boardId) throw new ZoneScheduleAssignmentChanged("Zone or board assignment changed");
    const protocolId = Number(zone.id);
    if(!/^[1-9]\d*$/.test(zone.id) || !Number.isSafeInteger(protocolId))
      throw new ZoneScheduleProtocolIdInvalid("Zone ID cannot be represented by the serial protocol");
    const previous = (await client.query<{ day: string | null; night: string | null }>(`
      SELECT manual_day_start::text AS day, manual_night_start::text AS night
      FROM zone_schedules WHERE zone_id = $1::bigint AND schedule_type = $2
    `, [zoneId, type])).rows[0];
    const day = times?.day ?? previous?.day ?? null;
    const night = times?.night ?? previous?.night ?? null;
    if(mode === "manual" && (day === null || night === null))
      throw new ZoneScheduleTimesRequired("Manual schedule times are required");
    await client.query(`
      INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start)
      VALUES ($1::bigint, $2, $3, $4::time, $5::time)
      ON CONFLICT (zone_id, schedule_type) DO UPDATE SET mode = EXCLUDED.mode,
        manual_day_start = EXCLUDED.manual_day_start, manual_night_start = EXCLUDED.manual_night_start, updated_at = now()
    `, [zoneId, type, mode, day, night]);
    await client.query("COMMIT");
    transaction = false;
    return protocolId;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[zone schedule] rollback failed:", error instanceof Error ? error.message : error);
      }
    }
    client.release(discard);
  }
}
