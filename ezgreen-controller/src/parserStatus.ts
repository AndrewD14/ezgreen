import type pg from "pg";
import { NotificationConflict } from "./parserBoardAlert.ts";
import { validPlantId, validTemperatureScheduleObservation, type TemperatureScheduleObservation } from "ezgreen-parser/events";

export interface ParserStatus
{
  eventId: string;
  type: "status";
  component: string;
  board: string;
  state: string;
  message: string | null;
  notices: string[];
  at: string;
  boardId?: string;
  scheduleObservation?: TemperatureScheduleObservation;
}

export function parserStatus(value: unknown): ParserStatus | null
{
  if(!value || typeof value !== "object" || Array.isArray(value) ||
    !("eventId" in value) || typeof value.eventId !== "string" ||
    !("type" in value) || value.type !== "status" || !("component" in value) || typeof value.component !== "string" ||
    !("board" in value) || typeof value.board !== "string" || !value.board || value.board.includes("\0") ||
    !("state" in value) || typeof value.state !== "string" ||
    !("message" in value) || (value.message !== null &&
      (typeof value.message !== "string" || !value.message || value.message.includes("\0"))) ||
    !("notices" in value) || !Array.isArray(value.notices) ||
    !value.notices.every((notice: unknown) => typeof notice === "string" && notice.length > 0 && !notice.includes("\0")) ||
    !("at" in value) || typeof value.at !== "string" ||
    ("boardId" in value && !validPlantId(value.boardId)) ||
    ("scheduleObservation" in value && (value.state === "failed" ||
      !validTemperatureScheduleObservation(value.scheduleObservation) ||
      ("boardId" in value && value.boardId !== value.scheduleObservation.boardId))) ||
    Object.keys(value).some((key) => !["eventId", "type", "component", "board", "state", "message", "notices", "at", "boardId", "scheduleObservation"].includes(key)))
    return null;
  const notices: string[] = [];
  const rawNotices: unknown[] = value.notices;
  for(const notice of rawNotices)
  {
    if(typeof notice !== "string") return null;
    notices.push(notice);
  }
  return {
    eventId: value.eventId, type: "status", component: value.component, board: value.board,
    state: value.state, message: value.message, notices, at: value.at,
    ...("boardId" in value && validPlantId(value.boardId) ? { boardId: value.boardId } : {}),
    ...("scheduleObservation" in value && validTemperatureScheduleObservation(value.scheduleObservation)
      ? { scheduleObservation: value.scheduleObservation } : {}),
  };
}

export async function storeParserStatus(
  pool: pg.Pool, event: ParserStatus, kind: "initialization" | "daily_schedule", missing: () => Error,
): Promise<boolean>
{
  const daily = kind === "daily_schedule";
  const table = daily ? "parser_daily_schedule_status" : "parser_initialization_status";
  const seed = daily ? 20261229 : 20261228;
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    const stableBoardId = event.boardId ?? event.scheduleObservation?.boardId ?? null;
    const board = (await client.query<{ id: string; board_type: string; deleted_at: Date | null }>(
      `SELECT id, board_type, deleted_at FROM boards
       WHERE (($2::bigint IS NOT NULL AND id = $2::bigint) OR
         ($2::bigint IS NULL AND name = $1 AND deleted_at IS NULL))${daily ? " AND board_type = 'environment'" : ""}`,
      [event.board, stableBoardId],
    )).rows[0];
    if(!board || (event.boardId !== undefined && board.id !== event.boardId) || (event.scheduleObservation &&
      (board.board_type !== "environment" || board.id !== event.scheduleObservation.boardId))) throw missing();
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, $2))", [board.id, seed]);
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
      return false;
    }
    if(board.board_type === "environment" && (event.boardId !== undefined || event.scheduleObservation !== undefined))
      await client.query(`INSERT INTO parser_schedule_status_events (event_id, board_id, component, state, observed_at)
        VALUES ($1::uuid, $2::bigint, $3, $4, $5::timestamptz)`,
      [event.eventId, board.id, event.component, event.state, event.at]);
    if(event.scheduleObservation)
      await client.query(`INSERT INTO parser_schedule_observations
        (event_id, board_id, component, observed_at, temperatures, generation, current_temperatures)
        VALUES ($1::uuid, $2::bigint, $3, $4::timestamptz, $5::jsonb, $6::uuid, $7::jsonb)`,
      [event.eventId, board.id, event.component, event.at, JSON.stringify(event.scheduleObservation.temperatures),
        event.scheduleObservation.generation ?? null,
        event.scheduleObservation.currentTemperatures ? JSON.stringify(event.scheduleObservation.currentTemperatures) : null]);
    if(board.deleted_at)
    {
      await client.query("COMMIT");
      transaction = false;
      return false;
    }
    const status = await client.query(`
      INSERT INTO ${table} (board_id, state, observed_at)
      VALUES ($1, $2, $3::timestamptz)
      ON CONFLICT (board_id) DO UPDATE SET state = EXCLUDED.state, observed_at = EXCLUDED.observed_at
      WHERE ${table}.observed_at < EXCLUDED.observed_at
      RETURNING board_id
    `, [board.id, event.state, event.at]);
    let changed = false;
    if(status.rowCount)
    {
      const message = event.state === "failed" ? event.message : event.notices.join("; ");
      if(message)
      {
        await client.query(`
          INSERT INTO alerts (kind, message, board_id, opened_at)
          VALUES ('${kind}', $1, $2, $3::timestamptz)
          ON CONFLICT (board_id) WHERE kind = '${kind}' AND board_id IS NOT NULL AND closed_at IS NULL
          DO UPDATE SET message = EXCLUDED.message
        `, [`${event.board}: ${message}`, board.id, event.at]);
        changed = true;
      }
      else
      {
        const closed = await client.query(`UPDATE alerts SET closed_at = $2::timestamptz, closing_reason = $3
          WHERE board_id = $1 AND kind = '${kind}' AND closed_at IS NULL RETURNING id`,
        [board.id, event.at, daily ? "daily_schedule_updated" : "initialized"]);
        changed = Boolean(closed.rowCount);
      }
    }
    await client.query("COMMIT");
    transaction = false;
    return changed;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[controller] parser status rollback failed:", error);
      }
    }
    client.release(discard);
  }
}
