import { createHash } from "node:crypto";
import type pg from "pg";
import { hasZoneIdentity, validMoistureCalibration, validPlantId,
  type CommandOutcomeRecord, type ConnectionRecord, type ReadingRecord, type ReadingSink, type StatusRecord,
  type UnparsedRecord } from "ezgreen-parser/events";
import { initializationNotification, storeInitializationStatus } from "../parserInitialization.ts";
import { dailyScheduleNotification, storeDailyScheduleStatus } from "../parserDailySchedule.ts";
import { alarmReading, checkReadingAlarms, lockAlarmReading } from "./readingAlarms.ts";
import { checkPlantMoistureAlert } from "./plantMoistureAlerts.ts";

type Queryable = Pick<pg.Pool, "query">;

export class ParserEventRejected extends Error {}

/** Writes collector events to Postgres after migrations have been applied. */
export class ParserEventStore implements ReadingSink
{
  private readonly lastStored = new Map<string, Map<string, string>>();
  private readonly pending = new Map<string, Promise<void>>();
  private readonly uncertainReading = new Map<string, { id: string; record: string }>();
  private readonly missingPlantIdentity = new Set<string>();
  private readonly missingZoneIdentity = new Set<string>();
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool)
  {
    this.pool = pool;
  }

  reading(record: ReadingRecord, eventId?: string): Promise<boolean>
  {
    return this.enqueue(record.device, async () => {
      const serialized = JSON.stringify(record);
      const priorUncertain = this.uncertainReading.get(record.device);
      if(priorUncertain && (priorUncertain.id !== eventId || priorUncertain.record !== serialized))
        this.uncertainReading.delete(record.device);
      const m = record.message;
      if(record.plantId !== undefined && (m.kind !== "plantMoisture" || !validPlantId(record.plantId)))
        throw new ParserEventRejected("Invalid plant identity on reading");
      if(record.moistureCalibration !== undefined && (m.kind !== "plantMoisture" ||
        !validPlantId(record.plantId) || !validMoistureCalibration(record.moistureCalibration)))
        throw new ParserEventRejected("Invalid moisture calibration on reading");
      if(record.zoneId !== undefined && (!hasZoneIdentity(m) || !validPlantId(record.zoneId)))
        throw new ParserEventRejected("Invalid zone identity on reading");
      if(m.kind === "plantMoisture")
      {
        const source = JSON.stringify([record.device, record.key]);
        if(record.plantId === undefined && !this.missingPlantIdentity.has(source))
        {
          console.warn(`[pg] plant identity unavailable for ${record.device} ${record.key}; association is unknown`);
          this.missingPlantIdentity.add(source);
        }
        else if(record.plantId !== undefined) this.missingPlantIdentity.delete(source);
      }
      if(hasZoneIdentity(m))
      {
        const source = JSON.stringify([record.device, record.key]);
        if(record.zoneId === undefined && !this.missingZoneIdentity.has(source))
        {
          console.warn(`[pg] zone identity unavailable for ${record.device} ${record.key}; association is unknown`);
          this.missingZoneIdentity.add(source);
        }
        else if(record.zoneId !== undefined) this.missingZoneIdentity.delete(source);
      }

      if(!("timestamp" in m))
      {
        const result = await this.persist(eventId, "reading", record, async (database) => {
          await this.writeReading(database, record);
          return true;
        });
        return result.stored;
      }

      const { timestamp: _timestamp, ...value } = m;
      const alarmTarget = alarmReading(record);
      const signature = JSON.stringify(m.kind === "plantMoisture"
        ? { value, plantId: record.plantId ?? null, moistureCalibration: record.moistureCalibration ?? null } :
        hasZoneIdentity(m)
          ? { value, zoneId: record.zoneId ?? null } : value);
      const previous = this.lastStored.get(record.device);

      const result = await this.persist(eventId, "reading", record, async (database) => {
        if(previous?.get(record.key) === signature) return false;
        if(alarmTarget) await lockAlarmReading(database, alarmTarget);
        await this.writeReading(database, record);
        if(alarmTarget) await checkReadingAlarms(database, alarmTarget);
        if(alarmTarget?.measurement === "moisture") await checkPlantMoistureAlert(database, alarmTarget.id);
        return true;
      }, () => {
        if(eventId !== undefined) this.uncertainReading.set(record.device, { id: eventId, record: serialized });
      }, alarmTarget !== null);
      const uncertain = eventId !== undefined && this.uncertainReading.get(record.device)?.id === eventId;
      this.uncertainReading.delete(record.device);
      if(!result.stored || (!result.applied && !uncertain)) return result.stored;
      const stored = previous ?? new Map<string, string>();

      stored.set(record.key, signature);
      this.lastStored.set(record.device, stored);
      return true;
    });
  }

  private writeReading(database: Queryable, record: ReadingRecord): Promise<void>
  {
    const { device, receivedAt } = record;
    const m = record.message;

    switch(m.kind)
    {
      case "defaultConfiguration":
      case "configurationComplete":
        return this.run(database,
          `INSERT INTO board_configuration_events (device, state, received_at)
           SELECT $1, $2, $3 FROM (SELECT pg_advisory_xact_lock(hashtextextended($1, 20261227))) AS locked`,
          [device, m.kind === "configurationComplete" ? "configured" : "default", receivedAt],
        );

      case "plantMoisture":
      {
        const calibration = record.moistureCalibration;
        const percent = calibration
          ? Math.max(0, Math.min(100, 100 * ((m.value - calibration.dry) / (calibration.wet - calibration.dry))))
          : null;
        if(percent !== null && !Number.isFinite(percent)) return Promise.reject(new ParserEventRejected("Invalid calibrated moisture reading"));
        return this.run(database,
          `INSERT INTO plant_moisture (device, plant, sensor_id, value, watering_attempt, device_time, received_at, plant_id,
             calibration_dry, calibration_wet, moisture_percent)
           VALUES ($1, (SELECT p.plant FROM plants p WHERE p.id = $7::bigint), $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [device, m.plant, m.value, m.wateringAttempt, m.timestamp, receivedAt, record.plantId ?? null,
            calibration?.dry ?? null, calibration?.wet ?? null, percent],
        );
      }

      case "temperature":
        return this.measurement(database, "temperature", device, m.sensor, null, m.value, m.timestamp, receivedAt);

      case "zoneTemperature":
        return this.measurement(database, "temperature", device, null, m.zone, m.value, m.timestamp, receivedAt, record.zoneId);

      case "humidity":
        return this.measurement(database, "humidity", device, m.sensor, null, m.value, m.timestamp, receivedAt);

      case "zoneHumidity":
        return this.measurement(database, "humidity", device, null, m.zone, m.value, m.timestamp, receivedAt, record.zoneId);

      case "light":
        return this.measurement(database, "luminosity", device, m.sensor, null, m.value, m.timestamp, receivedAt);

      case "zoneLight":
        return this.measurement(database, "luminosity", device, null, m.zone, m.value, m.timestamp, receivedAt, record.zoneId);

      case "waterLevel":
        return this.run(database,
          `INSERT INTO water_level_readings (board_id, sensor_number, value, device_time, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5)`,
          [device, m.sensor, m.value, m.timestamp, receivedAt],
        );

      case "zoneFan":
        return this.equipment(database, device, m.zone, "fan", m.state, null, m.timestamp, receivedAt, record.zoneId);

      case "zoneHeat":
        return this.equipment(database, device, m.zone, "heater", m.state, m.stage, m.timestamp, receivedAt, record.zoneId);

      case "zoneHumidifier":
        return this.equipment(database, device, m.zone, "humidifier", m.state, null, m.timestamp, receivedAt, record.zoneId);

      case "zoneLightState":
        return this.equipment(database, device, m.zone, "light", m.state, null, m.timestamp, receivedAt, record.zoneId);

      case "windowState":
        return this.run(database,
          `INSERT INTO window_position_readings (board_id, position, state, device_time, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5)`,
          [device, m.position, m.state, m.timestamp, receivedAt],
        );

      case "windowAutomatic":
        return this.run(database,
          `INSERT INTO window_automatic_readings
           (board_id, front_open, front_close, side_open, side_close, top_open, top_close, device_time, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5, $6, $7, NULL, $8)`,
          [device, m.frontOpen, m.frontClose, m.sideOpen, m.sideClose, m.topOpen, m.topClose, receivedAt],
        );

      case "deviceInfo":
        return this.run(database,
          `INSERT INTO device_information_replies (board_id, reply_type, source_number, fields, raw_line, received_at)
           VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4::jsonb, $5, $6)`,
          [device, m.device, m.id, JSON.stringify(m.fields), record.line, receivedAt],
        );

      case "error":
        return this.run(database,
          `INSERT INTO device_errors
           (device, scope, code, description, plant, plant_sensor_id, pump, target_type, target, detail,
            target_is_database_id, received_at)
           VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, $8, $9, $10, $11)`,
          [device, m.scope, m.code, m.description, m.scope === "plant" ? m.plant : null,
            m.pump, m.target, m.targetId, m.detail, m.scope === "environment" && m.targetId !== null, receivedAt],
        );

      default:
        return Promise.reject(new ParserEventRejected(`Cannot store reading of kind ${m.kind}`));
    }
  }

  unparsed(record: UnparsedRecord, eventId?: string): Promise<void>
  {
    return this.enqueue(record.device, async () => {
      await this.persist(eventId, "unparsed", record, async (database) => {
        await this.run(database,
          `INSERT INTO unparsed_messages (device, path, line, raw_line, reason, gap_ms, chunk_bytes, received_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
          [record.device, record.path, record.line.replaceAll("\0", "\\0"), Buffer.from(record.line, "utf8"),
            record.reason.replaceAll("\0", "\\0"), record.gapMs, record.chunkBytes, record.receivedAt],
        );
        return true;
      });
    });
  }

  connection(record: ConnectionRecord, eventId?: string): Promise<void>
  {
    return this.enqueue(record.device, async () => {
      this.uncertainReading.delete(record.device);
      try
      {
        const result = await this.persist(eventId, "connection", record, async (database) => {
          await this.run(database,
            `INSERT INTO connection_events (device, path, event, at) VALUES ($1, $2, $3, $4)`,
            [record.device, record.path, record.event, record.at],
          );
          return true;
        });
        if(result.applied) this.lastStored.delete(record.device);
      }
      catch(error)
      {
        this.lastStored.delete(record.device);
        throw error;
      }
    });
  }

  commandOutcome(record: CommandOutcomeRecord, eventId?: string): Promise<void>
  {
    if(eventId === undefined) return Promise.reject(new ParserEventRejected("Command outcome event ID is required"));
    return this.enqueue(record.device, async () => {
      await this.persist(eventId, "commandOutcome", record, async (database) => {
        await this.run(database,
          `INSERT INTO parser_command_outcomes (event_id, device, board_id, operation, command, outcome, message, occurred_at)
           VALUES ($1, $2, $3::bigint, $4, $5, $6, $7::jsonb, $8)`,
          [eventId, record.device, record.boardId ?? null, record.operation, record.command, record.outcome,
            record.message === undefined ? null : JSON.stringify(record.message), record.at],
        );
        return true;
      });
    });
  }

  status(record: StatusRecord, eventId: string): Promise<boolean>
  {
    const { device, ...status } = record;
    const notification = { type: "status", eventId, board: device, ...status };
    if(record.component === "initialization")
    {
      const event = initializationNotification(notification);
      if(!event) return Promise.reject(new ParserEventRejected("Invalid initialization status"));
      return storeInitializationStatus(this.pool, event);
    }
    const event = dailyScheduleNotification(notification);
    if(!event) return Promise.reject(new ParserEventRejected("Invalid daily schedule status"));
    return storeDailyScheduleStatus(this.pool, event);
  }

  async close(): Promise<void>
  {
    await this.flush();
    await this.pool.end();
  }

  async flush(): Promise<void>
  {
    await Promise.all(this.pending.values());
  }

  private enqueue<T>(device: string, operation: () => Promise<T>): Promise<T>
  {
    const previous = this.pending.get(device) ?? Promise.resolve();
    const result = previous.then(operation);
    const settled = result.then(() => undefined, () => undefined);

    this.pending.set(device, settled);
    void settled.then(() => {
      if(this.pending.get(device) === settled) this.pending.delete(device);
    });
    return result;
  }

  private equipment(
    database: Queryable,
    device: string,
    zone: number,
    equipment: "fan" | "heater" | "humidifier" | "light",
    state: "on" | "off",
    stage: number | null,
    deviceTime: number,
    receivedAt: Date,
    zoneId?: string,
  ): Promise<void>
  {
    return this.run(database,
      `INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, stage, device_time, received_at, zone_id)
       VALUES ((SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL), $2, $3, $4, $5, $6, $7, $8)`,
      [device, zone, equipment, state, stage, deviceTime, receivedAt, zoneId ?? null],
    );
  }

  private measurement(
    database: Queryable,
    table: "temperature" | "humidity" | "luminosity",
    device: string,
    sensor: number | null,
    zone: number | null,
    value: number,
    deviceTime: number,
    receivedAt: Date,
    zoneId?: string,
  ): Promise<void>
  {
    return this.run(database,
      `INSERT INTO ${table} (device, sensor, zone, value, device_time, received_at, zone_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [device, sensor, zone, value, deviceTime, receivedAt, zoneId ?? null],
    );
  }

  private async run(database: Queryable, sql: string, params: unknown[]): Promise<void>
  {
    await database.query(sql, params);
  }

  private async persist(
    eventId: string | undefined,
    kind: "reading" | "unparsed" | "connection" | "commandOutcome",
    record: ReadingRecord | UnparsedRecord | ConnectionRecord | CommandOutcomeRecord,
    operation: (database: Queryable) => Promise<boolean>,
    onUncertainCommit?: () => void,
    transactionWithoutId = false,
  ): Promise<{ stored: boolean; applied: boolean }>
  {
    if(eventId === undefined && !transactionWithoutId) return { stored: await operation(this.pool), applied: true };
    const fingerprint = eventId === undefined ? null : createHash("sha256").update(JSON.stringify(record)).digest();
    const client = await this.pool.connect();
    let discard = false;
    try
    {
      await client.query("BEGIN");
      let stored: boolean;
      let applied = true;
      if(eventId === undefined)
      {
        stored = await operation(client);
      }
      else
      {
        const inserted = await client.query(
          `INSERT INTO ingestion_receipts (event_id, kind, fingerprint, stored)
           VALUES ($1, $2, $3, false) ON CONFLICT (event_id) DO NOTHING RETURNING event_id`,
          [eventId, kind, fingerprint],
        );
        applied = inserted.rowCount !== 0;
        if(!applied)
        {
          const existing = await client.query<{ kind: string; fingerprint: Buffer; stored: boolean }>(
            "SELECT kind, fingerprint, stored FROM ingestion_receipts WHERE event_id = $1", [eventId],
          );
          const receipt = existing.rows[0];
          if(!receipt) throw new Error("Recovery event receipt is missing");
          if(!fingerprint || receipt.kind !== kind || !receipt.fingerprint.equals(fingerprint))
            throw new ParserEventRejected("Recovery event ID conflicts with a different record");
          stored = receipt.stored;
        }
        else
        {
          stored = await operation(client);
          await client.query("UPDATE ingestion_receipts SET stored = $2 WHERE event_id = $1", [eventId, stored]);
        }
      }
      try { await client.query("COMMIT"); }
      catch(error)
      {
        if(applied) onUncertainCommit?.();
        throw error;
      }
      return { stored, applied };
    }
    catch(error)
    {
      discard = true;
      try { await client.query("ROLLBACK"); }
      catch(rollbackError)
      {
        console.error("[pg] rollback failed:", rollbackError instanceof Error ? rollbackError.message : rollbackError);
      }
      throw error;
    }
    finally
    {
      client.release(discard);
    }
  }
}
