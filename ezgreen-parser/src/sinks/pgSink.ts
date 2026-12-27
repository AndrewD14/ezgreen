import type pg from "pg";
import type { ConnectionRecord, ReadingRecord, ReadingSink, UnparsedRecord } from "./sink.js";

/** Writes collector events to Postgres after migrations have been applied. */
export class PgSink implements ReadingSink
{
  constructor(private readonly pool: pg.Pool)
  {
  }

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

      case "waterLevel":
        return this.run(
          `INSERT INTO water_level_readings (board_id, sensor_number, value, device_time, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5)`,
          [device, m.sensor, m.value, m.timestamp, receivedAt],
        );

      case "zoneFan":
        return this.equipment(device, m.zone, "fan", m.state, null, m.timestamp, receivedAt);

      case "zoneHeat":
        return this.equipment(device, m.zone, "heater", m.state, m.stage, m.timestamp, receivedAt);

      case "zoneHumidifier":
        return this.equipment(device, m.zone, "humidifier", m.state, null, m.timestamp, receivedAt);

      case "windowState":
        return this.run(
          `INSERT INTO window_position_readings (board_id, position, state, device_time, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5)`,
          [device, m.position, m.state, m.timestamp, receivedAt],
        );

      case "windowAutomatic":
        return this.run(
          `INSERT INTO window_automatic_readings
           (board_id, front_open, front_close, side_open, side_close, top_open, top_close, device_time, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5, $6, $7, $8, $9)`,
          [device, m.frontOpen, m.frontClose, m.sideOpen, m.sideClose, m.topOpen, m.topClose, m.timestamp, receivedAt],
        );

      case "deviceInfo":
        return this.run(
          `INSERT INTO device_information_replies (board_id, reply_type, source_number, fields, raw_line, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4::jsonb, $5, $6)`,
          [device, m.device, m.id, JSON.stringify(m.fields), record.line, receivedAt],
        );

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

  private equipment(
    device: string,
    zone: number,
    equipment: "fan" | "heater" | "humidifier",
    state: "on" | "off",
    stage: number | null,
    deviceTime: number,
    receivedAt: Date,
  ): Promise<void>
  {
    return this.run(
      `INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, stage, device_time, received_at)
       VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5, $6, $7)`,
      [device, zone, equipment, state, stage, deviceTime, receivedAt],
    );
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
