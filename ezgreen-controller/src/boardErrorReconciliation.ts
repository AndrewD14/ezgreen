import { randomUUID } from "node:crypto";
import type pg from "pg";
import { boardAlert, boardAlertTopics, insertBoardErrorAlert } from "./parserBoardAlert.ts";
import { PeriodicTask } from "./periodicTask.ts";
import type { TopicHub } from "./topics.ts";

interface ErrorRow
{
  id: string;
  device: string;
  scope: string;
  code: string;
  description: string;
  plant: number | null;
  plant_sensor_id: string | null;
  pump: number | null;
  target_type: string | null;
  target: string | null;
  target_is_database_id: boolean;
  detail: string | null;
  received_at: string | null;
  cleared_at: Date | null;
}

export class InvalidBoardErrorReport extends Error
{
  readonly errorId: string;

  constructor(errorId: string)
  {
    super("Invalid board error report");
    this.errorId = errorId;
  }
}

export async function reconcileBoardErrors(pool: pg.Pool): Promise<{ topics: string[]; failures: string[] }>
{
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN");
    transaction = true;
    const state = await client.query<{ baseline_id: string }>(
      "SELECT baseline_id FROM parser_error_reconciliation_state WHERE singleton = true",
    );
    if(!state.rows[0]) throw new Error("Missing board-error reconciliation baseline");
    const { rows } = await client.query<ErrorRow>(`
      SELECT e.id, e.device, e.scope, e.code, e.description, e.plant, e.plant_sensor_id::text AS plant_sensor_id,
        e.pump, e.target_type,
        e.target::text AS target, e.target_is_database_id, e.detail,
        CASE WHEN isfinite(e.received_at) THEN
          to_char(e.received_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')
        END AS received_at, e.cleared_at
      FROM device_errors e
      WHERE e.id > $1::bigint AND NOT EXISTS (
        SELECT 1 FROM parser_error_reconciliation_receipts r WHERE r.error_id = e.id
      )
      ORDER BY e.id LIMIT 50 FOR UPDATE OF e SKIP LOCKED
    `, [state.rows[0].baseline_id]);
    const topics = new Set<string>();
    const failures: string[] = [];
    for(const row of rows)
    {
      const at = row.received_at && Number.isFinite(Date.parse(row.received_at)) ? row.received_at : null;
      const sensorId = row.plant_sensor_id === null ? null : Number(row.plant_sensor_id);
      const targetId = row.target === null ? null : Number(row.target);
      const event = at ? boardAlert({
        eventId: randomUUID(), type: "alert", source: "board", board: row.device, kind: "error",
        key: `error:${row.code}`, message: row.description, at,
        detail: { kind: "error", scope: row.scope, code: row.code, description: row.description,
          plant: row.plant, sensorId, pump: row.pump, target: row.target_type, targetId, detail: row.detail },
      }) : null;
      if(!event) failures.push(row.id);
      else if(row.cleared_at === null && await insertBoardErrorAlert(client, event, row.target_is_database_id))
      {
        topics.add("alert");
        for(const topic of boardAlertTopics(event.detail.scope)) topics.add(topic);
      }
      await client.query("INSERT INTO parser_error_reconciliation_receipts (error_id, failure) VALUES ($1, $2)",
        [row.id, event ? null : "Invalid board error report"]);
    }
    await client.query("COMMIT");
    transaction = false;
    return { topics: [...topics], failures };
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[controller] board-error reconciliation rollback failed:", error instanceof Error ? error.message : error);
      }
    }
    client.release(discard);
  }
}

export class BoardErrorMonitor
{
  private readonly task: PeriodicTask;

  constructor(pool: pg.Pool, topics: TopicHub, report: (error: unknown) => void)
  {
    this.task = new PeriodicTask(async () => {
      const result = await reconcileBoardErrors(pool);
      for(const id of result.failures) report(new InvalidBoardErrorReport(id));
      if(result.topics.length) await topics.publish(result.topics);
    }, report);
  }

  start(): void { this.task.start(); }
  close(): Promise<void> { return this.task.close(); }
}
