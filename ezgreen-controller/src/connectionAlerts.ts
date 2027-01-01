import type pg from "pg";
import { validDatabaseId } from "./authorization.ts";
import { readParserDiagnostics, type ParserSnapshot } from "./parserDiagnostics.ts";
import type { TopicHub } from "./topics.ts";
import { PeriodicTask } from "./periodicTask.ts";

export async function reconcileConnectionAlerts(pool: pg.Pool, snapshot: ParserSnapshot): Promise<boolean>
{
  const offline = snapshot.boards.filter((board) => !board.maintenanceDisabled && board.status === "disconnected")
    .filter((board) => validDatabaseId(board.boardId))
    .map((board) => ({ id: board.boardId, name: board.device }));
  const online = snapshot.boards.filter((board) => !board.maintenanceDisabled && board.status === "connected")
    .filter((board) => validDatabaseId(board.boardId))
    .map((board) => ({ id: board.boardId, name: board.device }));
  const { rows } = await pool.query<{ id: string }>(`
    WITH current_offline AS (
      SELECT b.id, b.name, event.at
      FROM boards b JOIN jsonb_to_recordset($1::jsonb) AS live(id text, name text)
        ON live.id = b.id::text AND live.name = b.name
      JOIN LATERAL (
        SELECT event, at FROM connection_events WHERE device = b.name AND at >= b.created_at ORDER BY id DESC LIMIT 1
      ) event ON event.event = 'disconnected'
      WHERE b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
      ORDER BY b.id FOR UPDATE OF b
    ), opened AS (
      INSERT INTO alerts (kind, category, message, board_id, opened_at, parser_disconnection_board)
      SELECT 'disconnection', 'reading_errors', name || ': board disconnected', id, at, name FROM current_offline
      ON CONFLICT (parser_disconnection_board)
        WHERE parser_disconnection_board IS NOT NULL AND closed_at IS NULL DO NOTHING
      RETURNING id
    ), closed AS (
      UPDATE alerts a SET closed_at = GREATEST(a.opened_at, now()), closing_reason = 'board_reconnected'
      FROM boards b JOIN jsonb_to_recordset($2::jsonb) AS live(id text, name text)
        ON live.id = b.id::text AND live.name = b.name
      WHERE a.parser_disconnection_board = b.name AND a.board_id = b.id AND a.closed_at IS NULL
        AND b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
      RETURNING a.id
    )
    SELECT id FROM opened UNION ALL SELECT id FROM closed
  `, [JSON.stringify(offline), JSON.stringify(online)]);
  return rows.length > 0;
}

export async function reconcileOutputAlerts(pool: pg.Pool, snapshot: ParserSnapshot): Promise<boolean>
{
  const inactive = snapshot.boards.filter((board) => board.status === "connected" &&
    !board.maintenanceDisabled && board.outputStatus === "alert" && validDatabaseId(board.boardId))
    .map((board) => ({ id: board.boardId, name: board.device }));
  const cleared = snapshot.boards.filter((board) => board.outputStatus !== undefined &&
    (board.status !== "connected" || board.maintenanceDisabled || board.outputStatus !== "alert") && validDatabaseId(board.boardId))
    .map((board) => ({ id: board.boardId, name: board.device }));
  const { rows } = await pool.query<{ id: string }>(`
    WITH current_inactive AS (
      SELECT b.id, b.name FROM boards b
      JOIN jsonb_to_recordset($1::jsonb) AS live(id text, name text)
        ON live.id = b.id::text AND live.name = b.name
      WHERE b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
      ORDER BY b.id FOR UPDATE OF b
    ), opened AS (
      INSERT INTO alerts (kind, category, message, board_id, opened_at, parser_inactive_board)
      SELECT 'inactivity', 'reading_errors', b.name || ': board stopped producing output', b.id, now(), b.name
      FROM current_inactive b
      ON CONFLICT (parser_inactive_board)
        WHERE parser_inactive_board IS NOT NULL AND closed_at IS NULL DO NOTHING
      RETURNING id
    ), closed AS (
      UPDATE alerts a SET closed_at = GREATEST(a.opened_at, now()), closing_reason = 'output_monitor_reset'
      FROM boards b JOIN jsonb_to_recordset($2::jsonb) AS live(id text, name text)
        ON live.id = b.id::text AND live.name = b.name
      WHERE a.board_id = b.id AND a.parser_inactive_board = b.name AND a.closed_at IS NULL
      RETURNING a.id
    )
    SELECT id FROM opened UNION ALL SELECT id FROM closed
  `, [JSON.stringify(inactive), JSON.stringify(cleared)]);
  return rows.length > 0;
}

export class ConnectionAlertMonitor
{
  private readonly task: PeriodicTask;
  private readonly pool: pg.Pool;
  private readonly topics: TopicHub;
  private readonly parser: { url: URL; secret: string };

  constructor(
    pool: pg.Pool, topics: TopicHub, parser: { url: URL; secret: string }, report: (error: unknown) => void,
  )
  {
    this.pool = pool;
    this.topics = topics;
    this.parser = parser;
    this.task = new PeriodicTask(() => this.check(), report);
  }

  start(): void { this.task.start(); }
  close(): Promise<void> { return this.task.close(); }

  private async check(): Promise<void>
  {
    const snapshot = await readParserDiagnostics(this.parser.url, this.parser.secret);
    if(await reconcileConnectionAlerts(this.pool, snapshot)) await this.topics.publish(["alert", "dashboard"]);
    if(await reconcileOutputAlerts(this.pool, snapshot)) await this.topics.publish(["alert", "dashboard"]);
  }
}
