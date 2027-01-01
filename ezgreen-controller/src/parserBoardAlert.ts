import type pg from "pg";

type ErrorTarget = "waterLevelSensor" | "zone" | "fan" | "heater" | "humidifier" |
  "humidityTempSensor" | "luminositySensor" | "light";

interface BoardError
{
  kind: "error";
  scope: "plant" | "environment" | "window" | "board";
  code: string;
  description: string;
  plant: number | null;
  sensorId: number | null;
  pump: number | null;
  target: ErrorTarget | null;
  targetId: number | null;
  detail: string | null;
}

export interface BoardAlert
{
  eventId: string;
  type: "alert";
  source: "board";
  board: string;
  kind: "error";
  key: string;
  message: string;
  at: string;
  detail: BoardError;
}

export interface ParserOperationalAlert
{
  eventId: string;
  type: "alert";
  source: "database" | "serial";
  board: string;
  kind: string;
  key: string;
  message: string;
  at: string;
}

export interface BoardErrorSource
{
  board: string;
  scope: BoardError["scope"];
  code: string;
  plant: number | null;
  sensorId: number | null;
  pump: number | null;
  target: ErrorTarget | null;
  targetId: number | null;
  targetIdIsDatabaseId: boolean;
}

function nullableInteger(value: unknown): value is number | null
{
  return value === null || (typeof value === "number" && Number.isInteger(value) &&
    value >= -2147483648 && value <= 2147483647);
}

function nullableSensorId(value: unknown): value is number | null
{
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0);
}

function nullablePumpId(value: unknown): value is number | null
{
  return value === null || (typeof value === "number" && Number.isSafeInteger(value) && value >= -2147483648);
}

function nullableTargetId(value: unknown): value is number | null
{
  return nullableSensorId(value);
}

function text(value: unknown): value is string
{
  return typeof value === "string" && value.length > 0 && !value.includes("\0");
}

export function parserOperationalAlert(value: unknown): ParserOperationalAlert | null
{
  if(!value || typeof value !== "object" || Array.isArray(value)) return null;
  const event = value as Record<string, unknown>;
  const keys = ["eventId", "type", "source", "board", "kind", "key", "message", "at"];
  if(Object.keys(event).some((key) => !keys.includes(key)) || Object.keys(event).length !== keys.length ||
    event.type !== "alert" || (event.source !== "database" && event.source !== "serial") ||
    typeof event.eventId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(event.eventId) ||
    !text(event.board) || !text(event.kind) || !text(event.key) || !text(event.message) ||
    typeof event.at !== "string") return null;
  return {
    eventId: event.eventId, type: "alert", source: event.source,
    board: event.board, kind: event.kind, key: event.key, message: event.message, at: event.at,
  };
}

function target(value: unknown): value is ErrorTarget | null
{
  return value === null || value === "waterLevelSensor" || value === "zone" || value === "fan" ||
    value === "heater" || value === "humidifier" || value === "humidityTempSensor" ||
    value === "luminositySensor" || value === "light";
}

export function boardAlert(value: unknown): BoardAlert | null
{
  if(!value || typeof value !== "object" || Array.isArray(value) ||
    !("type" in value) || value.type !== "alert" || !("source" in value) || value.source !== "board" ||
    !("eventId" in value) || typeof value.eventId !== "string" ||
    !("at" in value) || typeof value.at !== "string" || !("board" in value) || !text(value.board) ||
    !("kind" in value) || value.kind !== "error" || !("key" in value) || typeof value.key !== "string" ||
    !("message" in value) || !text(value.message) || !("detail" in value) ||
    !value.detail || typeof value.detail !== "object" || Array.isArray(value.detail)) return null;
  const detail = value.detail;
  if(!("kind" in detail) || detail.kind !== "error" ||
    !("scope" in detail) || (detail.scope !== "plant" && detail.scope !== "environment" &&
      detail.scope !== "window" && detail.scope !== "board") ||
    !("code" in detail) || typeof detail.code !== "string" || !/^[PEWU]\d{3}$/.test(detail.code) ||
    detail.code[0] !== { plant: "P", environment: "E", window: "W", board: "U" }[detail.scope] ||
    !("description" in detail) || detail.description !== value.message ||
    !("plant" in detail) || !nullableInteger(detail.plant) ||
    !("sensorId" in detail) || !nullableSensorId(detail.sensorId) ||
    !("pump" in detail) || !nullablePumpId(detail.pump) ||
    !("target" in detail) || !target(detail.target) ||
    !("targetId" in detail) || !nullableTargetId(detail.targetId) ||
    (detail.target === null) !== (detail.targetId === null) ||
    !("detail" in detail) || (detail.detail !== null && (typeof detail.detail !== "string" || detail.detail.includes("\0"))) ||
    value.key !== `error:${detail.code}` ||
    Object.keys(detail).some((key) => !["kind", "scope", "code", "description", "plant", "sensorId", "pump", "target", "targetId", "detail"].includes(key)))
    return null;
  return {
    eventId: value.eventId, type: "alert", source: "board", board: value.board, kind: "error",
    key: value.key, message: value.message, at: value.at,
    detail: {
      kind: "error", scope: detail.scope, code: detail.code, description: value.message,
      plant: detail.plant, sensorId: detail.sensorId, pump: detail.pump, target: detail.target,
      targetId: detail.targetId, detail: detail.detail,
    },
  };
}

export class NotificationConflict extends Error {}
export class BoardErrorNotStored extends Error {}

export function boardAlertTopics(scope: BoardError["scope"]): string[]
{
  return scope === "plant" ? ["plant", "dashboard"]
    : scope === "environment" || scope === "window" ? ["environment"] : [];
}

export async function insertBoardErrorAlert(
  client: pg.PoolClient,
  event: BoardAlert,
  targetIdIsDatabaseId = event.detail.scope === "environment" && event.detail.targetId !== null,
): Promise<string | null>
{
  const error = event.detail;
  const source: BoardErrorSource = {
    board: event.board, scope: error.scope, code: error.code,
    plant: error.plant, sensorId: error.sensorId, pump: error.pump, target: error.target, targetId: error.targetId,
    targetIdIsDatabaseId,
  };
  const result = await client.query<{ id: string }>(`
    INSERT INTO alerts (kind, category, message, board_id, opened_at, parser_error_source)
    SELECT 'board', CASE
      WHEN $5::text IN ('P006', 'P007', 'P008', 'P009', 'E024', 'E025', 'E026') THEN 'reading_errors'
      WHEN $5::text = 'P010' THEN 'plants'
      WHEN $5::text IN ('E022', 'E023') THEN 'temperature'
      WHEN $5::text = 'W001' THEN 'windows'
      ELSE 'reading_errors'
      END,
      $1, (SELECT id FROM boards WHERE name = $2 AND deleted_at IS NULL), $3::timestamptz, $4::jsonb
    WHERE NOT EXISTS (SELECT 1 FROM alerts WHERE parser_error_source = $4::jsonb
      AND closed_at IS NOT NULL AND closed_at >= $3::timestamptz)
    ON CONFLICT (parser_error_source) WHERE parser_error_source IS NOT NULL AND closed_at IS NULL DO NOTHING
    RETURNING id
  `, [`${event.board}: ${event.message}`, event.board, event.at, JSON.stringify(source), error.code]);
  return result.rows[0]?.id ?? null;
}

export async function storeBoardAlert(pool: pg.Pool, event: BoardAlert): Promise<string | null>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    const payload = JSON.stringify(event);
    const receipt = await client.query(`INSERT INTO parser_notification_receipts (event_id, payload)
      VALUES ($1::uuid, $2::jsonb) ON CONFLICT DO NOTHING RETURNING event_id`, [event.eventId, payload]);
    if(!receipt.rowCount)
    {
      const previous = await client.query<{ matches: boolean }>(
        "SELECT payload = $2::jsonb AS matches FROM parser_notification_receipts WHERE event_id = $1::uuid",
        [event.eventId, payload],
      );
      if(previous.rows[0]?.matches !== true) throw new NotificationConflict("Notification ID reused with different content");
      await client.query("COMMIT");
      transaction = false;
      return null;
    }

    const error = event.detail;
    const stored = await client.query(`SELECT 1 FROM device_errors WHERE device = $1 AND scope = $2 AND code = $3
      AND description = $4 AND plant IS NOT DISTINCT FROM $5::integer
      AND plant_sensor_id IS NOT DISTINCT FROM $6::bigint AND pump IS NOT DISTINCT FROM $7::bigint
      AND target_type IS NOT DISTINCT FROM $8::text AND target IS NOT DISTINCT FROM $9::bigint
      AND detail IS NOT DISTINCT FROM $10::text AND received_at = $11::timestamptz
      AND target_is_database_id = $12`,
    [event.board, error.scope, error.code, error.description, error.plant, error.sensorId,
      error.pump, error.target, error.targetId, error.detail, event.at,
      error.scope === "environment" && error.targetId !== null]);
    if(!stored.rowCount) throw new BoardErrorNotStored("Board error report was not found in the database");

    const alertId = await insertBoardErrorAlert(client, event);
    await client.query("COMMIT");
    transaction = false;
    return alertId;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[controller] notification rollback failed:", error instanceof Error ? error.message : error);
      }
    }

    client.release(discard);
  }
}

export async function storeParserOperationalAlert(pool: pg.Pool, event: ParserOperationalAlert): Promise<string | null>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    const payload = JSON.stringify(event);
    const receipt = await client.query(`INSERT INTO parser_notification_receipts (event_id, payload)
      VALUES ($1::uuid, $2::jsonb) ON CONFLICT DO NOTHING RETURNING event_id`, [event.eventId, payload]);
    if(!receipt.rowCount)
    {
      const previous = await client.query<{ matches: boolean }>(
        "SELECT payload = $2::jsonb AS matches FROM parser_notification_receipts WHERE event_id = $1::uuid",
        [event.eventId, payload],
      );
      if(previous.rows[0]?.matches !== true)
        throw new NotificationConflict("Notification ID reused with different content");
      await client.query("COMMIT");
      transaction = false;
      return null;
    }

    const result = await client.query<{ id: string }>(`
      INSERT INTO alerts (kind, category, message, board_id, opened_at)
      VALUES ($1, CASE WHEN $1 = 'serial' THEN 'reading_errors' ELSE NULL END, $2,
        (SELECT id FROM boards WHERE name = $3 AND deleted_at IS NULL), $4::timestamptz)
      RETURNING id
    `, [event.source, `${event.board}: ${event.message}`, event.board, event.at]);
    const alertId = result.rows[0]?.id;
    if(!alertId) throw new Error("Parser alert was not stored");
    await client.query("COMMIT");
    transaction = false;
    return alertId;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[controller] notification rollback failed:", error instanceof Error ? error.message : error);
      }
    }
    client.release(discard);
  }
}
