import type pg from "pg";
import { NotificationConflict } from "./parserBoardAlert.ts";

export interface InitializationNotification
{
  eventId: string;
  type: "status";
  component: "initialization";
  board: string;
  state: "initialized" | "failed";
  message: string | null;
  notices: string[];
  at: string;
}

export function initializationNotification(value: unknown): InitializationNotification | null
{
  if(!value || typeof value !== "object" || Array.isArray(value) ||
    !("eventId" in value) || typeof value.eventId !== "string" ||
    !("type" in value) || value.type !== "status" || !("component" in value) || value.component !== "initialization" ||
    !("board" in value) || typeof value.board !== "string" || !value.board || value.board.includes("\0") ||
    !("state" in value) || (value.state !== "initialized" && value.state !== "failed") ||
    !("message" in value) || (value.message !== null &&
      (typeof value.message !== "string" || !value.message || value.message.includes("\0"))) ||
    !("notices" in value) || !Array.isArray(value.notices) ||
    !value.notices.every((notice: unknown) => typeof notice === "string" && notice.length > 0 && !notice.includes("\0")) ||
    !("at" in value) || typeof value.at !== "string" ||
    Object.keys(value).some((key) => !["eventId", "type", "component", "board", "state", "message", "notices", "at"].includes(key)))
    return null;
  if((value.state === "initialized") !== (value.message === null)) return null;
  const notices: string[] = [];
  const rawNotices: unknown[] = value.notices;
  for(const notice of rawNotices)
  {
    if(typeof notice !== "string") return null;
    notices.push(notice);
  }
  return {
    eventId: value.eventId, type: "status", component: "initialization", board: value.board,
    state: value.state, message: value.message, notices, at: value.at,
  };
}

export class InitializationBoardNotFound extends Error {}

export async function storeInitializationStatus(pool: pg.Pool, event: InitializationNotification): Promise<boolean>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    const board = (await client.query<{ id: string }>(
      "SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL", [event.board],
    )).rows[0];
    if(!board) throw new InitializationBoardNotFound("Board is not configured");
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 20261228))", [board.id]);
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
    const status = await client.query(`
      INSERT INTO parser_initialization_status (board_id, state, observed_at)
      VALUES ($1, $2, $3::timestamptz)
      ON CONFLICT (board_id) DO UPDATE SET state = EXCLUDED.state, observed_at = EXCLUDED.observed_at
      WHERE parser_initialization_status.observed_at < EXCLUDED.observed_at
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
          VALUES ('initialization', $1, $2, $3::timestamptz)
          ON CONFLICT (board_id) WHERE kind = 'initialization' AND board_id IS NOT NULL AND closed_at IS NULL
          DO UPDATE SET message = EXCLUDED.message
        `, [`${event.board}: ${message}`, board.id, event.at]);
        changed = true;
      }
      else
      {
        const closed = await client.query(`UPDATE alerts SET closed_at = $2::timestamptz, closing_reason = 'initialized'
          WHERE board_id = $1 AND kind = 'initialization' AND closed_at IS NULL RETURNING id`, [board.id, event.at]);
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
        console.error("[controller] initialization status rollback failed:", error);
      }
    }
    client.release(discard);
  }
}
