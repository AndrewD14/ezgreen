import type pg from "pg";
import type { RecoveryEvent } from "ezgreen-parser/events";
import { validDatabaseId } from "../authorization.ts";
import { boardAlert, boardAlertTopics, storeBoardAlert } from "../parserBoardAlert.ts";
import { reconcileConfigurationAlerts } from "../configurationAlerts.ts";
import { environmentReadingChange, environmentReadingTopics, isEnvironmentReadingKind, isStateKind,
  plantMoistureChange, storedPlantMoisture } from "../parserReadingChange.ts";
import type { TopicHub } from "../topics.ts";
import { alarmReading } from "./readingAlarms.ts";

export async function publishParserEvent(
  pool: pg.Pool, topics: TopicHub, event: RecoveryEvent, changed: boolean,
): Promise<void>
{
  if(event.type === "connection" || event.type === "unparsed")
  {
    if(changed) await topics.publish(event.type === "connection" ? ["diagnostics", "dashboard"] : ["diagnostics"]);
    if(changed && event.type === "connection") await refreshBoardResources(pool, topics, event.record.device);
    return;
  }
  if(event.type === "status")
  {
    if(changed) await topics.publish(["alert"]);
    await topics.publish(["diagnostics"]);
    if(event.record.component === "initialization") await refreshBoardResources(pool, topics, event.record.device);
    return;
  }
  if(event.type === "commandOutcome")
  {
    if(changed) await topics.publish(["diagnostics"]);
    return;
  }
  await publishReadingEvent(pool, topics, event, changed);
  await topics.publish(["diagnostics"]);
}

async function refreshBoardResources(pool: pg.Pool, topics: TopicHub, device: string): Promise<void>
{
  const { rows } = await pool.query<{ id: string | null; board_type: string }>(`
    SELECT p.id, b.board_type FROM boards b
    LEFT JOIN plants p ON p.board_id = b.id AND p.deleted_at IS NULL
    WHERE b.name = $1
  `, [device]);
  const plants = rows.flatMap(({ id }) => id === null ? [] : [id]);
  if(plants.length) await topics.publish(["plant", ...plants.map((id) => `plant/${id}`)]);
  if(rows.some(({ board_type }) => board_type === "environment" || board_type === "window"))
    await topics.publish(["environment"]);
}

async function publishReadingEvent(
  pool: pg.Pool, topics: TopicHub, event: Extract<RecoveryEvent, { type: "reading" }>, changed: boolean,
): Promise<void>
{
  if(!changed) return;
  const record = event.record;
  const message = record.message;
  if(message.kind === "error")
  {
    const alert = boardAlert({
      eventId: event.id, type: "alert", source: "board", board: record.device, kind: record.kind,
      key: record.key, message: message.description,
      detail: { ...message, plant: null, sensorId: message.scope === "plant" ? message.plant : null },
      at: record.receivedAt.toISOString(),
    });
    if(!alert) throw new Error("Stored board error cannot be mapped to an alert");
    const alertId = await storeBoardAlert(pool, alert);
    if(alertId)
    {
      await topics.publish(["alert"], alertId);
      const affected = boardAlertTopics(alert.detail.scope);
      if(!affected.includes("dashboard")) affected.push("dashboard");
      await topics.publish(affected);
    }
    return;
  }
  if(message.kind === "defaultConfiguration" || message.kind === "configurationComplete")
  {
    if(await reconcileConfigurationAlerts(pool)) await topics.publish(["alert"]);
    return;
  }
  if(message.kind === "plantMoisture")
  {
    const change = plantMoistureChange({
      board: record.device, at: record.receivedAt.toISOString(), key: record.key, item: message,
    });
    if(!change) throw new Error("Stored plant moisture cannot be mapped to a change");
    const result = await storedPlantMoisture(pool, change);
    if(!result.stored) throw new Error("Stored plant moisture could not be verified");
    const plantId = validDatabaseId(result.plantId) ? result.plantId : undefined;
    await topics.publish(plantId ? ["plant", `plant/${plantId}`] : ["plant"], plantId);
    if(record.plantId)
    {
      await topics.publish(["alert", "dashboard"]);
      if(await hasReadingAlarm(pool, record)) await topics.publish(["environment"]);
    }
    return;
  }
  if(message.kind === "waterLevel")
  {
    await topics.publish(["plant"]);
    return;
  }
  if(isEnvironmentReadingKind(message.kind))
  {
    const change = environmentReadingChange({
      kind: message.kind, board: record.device, at: record.receivedAt.toISOString(), key: record.key, item: message,
    });
    if(!change) throw new Error("Stored environmental reading cannot be mapped to a change");
    const pageTopics = environmentReadingTopics(change);
    if(await hasReadingAlarm(pool, record)) pageTopics.push("alert");
    await topics.publish(pageTopics);
    return;
  }

  async function hasReadingAlarm(pool: pg.Pool, record: Extract<RecoveryEvent, { type: "reading" }>["record"]): Promise<boolean>
  {
    const reading = alarmReading(record);
    if(!reading) return false;
    const column = reading.resource === "plant" ? "plant_id" : "zone_id";
    const result = await pool.query<{ present: boolean }>(`
      SELECT EXISTS (SELECT 1 FROM alarms WHERE ${column} = $1::bigint
        AND measurement = $2 AND enabled AND deleted_at IS NULL) AS present
    `, [reading.id, reading.measurement]);
    if(!result.rows[0]) throw new Error("Missing alarm lookup result");
    return result.rows[0].present;
  }
  if(isStateKind(message.kind)) await topics.publish(["environment"]);
}
