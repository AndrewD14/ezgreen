import { mkdir, open, rename, stat } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type pg from "pg";

interface RetentionTable
{
  name: string;
  timestampColumn: string;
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
  { name: "device_errors", timestampColumn: "received_at" },
  { name: "alerts", timestampColumn: "opened_at" },
  { name: "board_configuration_events", timestampColumn: "received_at" },
  { name: "window_position_readings", timestampColumn: "received_at" },
  { name: "parser_initialization_status", timestampColumn: "observed_at" },
  { name: "parser_daily_schedule_status", timestampColumn: "observed_at" },
  { name: "parser_schedule_observations", timestampColumn: "observed_at" },
  { name: "parser_schedule_status_events", timestampColumn: "observed_at" },
  { name: "window_automatic_transitions", timestampColumn: "created_at" },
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

export async function fileExists(path: string): Promise<boolean>
{
  try { await stat(path); return true; }
  catch(error)
  {
    if(error instanceof Error && "code" in error && error.code === "ENOENT") return false;
    throw error;
  }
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
      const client = await this.pool.connect();
      try
      {
        await client.query("BEGIN");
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
            INSERT INTO ${archive} SELECT source.*, now() AS archived_at
            FROM ${source} AS source
            WHERE source.${timestamp} < now() - INTERVAL '6 months'
          `);
          await client.query(`
            DELETE FROM ${source}
            WHERE ${timestamp} < now() - INTERVAL '6 months'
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
        try { await client.query("ROLLBACK"); } catch {}
        throw error;
      }
      finally
      {
        client.release();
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
      const existingRun = await this.pool.query<{ present: boolean }>(`
        SELECT EXISTS (
          SELECT 1 FROM archive_runs
          WHERE run_type = 'export' AND run_key = $1 AND table_name = $2
        ) AS present
      `, [runKey, table.name]);
      if(existingRun.rows[0]?.present) continue;

      const years = await this.pool.query<{ year: number }>(`
        SELECT DISTINCT extract(year FROM ${timestamp})::integer AS year
        FROM ${archive}
        WHERE ${timestamp} < now() - INTERVAL '1 year'
        ORDER BY year
      `);
      for(const yearRow of years.rows)
      {
        const year = yearRow.year;
        const rows = await this.pool.query<Record<string, unknown>>(`
          SELECT * FROM ${archive}
          WHERE ${timestamp} < now() - INTERVAL '1 year'
            AND extract(year FROM ${timestamp})::integer = $1
          ORDER BY ${timestamp}
        `, [year]);
        if(!rows.rows.length) continue;
        const directory = safeArchivePath(this.archiveDirectory, table.name, year);
        await mkdir(directory, { recursive: true, mode: 0o700 });
        const date = now.toISOString().slice(0, 10);
        const file = join(directory, `archive-${date}.jsonl`);
        if(!await fileExists(file))
        {
          const temporary = join(directory, `.archive-${process.pid}-${now.getTime()}.tmp`);
          const handle = await open(temporary, "w", 0o600);
          try
          {
            await handle.write(`{"table":${JSON.stringify(table.name)},"archiveRunAt":${JSON.stringify(now.toISOString())},"year":${year},"rowCount":${rows.rows.length}}\n`);
            for(const row of rows.rows)
              await handle.write(`${JSON.stringify(row)}\n`);
            await handle.sync();
          }
          finally
          {
            await handle.close();
          }
          await rename(temporary, file);
        }

        const client = await this.pool.connect();
        try
        {
          await client.query("BEGIN");
          await client.query(`
            DELETE FROM ${archive}
            WHERE ${timestamp} < now() - INTERVAL '1 year'
              AND extract(year FROM ${timestamp})::integer = $1
          `, [year]);
          await client.query(`
            INSERT INTO archive_runs (run_type, run_key, table_name)
            VALUES ('export', $1, $2)
            ON CONFLICT (run_type, run_key, table_name) DO NOTHING
          `, [runKey, table.name]);
          await client.query("COMMIT");
        }
        catch(error)
        {
          try { await client.query("ROLLBACK"); } catch {}
          throw error;
        }
        finally
        {
          client.release();
        }
      }
      if(!years.rows.length)
      {
        await this.pool.query(`
          INSERT INTO archive_runs (run_type, run_key, table_name)
          VALUES ('export', $1, $2)
          ON CONFLICT (run_type, run_key, table_name) DO NOTHING
        `, [runKey, table.name]);
      }
    }
  }
}
