import type pg from "pg";
import { PeriodicTask } from "./periodicTask.ts";
import type { TopicHub } from "./topics.ts";

export async function reconcileConfigurationAlerts(pool: pg.Pool): Promise<boolean>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    await client.query("SELECT pg_advisory_xact_lock(20261227, 1)");
    const { rows } = await client.query<{ id: string; device: string; state: "default" | "configured" }>(`
      SELECT e.id, e.device, e.state FROM board_configuration_events e
      WHERE NOT EXISTS (SELECT 1 FROM parser_configuration_reconciliation_receipts r WHERE r.event_id = e.id)
      ORDER BY e.id LIMIT 50
    `);
    let changed = false;
    for(const event of rows)
    {
      if(event.state === "default")
      {
        const result = await client.query(`
          INSERT INTO alerts (kind, message, board_id, opened_at, parser_default_configuration_board)
          SELECT 'board', $1, (SELECT id FROM boards WHERE name = $2 AND deleted_at IS NULL), received_at, $2
          FROM board_configuration_events WHERE id = $3
          ON CONFLICT (parser_default_configuration_board)
            WHERE parser_default_configuration_board IS NOT NULL AND closed_at IS NULL DO NOTHING
          RETURNING id
        `, [`${event.device}: board is using its default configuration`, event.device, event.id]);
        changed ||= (result.rowCount ?? 0) > 0;
      }
      else
      {
        const result = await client.query(`
          UPDATE alerts SET closed_at = GREATEST(opened_at, (SELECT received_at FROM board_configuration_events WHERE id = $2)),
            closing_reason = 'configuration_applied'
          WHERE parser_default_configuration_board = $1 AND closed_at IS NULL RETURNING id
        `, [event.device, event.id]);
        changed ||= (result.rowCount ?? 0) > 0;
      }
      await client.query("INSERT INTO parser_configuration_reconciliation_receipts (event_id) VALUES ($1)", [event.id]);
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
        console.error("[controller] configuration reconciliation rollback failed:", error instanceof Error ? error.message : error);
      }
    }
    client.release(discard);
  }
}

export class ConfigurationAlertMonitor
{
  private readonly task: PeriodicTask;

  constructor(pool: pg.Pool, topics: TopicHub, report: (error: unknown) => void)
  {
    this.task = new PeriodicTask(async () => {
      if(await reconcileConfigurationAlerts(pool)) await topics.publish(["alert"]);
    }, report);
  }

  start(): void { this.task.start(); }
  close(): Promise<void> { return this.task.close(); }
}
