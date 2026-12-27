import type pg from "pg";
import type { ConnectionRecord, ReadingRecord, ReadingSink, UnparsedRecord } from "./sink.js";

/** Writes every collector event to Postgres. Expects sql/schema.sql to have been applied. */
export class PgSink implements ReadingSink
{
  constructor(private readonly pool: pg.Pool)
  {
  }

  // Kinds without a table yet (fans, heaters, windows, ...) are dropped.
  reading(record: ReadingRecord): Promise<void>
  {
    const { device, receivedAt } = record;
    const m = record.message;

    switch(m.kind)
    {
      case "plantMoisture":
        return this.run(
          `INSERT INTO plant_moisture (device, plant, value, watering_attempt, device_time, received_at)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [device, m.plant, m.value, m.wateringAttempt, m.timestamp, receivedAt],
        );

      case "temperature":
        return this.measurement("temperature", device, m.sensor, null, m.value, m.timestamp, receivedAt);

      case "zoneTemperature":
        return this.measurement("temperature", device, null, m.zone, m.value, m.timestamp, receivedAt);

      case "humidity":
        return this.measurement("humidity", device, m.sensor, null, m.value, m.timestamp, receivedAt);

      case "zoneHumidity":
        return this.measurement("humidity", device, null, m.zone, m.value, m.timestamp, receivedAt);

      case "light":
        return this.measurement("luminosity", device, m.sensor, null, m.value, m.timestamp, receivedAt);

      case "zoneLight":
        return this.measurement("luminosity", device, null, m.zone, m.value, m.timestamp, receivedAt);

      case "error":
        return this.run(
          `INSERT INTO device_errors (device, scope, code, description, plant, pump, target_type, target, detail, received_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [device, m.scope, m.code, m.description, m.plant, m.pump, m.target, m.targetId, m.detail, receivedAt],
        );

      default:
        return Promise.resolve();
    }
  }

  unparsed(record: UnparsedRecord): Promise<void>
  {
    return this.run(
      `INSERT INTO unparsed_messages (device, path, line, raw_line, reason, gap_ms, chunk_bytes, received_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [record.device, record.path, record.line.replaceAll("\0", "\\0"), Buffer.from(record.line, "utf8"),
        record.reason.replaceAll("\0", "\\0"), record.gapMs, record.chunkBytes, record.receivedAt],
    );
  }

  connection(record: ConnectionRecord): Promise<void>
  {
    return this.run(
      `INSERT INTO connection_events (device, path, event, at) VALUES ($1, $2, $3, $4)`,
      [record.device, record.path, record.event, record.at],
    );
  }

  close(): Promise<void>
  {
    return this.pool.end();
  }

  private measurement(
    table: "temperature" | "humidity" | "luminosity",
    device: string,
    sensor: number | null,
    zone: number | null,
    value: number,
    deviceTime: number,
    receivedAt: Date,
  ): Promise<void>
  {
    return this.run(
      `INSERT INTO ${table} (device, sensor, zone, value, device_time, received_at)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [device, sensor, zone, value, deviceTime, receivedAt],
    );
  }

  // A failed write must never take the serial reader down with it.
  private async run(sql: string, params: unknown[]): Promise<void>
  {
    try
    {
      await this.pool.query(sql, params);
    }
    catch(err)
    {
      console.error("[pg] write failed:", err instanceof Error ? err.message : err);
    }
  }
}
