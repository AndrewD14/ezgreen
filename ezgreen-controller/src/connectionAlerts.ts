import type pg from "pg";
import { readParserDiagnostics, type ParserSnapshot } from "./parserDiagnostics.ts";
import type { TopicHub } from "./topics.ts";

export async function reconcileConnectionAlerts(pool: pg.Pool, snapshot: ParserSnapshot): Promise<boolean>
{
  const offline = snapshot.boards.filter((board) => !board.maintenanceDisabled && board.status === "disconnected")
    .map((board) => board.device);
  const online = snapshot.boards.filter((board) => !board.maintenanceDisabled && board.status === "connected")
    .map((board) => board.device);
  const { rows } = await pool.query<{ id: string }>(`
    WITH current_offline AS (
      SELECT b.id, b.name, event.at
      FROM boards b JOIN LATERAL (
        SELECT event, at FROM connection_events WHERE device = b.name ORDER BY id DESC LIMIT 1
      ) event ON event.event = 'disconnected'
      WHERE b.name = ANY($1::text[]) AND b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
    ), opened AS (
      INSERT INTO alerts (kind, message, board_id, opened_at, parser_disconnection_board)
      SELECT 'disconnection', name || ': board disconnected', id, at, name FROM current_offline
      ON CONFLICT (parser_disconnection_board)
        WHERE parser_disconnection_board IS NOT NULL AND closed_at IS NULL DO NOTHING
      RETURNING id
    ), closed AS (
      UPDATE alerts a SET closed_at = GREATEST(a.opened_at, now()), closing_reason = 'board_reconnected'
      FROM boards b
      WHERE a.parser_disconnection_board = b.name AND a.closed_at IS NULL
        AND b.name = ANY($2::text[]) AND b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
      RETURNING a.id
    )
    SELECT id FROM opened UNION ALL SELECT id FROM closed
  `, [offline, online]);
  return rows.length > 0;
}

export class ConnectionAlertMonitor
{
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<void> | null = null;
  private stopped = false;
  private readonly pool: pg.Pool;
  private readonly topics: TopicHub;
  private readonly parser: { url: URL; secret: string };
  private readonly report: (error: unknown) => void;

  constructor(
    pool: pg.Pool, topics: TopicHub, parser: { url: URL; secret: string }, report: (error: unknown) => void,
  )
  {
    this.pool = pool;
    this.topics = topics;
    this.parser = parser;
    this.report = report;
  }

  start(): void
  {
    if(this.timer || this.stopped) throw new Error("Connection alert monitor cannot be started");
    const request = (): void => {
      if(this.active) return;
      this.active = this.check().catch(this.report).finally(() => { this.active = null; });
    };
    request();
    this.timer = setInterval(request, 5000);
    this.timer.unref();
  }

  async close(): Promise<void>
  {
    this.stopped = true;
    if(this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.active;
  }

  private async check(): Promise<void>
  {
    const snapshot = await readParserDiagnostics(this.parser.url, this.parser.secret);
    if(await reconcileConnectionAlerts(this.pool, snapshot)) await this.topics.publish(["alert"]);
  }
}
