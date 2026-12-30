import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseSettings } from "../scripts/database.mjs";
import { createPool } from "../src/db.ts";
import { DataRetentionTask } from "../src/dataRetention.ts";

const root = fileURLToPath(new URL("../", import.meta.url));

describe.skipIf(process.env.RUN_DATABASE_INTEGRATION !== "1")("data retention with PostgreSQL", () =>
{
  const database = `retention_${randomUUID().replaceAll("-", "")}_e2e`;
  let admin: pg.Client;
  let pool: pg.Pool;
  let directory: string;
  let created = false;

  beforeAll(async () =>
  {
    try { process.loadEnvFile(join(root, ".env")); }
    catch(error)
    {
      if(!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    const settings = databaseSettings();
    admin = new pg.Client({ ...settings, database: "postgres",
      user: process.env.E2E_ADMIN_USER || settings.user, password: process.env.E2E_ADMIN_PASSWORD || settings.password });
    await admin.connect();
    if((await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database])).rowCount)
      throw new Error("Refusing to use an existing test database");
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(database)} OWNER ${pg.escapeIdentifier(settings.user)}`);
    created = true;
    const migration = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
      cwd: root, env: { ...process.env, PGDB: database }, encoding: "utf8",
    });
    if(migration.status !== 0) throw new Error(`Test database migration failed: ${migration.stderr}`);
    pool = createPool({ ...settings, database });
    directory = await mkdtemp(join(tmpdir(), "ezgreen-retention-"));
  }, 30000);

  afterAll(async () =>
  {
    if(pool) await pool.end();
    if(created) await admin.query(`DROP DATABASE ${pg.escapeIdentifier(database)}`);
    if(admin) await admin.end();
    if(directory) await rm(directory, { recursive: true, force: true });
  }, 30000);

  it("moves only eligible history while retaining active state", async () =>
  {
    const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('retention-board', 'plant', 'retention-port', 1000000) RETURNING id`)).rows[0].id;
    await pool.query(`INSERT INTO parser_initialization_status (board_id, state, observed_at)
      VALUES ($1, 'initialized', '2001-01-01Z')`, [board]);
    await pool.query(`INSERT INTO alerts (kind, message, opened_at, closed_at)
      VALUES ('old-open', 'open', '2001-01-01Z', NULL),
             ('old-closed', 'closed', '2001-01-01Z', '2001-02-01Z')`);
    const errors = await pool.query<{ id: string; description: string }>(`
      INSERT INTO device_errors (device, scope, code, description, received_at, cleared_at)
      VALUES ('retention-board', 'plant', 'P007', 'open-error', '2001-01-01Z', NULL),
             ('retention-board', 'plant', 'P007', 'cleared-pending', '2001-01-01Z', '2001-02-01Z'),
             ('retention-board', 'plant', 'P007', 'cleared-processed', '2001-01-01Z', '2001-02-01Z')
      RETURNING id, description
    `);
    await pool.query("INSERT INTO parser_error_reconciliation_receipts (error_id) VALUES ($1)",
      [errors.rows.find((row) => row.description === "cleared-processed")?.id]);
    await pool.query(`INSERT INTO temperature (device, zone, value, device_time, received_at)
      VALUES ('old-reading', 1, 50, 9007199254740993, '2001-01-01Z')`);
    await pool.query(`
      CREATE FUNCTION retention_test_source_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.device = 'old-reading' THEN
          INSERT INTO temperature (device, zone, value, device_time, received_at)
          VALUES ('late-source-reading', 1, 51, 1, '2001-01-01Z');
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER retention_test_source_insert BEFORE INSERT ON archive_temperature
        FOR EACH ROW EXECUTE FUNCTION retention_test_source_insert();
    `);
    const task = new DataRetentionTask(pool, directory, () => {});
    await task.run(new Date("2026-02-01T00:00:00Z"));
    expect((await pool.query("SELECT kind FROM alerts ORDER BY kind")).rows).toEqual([{ kind: "old-open" }]);
    expect((await pool.query("SELECT kind FROM archive_alerts")).rows).toEqual([{ kind: "old-closed" }]);
    expect((await pool.query("SELECT description FROM device_errors ORDER BY description")).rows)
      .toEqual([{ description: "cleared-pending" }, { description: "open-error" }]);
    expect((await pool.query("SELECT description FROM archive_device_errors")).rows)
      .toEqual([{ description: "cleared-processed" }]);
    expect((await pool.query("SELECT state FROM parser_initialization_status")).rows).toEqual([{ state: "initialized" }]);
    expect((await pool.query("SELECT device FROM temperature")).rows).toEqual([{ device: "late-source-reading" }]);
    expect((await pool.query("SELECT device FROM archive_temperature")).rows).toEqual([{ device: "old-reading" }]);
  });

  it("retains rows after export failure and deletes only the rows actually written", async () =>
  {
    await pool.query(`INSERT INTO archive_temperature (device, zone, value, device_time, received_at)
      VALUES ('second-year', 1, 52, 1, '2002-01-01Z')`);
    const folder = join(directory, "temperature");
    await mkdir(folder, { recursive: true });
    const blocked = join(folder, "2002");
    await writeFile(blocked, "not a directory");
    const task = new DataRetentionTask(pool, directory, () => {});
    const run = new Date("2026-05-15T00:00:00Z");
    await expect(task.run(run)).rejects.toThrow();
    expect((await pool.query("SELECT device FROM archive_temperature ORDER BY device")).rows)
      .toEqual([{ device: "old-reading" }, { device: "second-year" }]);
    expect((await pool.query(`SELECT 1 FROM archive_runs
      WHERE run_type = 'export' AND run_key = '2026-05' AND table_name = 'temperature'`)).rowCount).toBe(0);
    const firstFiles = await readdir(join(folder, "2001"));
    expect(firstFiles).toHaveLength(1);
    const oldFile = "archive-2026-05-15.jsonl";
    await writeFile(join(folder, "2001", oldFile), "existing file");
    await unlink(blocked);
    await pool.query(`
      CREATE FUNCTION retention_test_concurrent_insert() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF OLD.device = 'old-reading' THEN
          INSERT INTO archive_temperature (device, zone, value, device_time, received_at)
          VALUES ('late-reading', 1, 51, 1, '2001-01-01Z');
        END IF;
        RETURN OLD;
      END $$;
      CREATE TRIGGER retention_test_insert BEFORE DELETE ON archive_temperature
        FOR EACH ROW EXECUTE FUNCTION retention_test_concurrent_insert();
    `);
    await task.run(run);
    expect((await pool.query("SELECT device FROM archive_temperature")).rows).toEqual([{ device: "late-reading" }]);
    const files = (await readdir(join(folder, "2001"))).filter((file) => file !== oldFile);
    expect(files).toHaveLength(2);
    expect(files).toContain(firstFiles[0]);
    expect(await readFile(join(folder, "2001", oldFile), "utf8")).toBe("existing file");
    const contents = await Promise.all(files.map((file) => readFile(join(folder, "2001", file), "utf8")));
    expect(contents.every((content) => content.includes('"device":"old-reading"'))).toBe(true);
    expect(contents.every((content) => content.includes('"device_time":9007199254740993'))).toBe(true);
    expect(contents.every((content) => !content.includes('"device":"late-reading"'))).toBe(true);
    expect(await readdir(join(folder, "2002"))).toHaveLength(1);
    await task.run(run);
    expect((await pool.query("SELECT device FROM archive_temperature")).rows).toEqual([{ device: "late-reading" }]);
  }, 30000);
});
