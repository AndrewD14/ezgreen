import { randomUUID } from "node:crypto";
import { link, mkdir, open, stat, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type pg from "pg";

interface RetentionTable
{
  name: string;
  timestampColumn: string;
  move?: boolean;
  filter?: string;
}

export const RETENTION_TABLES: readonly RetentionTable[] = [
  { name: "plant_moisture", timestampColumn: "received_at" },
  { name: "temperature", timestampColumn: "received_at" },
  { name: "humidity", timestampColumn: "received_at" },
  { name: "luminosity", timestampColumn: "received_at" },
  { name: "equipment_state_readings", timestampColumn: "received_at" },
  { name: "water_level_readings", timestampColumn: "received_at" },
  { name: "device_information_replies", timestampColumn: "received_at" },
  { name: "window_automatic_readings", timestampColumn: "received_at" },
  { name: "connection_events", timestampColumn: "at" },
  { name: "unparsed_messages", timestampColumn: "received_at" },
  { name: "device_errors", timestampColumn: "received_at", filter: `cleared_at IS NOT NULL AND (
    id <= (SELECT baseline_id FROM parser_error_reconciliation_state WHERE singleton = true)
    OR EXISTS (SELECT 1 FROM parser_error_reconciliation_receipts WHERE error_id = device_errors.id)
  )` },
  { name: "alerts", timestampColumn: "opened_at", filter: "closed_at IS NOT NULL" },
  { name: "board_configuration_events", timestampColumn: "received_at", move: false },
  { name: "window_position_readings", timestampColumn: "received_at" },
  { name: "parser_initialization_status", timestampColumn: "observed_at", move: false },
  { name: "parser_daily_schedule_status", timestampColumn: "observed_at", move: false },
  { name: "parser_schedule_observations", timestampColumn: "observed_at", move: false },
  { name: "parser_schedule_status_events", timestampColumn: "observed_at" },
  { name: "window_automatic_transitions", timestampColumn: "created_at", move: false },
  { name: "parser_command_outcomes", timestampColumn: "occurred_at" },
];

function utcDateKey(now: Date): string
{
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

function identifier(value: string): string
{
  if(!/^[a-z][a-z0-9_]*$/.test(value)) throw new Error("Invalid retention table name");
  return `"${value}"`;
}

function safeArchivePath(base: string, table: string, year: number): string
{
  const directory = resolve(base, table, String(year));
  const baseResolved = resolve(base);
  if(dirname(dirname(directory)) !== baseResolved) throw new Error("Archive path escaped the configured base directory");
  return directory;
}

async function syncDirectory(path: string): Promise<void>
{
  if(process.platform === "win32") return;
  const directory = await open(path, "r");
  try { await directory.sync(); }
  finally { await directory.close(); }
}

export class DataRetentionTask
{
  private timer: NodeJS.Timeout | null = null;
  private active: Promise<void> | null = null;
  private stopped = false;
  private readonly pool: pg.Pool;
  private readonly archiveDirectory: string;
  private readonly report: (error: unknown) => void;

  constructor(
    pool: pg.Pool,
    archiveDirectory: string,
    report: (error: unknown) => void,
  )
  {
    this.pool = pool;
    this.archiveDirectory = archiveDirectory;
    this.report = report;
  }

  start(): void
  {
    if(this.timer || this.stopped) throw new Error("Data retention task cannot be started");
    const request = (): void => {
      if(this.active) return;
      this.active = this.run(new Date()).catch(this.report).finally(() => { this.active = null; });
    };
    request();
    this.timer = setInterval(request, 24 * 60 * 60 * 1000);
    this.timer.unref();
  }

  async close(): Promise<void>
  {
    this.stopped = true;
    if(this.timer) clearInterval(this.timer);
    this.timer = null;
    await this.active;
  }

  async run(now = new Date()): Promise<void>
  {
    if(now.getUTCDate() === 1)
      await this.archiveMonthly(now);
    if([1, 5, 9].includes(now.getUTCMonth() + 1))
      await this.exportQuarterly(now);
  }

  private async archiveMonthly(now: Date): Promise<void>
  {
    const runKey = utcDateKey(now);
    for(const table of RETENTION_TABLES)
    {
      if(table.move === false) continue;
      const client = await this.pool.connect();
      let discard = false;
      try
      {
        await client.query("BEGIN");
        await client.query("SET LOCAL TIME ZONE 'UTC'");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`retention:${table.name}`]);
        const existing = await client.query<{ present: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM archive_runs
            WHERE run_type = 'archive' AND run_key = $1 AND table_name = $2
          ) AS present
        `, [runKey, table.name]);
        if(!existing.rows[0]?.present)
        {
          const source = identifier(table.name);
          const archive = identifier(`archive_${table.name}`);
          const timestamp = identifier(table.timestampColumn);
          await client.query(`
            WITH moved AS (
              DELETE FROM ${source}
              WHERE ${timestamp} < now() - INTERVAL '6 months'
                ${table.filter ? `AND (${table.filter})` : ""}
              RETURNING *
            )
            INSERT INTO ${archive}
            SELECT moved.*, now() AS archived_at FROM moved
          `);
          await client.query(`
            INSERT INTO archive_runs (run_type, run_key, table_name)
            VALUES ('archive', $1, $2)
          `, [runKey, table.name]);
        }
        await client.query("COMMIT");
      }
      catch(error)
      {
        try { await client.query("ROLLBACK"); }
        catch(rollbackError)
        {
          discard = true;
          throw new AggregateError([error, rollbackError], "Retention archive and rollback failed");
        }
        throw error;
      }
      finally
      {
        client.release(discard);
      }
    }
  }

  private async exportQuarterly(now: Date): Promise<void>
  {
    const runKey = utcDateKey(now);
    for(const table of RETENTION_TABLES)
    {
      const archive = identifier(`archive_${table.name}`);
      const timestamp = identifier(table.timestampColumn);
      const client = await this.pool.connect();
      let discard = false;
      try
      {
        await client.query("BEGIN");
        await client.query("SET LOCAL TIME ZONE 'UTC'");
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [`retention:${table.name}`]);
        const existingRun = await client.query<{ present: boolean }>(`
          SELECT EXISTS (
            SELECT 1 FROM archive_runs
            WHERE run_type = 'export' AND run_key = $1 AND table_name = $2
          ) AS present
        `, [runKey, table.name]);
        if(!existingRun.rows[0]?.present)
        {
          const years = await client.query<{ year: number }>(`
            SELECT DISTINCT extract(year FROM ${timestamp} AT TIME ZONE 'UTC')::integer AS year
            FROM ${archive}
            WHERE ${timestamp} < now() - INTERVAL '1 year'
            ORDER BY year
          `);
          for(const { year } of years.rows)
          {
            const rows = await client.query<{ tupleId: string; json: string }>(`
              SELECT ctid::text AS "tupleId", row_to_json(a)::text AS json
              FROM ${archive} AS a
              WHERE ${timestamp} < now() - INTERVAL '1 year'
                AND extract(year FROM ${timestamp} AT TIME ZONE 'UTC')::integer = $1
              ORDER BY ${timestamp}
              FOR UPDATE
            `, [year]);
            if(!rows.rows.length) continue;
            const directory = safeArchivePath(this.archiveDirectory, table.name, year);
            if(!(await stat(this.archiveDirectory)).isDirectory())
              throw new Error("Archive base path must be an existing directory");
            await mkdir(directory, { recursive: true, mode: 0o700 });
            const basename = `${table.name}-${now.toISOString().slice(0, 10)}-${randomUUID()}.jsonl`;
            const file = join(directory, basename);
            const temporary = join(directory, `.${basename}.tmp`);
            const handle = await open(temporary, "wx", 0o600);
            let failure: unknown;
            try
            {
              try
              {
                await handle.writeFile(`${JSON.stringify({ table: table.name, archiveRunAt: now.toISOString(), year, rowCount: rows.rows.length })}\n`);
                for(const row of rows.rows) await handle.writeFile(`${row.json}\n`);
                await handle.sync();
              }
              finally { await handle.close(); }
              await link(temporary, file);
              await syncDirectory(directory);
              await syncDirectory(dirname(directory));
              await syncDirectory(this.archiveDirectory);
            }
            catch(error) { failure = error; throw error; }
            finally
            {
              try { await unlink(temporary); }
              catch(error)
              {
                if(failure !== undefined) throw new AggregateError([failure, error], "Export and temporary file cleanup failed");
                throw error;
              }
            }
            const deleted = await client.query(`
              DELETE FROM ${archive} WHERE ctid = ANY($1::tid[])
            `, [rows.rows.map((row) => row.tupleId)]);
            if(deleted.rowCount !== rows.rows.length) throw new Error("Exported archive row count changed");
          }
          await client.query(`
            INSERT INTO archive_runs (run_type, run_key, table_name)
            VALUES ('export', $1, $2)
          `, [runKey, table.name]);
        }
        await client.query("COMMIT");
      }
      catch(error)
      {
        try { await client.query("ROLLBACK"); }
        catch(rollbackError)
        {
          discard = true;
          throw new AggregateError([error, rollbackError], "Retention export and rollback failed");
        }
        throw error;
      }
      finally { client.release(discard); }
    }
  }
}
