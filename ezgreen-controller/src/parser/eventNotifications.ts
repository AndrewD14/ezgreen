import type pg from "pg";
import type { RecoveryEvent } from "ezgreen-parser/events";
import { validDatabaseId } from "../authorization.ts";
import { boardAlert, boardAlertTopics, storeBoardAlert } from "../parserBoardAlert.ts";
import { reconcileConfigurationAlerts } from "../configurationAlerts.ts";
import { environmentReadingChange, environmentReadingTopics, isEnvironmentReadingKind, isStateKind,
  plantMoistureChange, storedPlantMoisture } from "../parserReadingChange.ts";
import type { TopicHub } from "../topics.ts";

export async function publishParserEvent(
  pool: pg.Pool, topics: TopicHub, event: RecoveryEvent, changed: boolean,
): Promise<void>
{
  if(event.type === "connection" || event.type === "unparsed")
  {
    if(changed) await topics.publish(["diagnostics"]);
    return;
  }
  if(event.type === "status")
  {
    if(changed) await topics.publish(["alert"]);
    await topics.publish(["diagnostics"]);
    return;
  }
  await publishReadingEvent(pool, topics, event, changed);
  await topics.publish(["diagnostics"]);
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
      key: record.key, message: message.description, detail: message, at: record.receivedAt.toISOString(),
    });
    if(!alert) throw new Error("Stored board error cannot be mapped to an alert");
    const alertId = await storeBoardAlert(pool, alert);
    if(alertId)
    {
      await topics.publish(["alert"], alertId);
      const affected = boardAlertTopics(alert.detail.scope);
      if(affected.length) await topics.publish(affected);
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
    await topics.publish(environmentReadingTopics(change));
    return;
  }
  if(isStateKind(message.kind)) await topics.publish(["environment"]);
}
