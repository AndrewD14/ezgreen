import type pg from "pg";
import type { ReadingRecord } from "ezgreen-parser/events";

type Queryable = Pick<pg.Pool, "query">;
type Measurement = "temperature" | "humidity" | "luminosity" | "moisture";

const unavailableMoistureWarnings = new Set<string>();

export interface AlarmReading
{
  measurement: Measurement;
  resource: "plant" | "zone";
  id: string;
}

export function alarmReading(record: ReadingRecord): AlarmReading | null
{
  switch(record.message.kind)
  {
    case "plantMoisture": return record.plantId ? { measurement: "moisture", resource: "plant", id: record.plantId } : null;
    case "zoneTemperature": return record.zoneId ? { measurement: "temperature", resource: "zone", id: record.zoneId } : null;
    case "zoneHumidity": return record.zoneId ? { measurement: "humidity", resource: "zone", id: record.zoneId } : null;
    case "zoneLight": return record.zoneId ? { measurement: "luminosity", resource: "zone", id: record.zoneId } : null;
    default: return null;
  }
}

export async function lockAlarmReading(database: Queryable, reading: AlarmReading): Promise<void>
{
  await database.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 20261228))",
    [`${reading.resource}:${reading.id}:${reading.measurement}`]);
}

/** Call after storing the reading in the same transaction and holding its resource lock. */
export async function checkReadingAlarms(database: Queryable, reading: AlarmReading, onlyAlarm?: string): Promise<boolean>
{
  const table = reading.measurement === "moisture" ? "plant_moisture" : reading.measurement;
  const column = reading.resource === "plant" ? "plant_id" : "zone_id";
  const activePlant = reading.resource === "plant"
    ? "AND EXISTS (SELECT 1 FROM plants p WHERE p.id = $2::bigint AND p.deleted_at IS NULL)"
    : "";
  const alarms = await database.query<{ id: string }>(`
    SELECT a.id FROM alarms a
    WHERE a.measurement = $1 AND a.${column} = $2::bigint AND a.enabled AND a.deleted_at IS NULL
      ${activePlant}
      AND ($3::bigint IS NULL OR a.id = $3::bigint)
    ORDER BY a.id FOR UPDATE
  `, [reading.measurement, reading.id, onlyAlarm ?? null]);
  if(alarms.rows.length === 0)
  {
    if(onlyAlarm !== undefined) throw new Error("Enabled alarm disappeared during recheck");
    return false;
  }
  const latest = await database.query<{ value: number | null }>(`
    SELECT ${reading.measurement === "moisture" ? "moisture_percent" : "value"} AS value
    FROM ${table} WHERE ${column} = $1::bigint ORDER BY received_at DESC, id DESC LIMIT 1
  `, [reading.id]);
  const value = latest.rows[0]?.value;
  if(value === undefined && onlyAlarm !== undefined) return false;
  if(value === null && reading.measurement === "moisture")
  {
    if(!unavailableMoistureWarnings.has(reading.id))
    {
      console.warn(`[alarms] moisture evaluation unavailable for plant ${reading.id}: reading calibration was not captured`);
      unavailableMoistureWarnings.add(reading.id);
    }
    return false;
  }
  if(value === undefined || value === null || !Number.isFinite(value)) throw new Error("Missing or invalid alarm reading");
  if(reading.measurement === "moisture") unavailableMoistureWarnings.delete(reading.id);
  let changed = false;
  for(const alarm of alarms.rows)
  {
    if(reading.measurement === "moisture")
    {
      const superseded = await database.query(`
        UPDATE alerts SET closed_at = now(), closing_reason = 'superseded_unverified'
        WHERE alarm_id = $1::bigint AND closed_at IS NULL AND NOT moisture_verified
      `, [alarm.id]);
      changed = changed || Boolean(superseded.rowCount);
    }
    const opened = await database.query(`
      INSERT INTO alerts (kind, category, message, alarm_id, plant_id, zone_id, reading_value, range_low, range_high,
        moisture_verified, alarm_measurement)
      SELECT 'alarm', 'custom_alarms', format('Alarm %s: reading %s is outside the range %s to %s',
        a.name, $2::real, a.low_value, a.high_value), a.id, a.plant_id, a.zone_id, $2::real, a.low_value, a.high_value,
        a.measurement = 'moisture', a.measurement
      FROM alarms a WHERE a.id = $1::bigint AND a.enabled AND a.deleted_at IS NULL
        AND ($2::real < a.low_value OR $2::real > a.high_value)
      ON CONFLICT (alarm_id) WHERE alarm_id IS NOT NULL AND closed_at IS NULL DO NOTHING
    `, [alarm.id, value]);
    const closed = await database.query(`
      UPDATE alerts SET closed_at = now(), closing_reason = 'in_range'
      FROM alarms a WHERE a.id = $1::bigint AND a.enabled AND a.deleted_at IS NULL
        AND $2::real >= a.low_value AND $2::real <= a.high_value
        AND alerts.alarm_id = a.id AND alerts.closed_at IS NULL
    `, [alarm.id, value]);
    changed = changed || Boolean(opened.rowCount) || Boolean(closed.rowCount);
  }
  return changed;
}
