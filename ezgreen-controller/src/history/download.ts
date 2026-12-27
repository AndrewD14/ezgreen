import type pg from "pg";

const sources = [
  { kind: "board", sql: "SELECT id, name, board_type AS type, enabled, maintenance_disabled, deleted_at FROM boards ORDER BY id" },
  { kind: "zone", sql: "SELECT id, name, board_id, zone_number, deleted_at FROM zones ORDER BY id" },
  { kind: "plant", sql: "SELECT id, name, board_id, device, plant, deleted_at FROM plants ORDER BY id" },
  { kind: "device", sql: `SELECT id, name, device_type, board_id, device_number, assigned_plant_id,
    assigned_zone_id, enabled, deleted_at FROM devices ORDER BY id` },
  { kind: "temperature", sql: "SELECT id, device, sensor, zone, value, device_time, received_at FROM temperature ORDER BY id" },
  { kind: "humidity", sql: "SELECT id, device, sensor, zone, value, device_time, received_at FROM humidity ORDER BY id" },
  { kind: "luminosity", sql: "SELECT id, device, sensor, zone, value, device_time, received_at FROM luminosity ORDER BY id" },
  { kind: "moisture", sql: "SELECT id, device, plant, value, watering_attempt, device_time, received_at FROM plant_moisture ORDER BY id" },
  { kind: "equipment", sql: `SELECT id, board_id, zone_number, equipment, state, stage, device_time, received_at
    FROM equipment_state_readings ORDER BY id` },
  { kind: "window", sql: "SELECT id, board_id, position, state, device_time, received_at FROM window_position_readings ORDER BY id" },
  { kind: "connection", sql: "SELECT id, device, event, at FROM connection_events ORDER BY id" },
  { kind: "alert", sql: `SELECT a.id, a.kind, a.category, a.message, a.alarm_id, a.board_id, a.device_id,
    a.plant_id, a.zone_id, alarms.measurement, a.reading_value, a.range_low, a.range_high,
    a.opened_at, a.closed_at, a.closing_reason, a.acknowledged_at, a.acknowledged_by
    FROM alerts a LEFT JOIN alarms ON alarms.id = a.alarm_id ORDER BY a.id` },
] as const;

const fetchSize = 256;

/** Streams one consistent snapshot; the caller must consume or close the iterator. */
export async function* downloadHistory(pool: pg.Pool): AsyncGenerator<string>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transaction = true;
    const result = await client.query<{ at: Date }>("SELECT transaction_timestamp() AS at");
    const asOf = result.rows[0]?.at;
    if(!(asOf instanceof Date) || !Number.isFinite(asOf.getTime())) throw new Error("Missing history snapshot time");
    yield JSON.stringify({ type: "begin", version: 1, asOf: asOf.toISOString() }) + "\n";

    for(const source of sources)
    {
      await client.query(`DECLARE history_rows NO SCROLL CURSOR FOR ${source.sql}`);
      for(;;)
      {
        const batch = await client.query(`FETCH FORWARD ${fetchSize} FROM history_rows`);
        for(const row of batch.rows)
          yield JSON.stringify({ type: "row", kind: source.kind, data: row }) + "\n";
        if(batch.rows.length < fetchSize) break;
      }
      await client.query("CLOSE history_rows");
    }
    await client.query("COMMIT");
    transaction = false;
    yield JSON.stringify({ type: "end" }) + "\n";
  }
  catch(error)
  {
    discard = true;
    throw error;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[history] snapshot rollback failed:", error instanceof Error ? error.message : error);
      }
    }
    client.release(discard);
  }
}
