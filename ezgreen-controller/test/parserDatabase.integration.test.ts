import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { resetE2eDatabase } from "../scripts/e2e-reset-runner.mjs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { databaseSettings } from "../scripts/database.mjs";
import { ParserEventStore } from "../src/parser/eventStore.ts";
import type { ReadingSink } from "ezgreen-parser/events";
import { messageKey, parseMessage } from "../../ezgreen-parser/src/serial/serialProtocol.js";
import { formatCommand } from "../../ezgreen-parser/src/serial/commands.js";
import { Collector } from "../../ezgreen-parser/src/collector.js";
import { E2E_BOARDS, Simulator } from "../../ezgreen-parser/src/simulator/simulator.js";
import { EventProcessor } from "../../ezgreen-parser/src/notifications/eventProcessor.js";
import { NotificationClient, type ParserNotification } from "../../ezgreen-parser/src/notifications/client.js";
import { loadSchedulePlan } from "../src/sun/schedules.ts";
import { utcDay, SunTimesUpdater } from "../src/sun/sunTimes.ts";
import { loadBoardRegistry } from "../src/parser/boardRegistry.ts";
import { loadPlantConfiguration } from "../src/parser/plantConfiguration.ts";
import { loadEnvironmentConfiguration, loadEnvironmentHardware } from "../src/parser/environmentHardware.ts";
import { BoardConfigurationCache } from "../src/parser/configurationCache.ts";
import { reconcileOutputAlerts } from "../src/connectionAlerts.ts";
import type { ParserSnapshot } from "../src/parserDiagnostics.ts";
import { createServer as createControllerServer } from "../src/server.ts";
import { loadWindowConfiguration } from "../src/parser/windowConfiguration.ts";
import { liveTemperatureSchedule } from "../src/windowSchedule.ts";
import { ParserControllerClient } from "../../ezgreen-parser/src/controller/client.js";
import { RecoveryJournal } from "../../ezgreen-parser/src/recovery/journal.js";
import { RecoveryQueue } from "../../ezgreen-parser/src/recovery/queue.js";
import type { RecoveryEvent } from "../../ezgreen-parser/src/recovery/record.js";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const controllerRoot = fileURLToPath(new URL("../", import.meta.url));
const utcMinutes = (date: Date): number => date.getUTCHours() * 60 + date.getUTCMinutes();
const utcSchedule = (zone: number, sunrise: Date, sunset: Date): string =>
  `Tt;${zone};${sunrise.getUTCHours()};${sunrise.getUTCMinutes()};${sunset.getUTCHours()};${sunset.getUTCMinutes()}`;

describe.skipIf(!enabled)("database migrations", () =>
{
  const suffix = randomUUID().replaceAll("-", "");
  const databases = [`fresh_${suffix}_e2e`, `legacy_${suffix}_e2e`, `invalid_${suffix}_e2e`, `seed_${suffix}_e2e`, `schedule_${suffix}_e2e`, `registry_${suffix}_e2e`, `plant_${suffix}_e2e`];
  const created: string[] = [];
  let settings: ReturnType<typeof databaseSettings>;
  let admin: pg.Client;

  function runScript(script: string, env: NodeJS.ProcessEnv, args: string[] = [])
  {
    const result = runScriptProcess(script, env, args);
    expect(result.status, result.stderr).toBe(0);
    return result;
  }

  function runScriptProcess(script: string, env: NodeJS.ProcessEnv, args: string[] = [])
  {
    const result = spawnSync(process.execPath, [script, ...args], { cwd: controllerRoot, env, encoding: "utf8" });
    if(result.error) throw result.error;
    return result;
  }

  async function connect(database: string)
  {
    const client = new pg.Client({ ...settings, database });

    await client.connect();
    return client;
  }

  beforeAll(async () =>
  {
    try { process.loadEnvFile(resolve(controllerRoot, ".env")); }
    catch(error)
    {
      if(!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    settings = databaseSettings();
    admin = new pg.Client({
      ...settings,
      database: "postgres",
      user: process.env.E2E_ADMIN_USER || settings.user,
      password: process.env.E2E_ADMIN_PASSWORD || settings.password,
    });
    await admin.connect();

    for(const database of databases)
    {
      const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);

      if(exists.rowCount) throw new Error(`Refusing to use existing test database ${database}`);
      runScript("scripts/create-e2e-db.mjs", { ...process.env, E2E_DB_NAME: database });
      created.push(database);
    }
  }, 30000);

  afterAll(async () =>
  {
    if(!admin) return;
    try
    {
      for(const database of created)
      {
        await admin.query(`DROP DATABASE ${pg.escapeIdentifier(database)}`);
      }
    }
    finally
    {
      await admin.end();
    }
  }, 30000);

  it("creates the schema on an empty database and runs only once", async () =>
  {
    const env = { ...process.env, PGDB: databases[0] };

    runScript("scripts/migrate.mjs", env);
    runScript("scripts/migrate.mjs", env);
    const client = await connect(databases[0]);
    try
    {
      const tables = await client.query("SELECT to_regclass('public.plants') AS plants, to_regclass('public.device_errors') AS errors");
      const applied = await client.query("SELECT version FROM schema_migrations ORDER BY version");
      const expectedVersions = (await readdir(join(controllerRoot, "sql", "migrations")))
        .filter((name) => name.endsWith(".sql")).map((name) => ({ version: name.slice(0, 3) })).sort((a, b) => a.version.localeCompare(b.version));

      expect(tables.rows[0]).toEqual({ plants: "plants", errors: "device_errors" });
      expect(expectedVersions.length).toBeGreaterThanOrEqual(43);
      expect(applied.rows).toEqual(expectedVersions);
      const defaultPlant = await client.query(`INSERT INTO plants (name, device, plant)
        VALUES ('default-watering', 'default-watering-board', 1) RETURNING watering_enabled`);
      expect(defaultPlant.rows).toEqual([{ watering_enabled: false }]);
      const enabledPlant = await client.query(`INSERT INTO plants (name, device, plant, watering_enabled)
        VALUES ('enabled-watering', 'default-watering-board', 2, true) RETURNING watering_enabled`);
      expect(enabledPlant.rows).toEqual([{ watering_enabled: true }]);
      await client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('plant-1', 'plant', '/dev/ttyP1MCU', 1000000)");
      await expect(client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('plant-1', 'plant', '/dev/ttyP2MCU', 1000000)")).rejects.toThrow();
      await expect(client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('plant-2', 'plant', '/dev/ttyP1MCU', 1000000)")).rejects.toThrow();
      await expect(client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('invalid', 'other', '/dev/test', 1000000)")).rejects.toThrow();
      await expect(client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('invalid', 'plant', '/dev/test', 0)")).rejects.toThrow();
      const board = await client.query("SELECT enabled, maintenance_disabled FROM boards WHERE name = 'plant-1'");
      expect(board.rows).toEqual([{ enabled: true, maintenance_disabled: false }]);
      await client.query("UPDATE boards SET deleted_at = now() WHERE name = 'plant-1'");
      await client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('plant-1', 'plant', '/dev/ttyP1MCU', 1000000)");
      await expect(client.query("UPDATE boards SET deleted_at = NULL WHERE deleted_at IS NOT NULL")).rejects.toThrow();
      const currentBoard = await client.query("SELECT id FROM boards WHERE deleted_at IS NULL");
      await client.query("UPDATE boards SET plant_read_interval_seconds = 60 WHERE id = $1", [currentBoard.rows[0].id]);
      await expect(client.query("UPDATE boards SET plant_read_interval_seconds = -1 WHERE id = $1", [currentBoard.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO board_relay_expanders (board_id, serial_bus, expander_board, relay_count) VALUES ($1, 1, 2, 4)", [currentBoard.rows[0].id]);
      await expect(client.query("INSERT INTO board_relay_expanders (board_id, serial_bus, expander_board, relay_count) VALUES ($1, 1, 2, 4)", [currentBoard.rows[0].id])).rejects.toThrow();
      await client.query(`INSERT INTO devices
        (name, device_type, serial_bus, expander_board, relay, heater_stage_count, stage2_serial_bus, stage2_expander_board, stage2_relay)
        VALUES ('heater-config', 'heater', 1, 2, 3, 2, 1, 2, 4)`);
      await expect(client.query("UPDATE devices SET stage2_relay = NULL WHERE name = 'heater-config'")).rejects.toThrow();
      await expect(client.query("UPDATE devices SET heater_stage_count = NULL WHERE name = 'heater-config'")).rejects.toThrow();
      await expect(client.query("INSERT INTO devices (name, device_type, serial_bus, expander_board, relay, heater_stage_count) VALUES ('bad-fan', 'fan', 1, 2, 3, 1)")).rejects.toThrow();
      await client.query("UPDATE devices SET heater_stage_count = 1, stage2_serial_bus = NULL, stage2_expander_board = NULL, stage2_relay = NULL WHERE name = 'heater-config'");
      await client.query("INSERT INTO devices (name, device_type, board_id, serial_bus, expander_board, port) VALUES ('moisture', 'moisture_sensor', $1, 0, 0, 1)", [currentBoard.rows[0].id]);
      await client.query("INSERT INTO devices (name, device_type) VALUES ('spare', 'water_level_sensor')");
      const devices = await client.query("SELECT name, board_id FROM devices WHERE name IN ('moisture', 'spare') ORDER BY name");
      expect(devices.rows).toEqual([{ name: "moisture", board_id: currentBoard.rows[0].id }, { name: "spare", board_id: null }]);
      await expect(client.query("INSERT INTO devices (name, device_type) VALUES ('bad', 'unknown')")).rejects.toThrow();
      await expect(client.query("INSERT INTO devices (name, device_type, board_id) VALUES ('bad', 'fan', -1)")).rejects.toThrow();
      const zone = await client.query("INSERT INTO zones (name, board_id, zone_number) VALUES ('zone', $1, 1) RETURNING id", [currentBoard.rows[0].id]);
      await client.query("UPDATE zones SET day_heat_on = 65, day_heat_off = 70, day_cool_on = 80, day_cool_off = 75, climate_interval_ms = 4294967296 WHERE id = $1", [zone.rows[0].id]);
      await expect(client.query("UPDATE zones SET day_heat_on = 71 WHERE id = $1", [zone.rows[0].id])).rejects.toThrow();
      await expect(client.query("UPDATE zones SET day_humidity_target = 101 WHERE id = $1", [zone.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start) VALUES ($1, 'temperature', 'manual', '07:00', '20:00')", [zone.rows[0].id]);
      await client.query("UPDATE zone_schedules SET mode = 'automatic' WHERE zone_id = $1 AND schedule_type = 'temperature'", [zone.rows[0].id]);
      const schedule = await client.query("SELECT mode, manual_day_start::text, manual_night_start::text FROM zone_schedules WHERE zone_id = $1", [zone.rows[0].id]);
      expect(schedule.rows).toEqual([{ mode: "automatic", manual_day_start: "07:00:00", manual_night_start: "20:00:00" }]);
      await expect(client.query("INSERT INTO zone_schedules (zone_id, schedule_type, mode) VALUES ($1, 'humidity', 'manual')", [zone.rows[0].id])).rejects.toThrow();
      await expect(client.query("INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start) VALUES ($1, 'light', 'manual', '24:00', '20:00')", [zone.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO devices (name, device_type, board_id, assigned_zone_id) VALUES ('fan', 'fan', $1, $2)", [currentBoard.rows[0].id, zone.rows[0].id]);
      await client.query("UPDATE devices SET board_id = NULL WHERE name = 'fan'");
      const orphan = await client.query("SELECT board_id, assigned_zone_id FROM devices WHERE name = 'fan'");
      expect(orphan.rows).toEqual([{ board_id: null, assigned_zone_id: zone.rows[0].id }]);
      const plant = await client.query("INSERT INTO plants (name, device, plant, board_id) VALUES ('plant', 'plant-1', 1, $1) RETURNING id", [currentBoard.rows[0].id]);
      await client.query("UPDATE devices SET assigned_plant_id = $1 WHERE name = 'moisture'", [plant.rows[0].id]);
      await expect(client.query("INSERT INTO devices (name, device_type, assigned_plant_id) VALUES ('duplicate sensor', 'moisture_sensor', $1)", [plant.rows[0].id])).rejects.toThrow();
      await client.query("UPDATE plants SET deleted_at = now() WHERE name = 'plant'");
      const replacement = await client.query("INSERT INTO plants (name, device, plant, board_id) VALUES ('replacement', 'plant-1', 1, $1) RETURNING id", [currentBoard.rows[0].id]);
      await client.query("UPDATE devices SET assigned_plant_id = $1 WHERE name = 'moisture'", [replacement.rows[0].id]);
      await expect(client.query("UPDATE plants SET deleted_at = NULL WHERE name = 'plant'")).rejects.toThrow();
      const pump = await client.query("INSERT INTO devices (name, device_type) VALUES ('pump', 'water_pump') RETURNING id");
      await client.query("INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1, $3), ($2, $3)", [plant.rows[0].id, replacement.rows[0].id, pump.rows[0].id]);
      const assignments = await client.query("SELECT COUNT(*)::int AS count FROM plant_water_pumps WHERE pump_device_id = $1", [pump.rows[0].id]);
      expect(assignments.rows[0].count).toBe(2);
      await expect(client.query("INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1, $2)", [replacement.rows[0].id, pump.rows[0].id])).rejects.toThrow();
      await client.query("UPDATE plant_water_pumps SET deleted_at = now() WHERE plant_id = $1", [replacement.rows[0].id]);
      await client.query("INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1, $2)", [replacement.rows[0].id, pump.rows[0].id]);
      const assignmentHistory = await client.query("SELECT COUNT(*)::int AS count FROM plant_water_pumps WHERE plant_id = $1", [replacement.rows[0].id]);
      expect(assignmentHistory.rows[0].count).toBe(2);
      const windowBoard = await client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('window', 'window', '/dev/ttyWinMCU', 1000000) RETURNING id");
      await expect(client.query("UPDATE boards SET plant_read_interval_seconds = 60 WHERE id = $1", [windowBoard.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO window_boards (board_id, zone_id, return_to_automatic) VALUES ($1, $2, true)", [windowBoard.rows[0].id, zone.rows[0].id]);
      await client.query("INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature) VALUES ($1, 'front', true, true, 80, 70)", [windowBoard.rows[0].id]);
      await expect(client.query("UPDATE window_settings SET open_temperature = 65 WHERE board_id = $1 AND position = 'front'", [windowBoard.rows[0].id])).rejects.toThrow();
      await expect(client.query("INSERT INTO window_settings (board_id, position, automatic_open, automatic_close) VALUES ($1, 'front', true, true)", [windowBoard.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO window_position_readings (board_id, position, state, device_time) VALUES ($1, 'front', 'open', 1700000000)", [windowBoard.rows[0].id]);
      await expect(client.query("INSERT INTO window_position_readings (board_id, position, state, device_time) VALUES ($1, 'front', 'moving', 1700000000)", [windowBoard.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, stage, device_time) VALUES ($1, 1, 'heater', 'on', 2, 1700000000)", [currentBoard.rows[0].id]);
      await expect(client.query("INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, stage, device_time) VALUES ($1, 1, 'fan', 'on', 2, 1700000000)", [currentBoard.rows[0].id])).rejects.toThrow();
      await expect(client.query("INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, device_time) VALUES ($1, 1, 'heater', 'on', 1700000000)", [currentBoard.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO water_level_readings (board_id, sensor_number, value, device_time) VALUES ($1, 1, 4.5, 1700000000)", [currentBoard.rows[0].id]);
      await client.query("INSERT INTO device_information_replies (board_id, reply_type, source_number, fields, raw_line) VALUES ($1, 'dp', 1, '[20, 80]'::jsonb, 'dp;1;20;80')", [currentBoard.rows[0].id]);
      const user = await client.query("INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled) VALUES ('tester', true, 'C', false) RETURNING id");
      await client.query("INSERT INTO notification_preferences (user_id, category, enabled) VALUES ($1, 'test', false)", [user.rows[0].id]);
      await client.query("BEGIN");
      try
      {
        await client.query("CREATE TEMP TABLE notification_preferences (user_id bigint, category text, enabled boolean) ON COMMIT DROP");
        await client.query("INSERT INTO notification_preferences VALUES (1, 'plants', true)");
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "024_notification_closed_app.sql"), "utf8"));
        expect((await client.query("SELECT enabled, notify_while_closed FROM notification_preferences")).rows)
          .toEqual([{ enabled: true, notify_while_closed: null }]);
        await client.query(`CREATE TEMP TABLE alerts (
          label text, category text, parser_disconnection_board text, parser_inactive_board text, parser_error_source jsonb
        ) ON COMMIT DROP`);
        await client.query(`INSERT INTO alerts VALUES
          ('disconnect', NULL, 'board', NULL, NULL),
          ('inactive', NULL, NULL, 'board', NULL),
          ('sensor', NULL, NULL, NULL, '{"code":"E024"}'),
          ('zone', NULL, NULL, NULL, '{"code":"E026"}'),
          ('zone-preserved', 'temperature', NULL, NULL, '{"code":"E026"}'),
          ('other', NULL, NULL, NULL, '{"code":"E001"}'),
          ('preserved', 'windows', 'board', NULL, NULL)`);
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "025_reading_error_categories.sql"), "utf8"));
        expect((await client.query("SELECT label, category FROM alerts ORDER BY label")).rows).toEqual([
          { label: "disconnect", category: "reading_errors" }, { label: "inactive", category: "reading_errors" },
          { label: "other", category: null }, { label: "preserved", category: "windows" },
          { label: "sensor", category: "reading_errors" },
          { label: "zone", category: null }, { label: "zone-preserved", category: "temperature" },
        ]);
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "027_e026_category.sql"), "utf8"));
        expect((await client.query("SELECT label, category FROM alerts WHERE label LIKE 'zone%' ORDER BY label")).rows).toEqual([
          { label: "zone", category: "reading_errors" }, { label: "zone-preserved", category: "temperature" },
        ]);
        await client.query(`INSERT INTO alerts (label, category, parser_error_source) VALUES
          ('heat', NULL, '{"code":"E022"}'), ('cool', NULL, '{"code":"E023"}'),
          ('window', NULL, '{"code":"W001"}'), ('window-preserved', 'reading_errors', '{"code":"W001"}')`);
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "030_board_temperature_window_categories.sql"), "utf8"));
        expect((await client.query(`SELECT label, category FROM alerts
          WHERE label IN ('heat', 'cool', 'window', 'window-preserved', 'other') ORDER BY label`)).rows).toEqual([
          { label: "cool", category: "temperature" }, { label: "heat", category: "temperature" },
          { label: "other", category: null }, { label: "window", category: "windows" },
          { label: "window-preserved", category: "reading_errors" },
        ]);
        await client.query(`INSERT INTO alerts (label, category, parser_error_source) VALUES
          ('watering', NULL, '{"code":"P010"}'), ('watering-preserved', 'reading_errors', '{"code":"P010"}')`);
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "037_plant_watering_error_category.sql"), "utf8"));
        expect((await client.query(`SELECT label, category FROM alerts
          WHERE label LIKE 'watering%' ORDER BY label`)).rows).toEqual([
          { label: "watering", category: "plants" }, { label: "watering-preserved", category: "reading_errors" },
        ]);
        await client.query(`INSERT INTO alerts (label, category, parser_error_source) VALUES
          ('other-plant-error', NULL, '{"code":"P001"}'), ('other-environment-error', NULL, '{"code":"E004"}'),
          ('other-board-error', NULL, '{"code":"U100"}'), ('preserved-board-error', 'windows', '{"code":"U101"}')`);
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "043_remaining_board_error_categories.sql"), "utf8"));
        expect((await client.query("SELECT label, category FROM alerts WHERE label LIKE '%-error' ORDER BY label")).rows).toEqual([
          { label: "other-board-error", category: "reading_errors" },
          { label: "other-environment-error", category: "reading_errors" },
          { label: "other-plant-error", category: "reading_errors" },
          { label: "preserved-board-error", category: "windows" },
        ]);
        await client.query("CREATE TEMP TABLE zones (id bigint PRIMARY KEY) ON COMMIT DROP");
        await client.query(`CREATE TEMP TABLE equipment_state_readings
          (equipment text, received_at timestamptz) ON COMMIT DROP`);
        await client.query("INSERT INTO zones VALUES (1)");
        await client.query("INSERT INTO equipment_state_readings VALUES ('fan', now())");
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "032_equipment_zone_identity.sql"), "utf8"));
        expect((await client.query("SELECT equipment, zone_id FROM equipment_state_readings")).rows)
          .toEqual([{ equipment: "fan", zone_id: null }]);
      }
      finally { await client.query("ROLLBACK"); }
      await expect(client.query("INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled) VALUES ('bad', true, 'K', false)")).rejects.toThrow();
      const alarm = await client.query("INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled) VALUES ('temperature', 'temperature', $1, 50, 90, true) RETURNING id", [zone.rows[0].id]);
      await expect(client.query("INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled) VALUES ('invalid', 'temperature', $1, 90, 50, true)", [zone.rows[0].id])).rejects.toThrow();
      await client.query("INSERT INTO alerts (kind, message, alarm_id) VALUES ('alarm', 'out of range', $1)", [alarm.rows[0].id]);
      await expect(client.query("INSERT INTO alerts (kind, message, alarm_id) VALUES ('alarm', 'duplicate', $1)", [alarm.rows[0].id])).rejects.toThrow();
      await client.query("UPDATE alerts SET closed_at = now(), closing_reason = 'returned' WHERE alarm_id = $1", [alarm.rows[0].id]);
      await client.query("INSERT INTO alerts (kind, message, alarm_id) VALUES ('alarm', 'new excursion', $1)", [alarm.rows[0].id]);
      await client.query("BEGIN");
      try
      {
        await client.query("ALTER TABLE alerts DROP COLUMN alarm_measurement");
        await client.query(await readFile(join(controllerRoot, "sql", "migrations", "031_alarm_alert_measurement.sql"), "utf8"));
        expect((await client.query("SELECT alarm_measurement FROM alerts WHERE alarm_id = $1 ORDER BY id",
          [alarm.rows[0].id])).rows).toEqual([{ alarm_measurement: "temperature" }, { alarm_measurement: "temperature" }]);
      }
      finally { await client.query("ROLLBACK"); }
    }
    finally
    {
      await client.end();
    }
  }, 30000);

  it("seeds current development fixtures safely and refuses repeat runs", async () =>
  {
    const env = { ...process.env, PGDB: databases[3], NODE_ENV: "development" };
    runScript("scripts/migrate.mjs", env);
    const client = await connect(databases[3]);
    try
    {
      await client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('existing', 'plant', 'sim://127.0.0.1:18602', 1000000)");
      const failed = runScriptProcess("scripts/seed-dev-data.mjs", env);
      expect(failed.status).not.toBe(0);
      expect((await client.query("SELECT COUNT(*)::int AS count FROM boards WHERE name LIKE 'seed:%'")).rows[0].count).toBe(0);
      await client.query("DELETE FROM boards WHERE name = 'existing'");
      await client.query("ALTER TABLE temperature ADD CONSTRAINT reject_seed CHECK (device <> 'seed:environment')");
      const lateFailure = runScriptProcess("scripts/seed-dev-data.mjs", env);
      expect(lateFailure.status).not.toBe(0);
      expect((await client.query("SELECT COUNT(*)::int AS count FROM boards WHERE name LIKE 'seed:%'")).rows[0].count).toBe(0);
      expect((await client.query("SELECT COUNT(*)::int AS count FROM app_users")).rows[0].count).toBe(0);
      await client.query("ALTER TABLE temperature DROP CONSTRAINT reject_seed");

      runScript("scripts/seed-dev-data.mjs", env);
      const fixture = await client.query(`
        SELECT (SELECT count(*)::int FROM boards WHERE name LIKE 'seed:%' AND NOT enabled) AS boards,
               (SELECT count(*)::int FROM devices WHERE name LIKE 'Seed %') AS devices,
               (SELECT count(*)::int FROM plants WHERE name = 'Seed basil') AS plants,
               (SELECT count(*)::int FROM zones WHERE name = 'Seed greenhouse') AS zones,
               (SELECT count(*)::int FROM zone_schedules) AS schedules,
               (SELECT count(*)::int FROM window_settings) AS windows,
               (SELECT count(*)::int FROM alarms) AS alarms,
               (SELECT count(*)::int FROM user_roles) AS users,
               (SELECT count(*)::int FROM temperature WHERE device = 'seed:environment') AS readings,
               (SELECT count(*)::int FROM humidity WHERE device = 'seed:environment') AS humidity,
               (SELECT count(*)::int FROM luminosity WHERE device = 'seed:environment') AS luminosity,
               (SELECT count(*)::int FROM plant_moisture WHERE device = 'seed:plant') AS moisture
      `);
      expect(fixture.rows[0]).toEqual({ boards: 3, devices: 4, plants: 1, zones: 1, schedules: 3, windows: 3, alarms: 1, users: 2, readings: 720, humidity: 720, luminosity: 720, moisture: 720 });
      expect((await client.query("SELECT watering_enabled FROM plants WHERE name = 'Seed basil'")).rows)
        .toEqual([{ watering_enabled: false }]);
      const repeat = runScriptProcess("scripts/seed-dev-data.mjs", env);
      expect(repeat.status).not.toBe(0);
      expect(repeat.stderr).toContain("already exist");
      expect((await client.query("SELECT COUNT(*)::int AS count FROM temperature WHERE device = 'seed:environment'")).rows[0].count).toBe(720);
      const clear = runScriptProcess("scripts/seed-dev-data.mjs", env, ["--clear"]);
      expect(clear.status).not.toBe(0);
      expect((await client.query("SELECT COUNT(*)::int AS count FROM boards WHERE name LIKE 'seed:%'")).rows[0].count).toBe(3);

      for(const rejectedEnv of [{ ...env, NODE_ENV: "production" }, { ...env, PGDB: "ezgreen" }])
      {
        const rejected = runScriptProcess("scripts/seed-dev-data.mjs", rejectedEnv);
        expect(rejected.status).not.toBe(0);
        expect(rejected.stderr).toContain("requires NODE_ENV=development");
      }
    }
    finally
    {
      await client.end();
    }
  }, 30000);

  it("retries and replaces invalid stored sun times without overwriting usable days", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[4] });
    const pool = new pg.Pool({ ...settings, database: databases[4] });
    const day = (offset: number, hour: number) => {
      const date = new Date();
      date.setUTCHours(hour, 0, 0, 0);
      date.setUTCDate(date.getUTCDate() + offset);
      return date;
    };
    const today = utcDay(day(0, 12));
    try
    {
      await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ($1, 11.125, -13.125, 'UTC', '+00:00', 'normal', $2, $3, '{"old":true}'),
          ($4, 11.125, -13.125, 'UTC', '+00:00', 'normal', $5, $6, '{"valid":true}'),
          ($7, 11.125, -13.125, 'UTC', '+00:00', 'polar_night', NULL, NULL, '{"polar":true}')`,
      [today, day(0, 18), day(0, 6), utcDay(day(1, 12)), day(1, 11), day(2, 1), utcDay(day(2, 12))]);
      let invalid = true;
      const fetchMock = vi.fn(async () => new Response(JSON.stringify({
        date: today, tzid: "UTC", utc_offset: "+00:00", sun_status: "normal",
        sunrise: day(0, invalid ? 18 : 6).toISOString(), sunset: day(0, invalid ? 6 : 18).toISOString(),
      })));
      vi.stubGlobal("fetch", fetchMock);
      const updater = new SunTimesUpdater(pool, { lat: 11.125, lng: -13.125 }, { daysAhead: 3 });
      expect(await updater.sync()).toBe(false);
      expect((await pool.query("SELECT raw FROM sun_times WHERE lat = 11.125 AND day = $1", [today])).rows[0].raw)
        .toEqual({ old: true });
      invalid = false;
      expect(await updater.sync()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const records = await pool.query(`SELECT sun_status, raw FROM sun_times
        WHERE lat = 11.125 AND lng = -13.125 ORDER BY day`);
      expect(records.rows[0].raw).toMatchObject({ date: today });
      expect(records.rows[1]).toEqual({ sun_status: "normal", raw: { valid: true } });
      expect(records.rows[2]).toEqual({ sun_status: "polar_night", raw: { polar: true } });
      expect(await updater.sync()).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await pool.query(`UPDATE sun_times SET sunrise = $2, sunset = $3 WHERE lat = 11.125 AND day = $1`,
        [today, day(0, 18), day(0, 6)]);
      let release: ((response: Response) => void) | undefined;
      vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { release = resolve; })));
      const updating = updater.sync();
      await vi.waitFor(() => expect(release).toBeDefined());
      await pool.query(`UPDATE sun_times SET sunrise = $2, sunset = $3, raw = '{"concurrent":true}'
        WHERE lat = 11.125 AND day = $1`, [today, day(0, 7), day(0, 19)]);
      if(!release) throw new Error("Sun-time fetch did not start");
      release(new Response(JSON.stringify({ date: today, tzid: "UTC", utc_offset: "+00:00", sun_status: "normal",
        sunrise: day(0, 6).toISOString(), sunset: day(0, 18).toISOString() })));
      expect(await updating).toBe(true);
      expect((await pool.query("SELECT raw FROM sun_times WHERE lat = 11.125 AND day = $1", [today])).rows[0].raw)
        .toEqual({ concurrent: true });
    }
    finally
    {
      vi.unstubAllGlobals();
      await pool.end();
    }
  }, 30000);

  it("loads board schedules and location-specific sun times from PostgreSQL", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[4] });
    const pool = new pg.Pool({ ...settings, database: databases[4] });
    const now = new Date("2026-05-10T02:00:00Z");
    try
    {
      const board = await pool.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('environment', 'environment', '/dev/test', 1000000) RETURNING id");
      const boardId: string = board.rows[0].id;
      const zone = await pool.query("INSERT INTO zones (name, board_id, zone_number) VALUES ('active', $1, 1), ('deleted', $1, 2) RETURNING id, zone_number", [boardId]);
      await pool.query("UPDATE zones SET deleted_at = now() WHERE zone_number = 2");
      await pool.query(`
        INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start)
        VALUES ($1, 'temperature', 'automatic', '09:00', '19:00'),
               ($1, 'humidity', 'manual', '07:15', '20:45'),
               ($2, 'light', 'automatic', NULL, NULL)
      `, [zone.rows.find((row) => row.zone_number === 1).id, zone.rows.find((row) => row.zone_number === 2).id]);
      await pool.query(`
        INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ('2026-05-09', 1, 2, 'UTC', '+00:00', 'normal', $1, $2, '{}'),
               ('2026-05-10', 1, 2, 'UTC', '+00:00', 'normal', $3, $4, '{}'),
               ('2026-05-10', 3, 4, 'UTC', '+00:00', 'normal', $5, $6, '{}'),
               ('2026-05-11', 1, 2, 'UTC', '+00:00', 'normal', $5, $6, '{}')
      `, [
        new Date(2026, 4, 9, 5, 15), new Date(2026, 4, 9, 19, 45),
        new Date("2026-05-10T11:20:00Z"), new Date("2026-05-11T01:40:00Z"),
        new Date(2026, 4, 10, 9, 0), new Date(2026, 4, 10, 18, 0),
      ]);
      const current = await loadSchedulePlan(pool, boardId, { lat: 1, lng: 2 }, now, "initialization");
      const zoneIdentities = [{ zone: 1, zoneId: zone.rows.find((row) => row.zone_number === 1).id }];
      const currentSun = utcSchedule(1, new Date("2026-05-10T11:20:00Z"), new Date("2026-05-11T01:40:00Z"));
      const previousSun = utcSchedule(1, new Date(2026, 4, 9, 5, 15), new Date(2026, 4, 9, 19, 45));
      expect(current).toEqual({ commands: ["Ht;1;7;15;20;45\n", `${currentSun}\n`], notices: [], zoneIdentities });
      const cache = new BoardConfigurationCache(pool, { lat: 1, lng: 2 }, () => {});
      expect(await cache.dailySchedules(boardId, now)).toEqual({
        commands: [`${currentSun}\n`], notices: [], zoneIdentities, plannedDay: "2026-05-10",
      });
      for(const [status, sunrise, sunset] of [
        ["normal", new Date(2026, 4, 10, 20), new Date(2026, 4, 10, 6)],
        ["normal", new Date(2026, 4, 7, 6), new Date(2026, 4, 7, 20)],
        ["polar_night", new Date(2026, 4, 10, 6), new Date(2026, 4, 10, 20)],
      ] as const)
      {
        await pool.query(`UPDATE sun_times SET sun_status = $1, sunrise = $2, sunset = $3
          WHERE day = '2026-05-10' AND lat = 1 AND lng = 2`, [status, sunrise, sunset]);
        const previous = await loadSchedulePlan(pool, boardId, { lat: 1, lng: 2 }, now, "initialization");
        expect(previous.commands).toEqual(["Ht;1;7;15;20;45\n", `${previousSun}\n`]);
        expect(previous.notices[0].message).toContain("2026-05-09");
        const dailyInvalid = await loadSchedulePlan(pool, boardId, { lat: 1, lng: 2 }, now, "daily");
        expect(dailyInvalid.commands).toEqual([]);
        expect(dailyInvalid.notices).toHaveLength(1);
      }
      await pool.query("UPDATE sun_times SET sunrise = NULL WHERE day = '2026-05-10' AND lat = 1 AND lng = 2");
      const fallback = await loadSchedulePlan(pool, boardId, { lat: 1, lng: 2 }, now, "initialization");
      expect(fallback.commands).toEqual(["Ht;1;7;15;20;45\n", `${previousSun}\n`]);
      expect(fallback.notices[0].message).toContain("2026-05-09");
      const daily = await loadSchedulePlan(pool, boardId, { lat: 1, lng: 2 }, now, "daily");
      expect(daily.commands).toEqual([]);
      expect(daily.notices).toHaveLength(1);
      expect(await cache.dailySchedules(boardId, now)).toEqual({ ...daily, plannedDay: "2026-05-10" });
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [boardId]);
      await expect(loadSchedulePlan(pool, boardId, { lat: 1, lng: 2 }, now, "initialization")).rejects.toThrow("unavailable");
      expect((await pool.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    }
    finally
    {
      await pool.end();
    }
  }, 30000);

  it("loads current board registry changes while retaining disabled boards for diagnostics", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[5] });
    const pool = new pg.Pool({ ...settings, database: databases[5] });
    try
    {
      expect(await loadBoardRegistry(pool)).toEqual([]);
      const inserted = await pool.query(`
        INSERT INTO boards (name, board_type, port_path, baud_rate, enabled, maintenance_disabled)
        VALUES ('plant', 'plant', '/dev/plant', 1000000, true, false),
               ('environment', 'environment', '/dev/environment', 1000000, false, false),
               ('window', 'window', '/dev/window', 1000000, true, true)
        RETURNING id, name
      `);
      const id = (name: string): string => inserted.rows.find((row) => row.name === name).id;
      expect(await loadBoardRegistry(pool)).toEqual([
        { id: id("plant"), name: "plant", type: "plant", portPath: "/dev/plant", baudRate: 1000000, enabled: true, maintenanceDisabled: false },
        { id: id("environment"), name: "environment", type: "environment", portPath: "/dev/environment", baudRate: 1000000, enabled: false, maintenanceDisabled: false },
        { id: id("window"), name: "window", type: "window", portPath: "/dev/window", baudRate: 1000000, enabled: true, maintenanceDisabled: true },
      ]);
      await pool.query("UPDATE boards SET port_path = '/dev/new-plant', baud_rate = 57600 WHERE name = 'plant'");
      await pool.query("UPDATE boards SET deleted_at = now() WHERE name = 'window'");
      const changed = await loadBoardRegistry(pool);
      expect(changed).toHaveLength(2);
      expect(changed[0]).toMatchObject({ id: id("plant"), portPath: "/dev/new-plant", baudRate: 57600 });
    }
    finally
    {
      await pool.end();
    }
  }, 30000);

  it("plans configured tank sensors and safely initializes watering", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    try
    {
      const board = await pool.query(`
        INSERT INTO boards (name, board_type, port_path, baud_rate, plant_read_interval_seconds)
        VALUES ('plant', 'plant', '/dev/plant', 1000000, 60) RETURNING id
      `);
      const boardId: string = board.rows[0].id;
      await pool.query("INSERT INTO board_relay_expanders (board_id, serial_bus, expander_board, relay_count) VALUES ($1, 1, 2, 4)", [boardId]);
      const plants = await pool.query(`
        INSERT INTO plants (name, device, plant, board_id, moisture_low, moisture_high, watering_enabled, pot_size, plant_type)
        VALUES ('configured', 'plant', 1, $1, 40, 70, true, 3, 4),
               ('no board sensor', 'plant', 2, $1, 30, 60, false, NULL, NULL),
               ('deleted', 'plant', 3, $1, 30, 60, false, NULL, NULL)
        RETURNING id, plant
      `, [boardId]);
      const plantId = (number: number): string => plants.rows.find((row) => row.plant === number).id;
      await pool.query("UPDATE plants SET deleted_at = now() WHERE id = $1", [plantId(3)]);
      const devices = await pool.query(`
        INSERT INTO devices (name, device_type, board_id, device_number, serial_bus, expander_board, port, relay,
                             calibration_low, calibration_high, assigned_plant_id, enabled)
        VALUES ('valve', 'valve', $1, NULL, 1, 2, NULL, 5, NULL, NULL, $2, true),
               ('moisture', 'moisture_sensor', $1, NULL, 1, 2, 3, NULL, 1, 3, $2, true),
               ('pump', 'water_pump', $1, 7, 1, 2, NULL, 6, NULL, NULL, NULL, true),
               ('water', 'water_level_sensor', $1, 8, 1, 2, 4, NULL, 0.5, 2.5, NULL, true),
               ('disabled water', 'water_level_sensor', $1, 9, 1, 2, 5, NULL, NULL, NULL, NULL, false),
               ('orphan sensor', 'moisture_sensor', NULL, NULL, 1, 2, 6, NULL, 1, 3, $3, true)
        RETURNING id, name
      `, [boardId, plantId(1), plantId(2)]);
      const pumpId: string = devices.rows.find((row) => row.name === "pump").id;
      const valveId = Number(devices.rows.find((row) => row.name === "valve").id);
      const waterId = Number(devices.rows.find((row) => row.name === "water").id);
      const sensorId = Number(devices.rows.find((row) => row.name === "moisture").id);
      expect(sensorId).not.toBe(1);
      await pool.query("INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1, $2)", [plantId(1), pumpId]);
      const gated = await loadPlantConfiguration(pool, boardId);
      expect(gated.commands).toContain(`pe;${sensorId};0\n`);
      expect(gated.commands).not.toContain(`pe;${sensorId};1\n`);
      expect(gated.notices).toContainEqual({ plant: 1, message: expect.stringContaining("deployment setting") });
      const plan = await loadPlantConfiguration(pool, boardId, true);
      expect(plan.commands).toEqual([
        "re;1;2;4\n", "pt;60\n", `aw;${waterId};1;2;4;0.5;2.5\n`, `aW;${pumpId};1;2;6\n`,
        `ap;${sensorId};1;2;3;1;3;40;70\n`, `pe;${sensorId};0\n`, `up;${sensorId};w;${pumpId}\n`,
        `pv;${sensorId};3;4;2;5;${valveId}\n`, `pe;${sensorId};1\n`,
      ]);
      expect(plan.moistureIdentities).toEqual([{ plant: sensorId, plantId: plantId(1) }]);
      expect(plan.notices).toEqual([{ plant: 2, message: expect.stringContaining("No enabled moisture sensor") }]);
      const simulator = new Simulator([{ name: "plant-plan", type: "plant", port: 0 }], 0);
      await simulator.start();
      const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
      const reader = createInterface({ input: socket });
      const lines: string[] = [];
      reader.on("line", (line) => lines.push(line));
      try
      {
        await once(socket, "connect");
        socket.write(plan.commands.join("") + `dn\ndi;w;${waterId}\ndi;W;${pumpId}\ndi;V;${sensorId}\n`);
        await vi.waitFor(() => expect(lines).toContain("cfgok"));
        expect(lines.some((line) => line.startsWith("U101;"))).toBe(false);
        await vi.waitFor(() => expect(lines).toContain(`dl;${waterId};1;2;4;50;250`));
        await vi.waitFor(() => expect(lines).toContain(`dW;${pumpId};1;2;6`));
        await vi.waitFor(() => expect(lines).toContain(`dw;${sensorId};${pumpId}`));
        expect(simulator.boards[0].plantConfiguration()).toEqual({
          intervalSeconds: 60, expanders: [{ serialBus: 1, board: 2, count: 4 }],
          plants: [{ number: sensorId, watering: true, valve: { potSize: 3, plantType: 4, board: 2, relay: 5, actuatorId: valveId } }],
        });
      }
      finally
      {
        reader.close();
        socket.destroy();
        await simulator.stop();
      }
      const liveSimulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100);
      await liveSimulator.start();
      const apiPool = new pg.Pool({ ...settings, database: databases[6] });
      const apiCache = new BoardConfigurationCache(apiPool, null, () => {}, true);
      await apiCache.warm();
      const parserSecret = "parser-secret-for-water-level-tests-012345";
      const app = await createControllerServer(apiPool, "website-secret-for-water-level-tests-012345",
        apiPool, null, parserSecret, apiPool, apiCache);
      let liveCollector: Collector | undefined;
      try
      {
        await app.listen({ host: "127.0.0.1", port: 0 });
        const address = app.server.address();
        if(!address || typeof address === "string") throw new Error("Expected TCP address");
        const controller = new ParserControllerClient(`http://127.0.0.1:${address.port}`, parserSecret);
        liveCollector = new Collector({
          simulatorEnabled: true, discoveryIntervalMs: 100000,
          loadConfiguration: (id, type) => controller.configuration(id, type),
          configs: [{ name: "plant", boardId, boardType: "plant",
            port: `sim://127.0.0.1:${liveSimulator.boards[0].port}`, baudRate: 1000000 }],
        });
        await liveCollector.start();
        await vi.waitFor(() => {
          expect(liveCollector?.snapshot()[0].initialization).toBe("initialized");
          expect(liveCollector?.snapshot()[0].readings)
            .toContainEqual(expect.objectContaining({ kind: "waterLevel", message: expect.objectContaining({ sensor: waterId }) }));
        });
        expect(liveCollector.snapshot()[0].outputStatus).toBe("normal");
        expect(liveSimulator.boards[0].commandHistory().commands.map((entry) => entry.line))
          .toContain(`aW;${pumpId};1;2;6`);
        expect(liveSimulator.boards[0].commandHistory().commands.map((entry) => entry.line))
          .toContain(`up;${sensorId};w;${pumpId}`);
        expect(liveSimulator.boards[0].plantConfiguration().plants[0]).toMatchObject({
          watering: true, valve: { actuatorId: valveId },
        });
        expect(await liveCollector.test("plant", `cs;w;1;2;4;${waterId}`)).toMatchObject({
          status: "reply", message: { kind: "sensorTest", sensor: waterId, value: 7.25 },
        });
        const reading = liveCollector.snapshot()[0].readings.find((item) => item.kind === "waterLevel");
        if(!reading) throw new Error("Missing water-level reading");
        expect(await controller.submitEvent({ id: randomUUID(), type: "reading", record: reading }))
          .toMatchObject({ changed: true, persistence: "committed" });
        expect((await pool.query("SELECT sensor_number FROM water_level_readings WHERE board_id = $1", [boardId])).rows)
          .toEqual([{ sensor_number: String(waterId) }]);
      }
      finally
      {
        await liveCollector?.stop();
        await app.close();
        await liveSimulator.stop();
      }
      await pool.query("UPDATE plants SET moisture_low = 45 WHERE id = $1", [plantId(1)]);
      expect((await loadPlantConfiguration(pool, boardId)).commands).toContain(`ap;${sensorId};1;2;3;1;3;45;70\n`);
      await pool.query("UPDATE devices SET enabled = false WHERE id = $1", [pumpId]);
      const missingPump = await loadPlantConfiguration(pool, boardId);
      expect(missingPump.commands).toContain(`ap;${sensorId};1;2;3;1;3;45;70\n`);
      expect(missingPump.commands).toContain(`pe;${sensorId};0\n`);
      expect(missingPump.commands).not.toContain(`pe;${sensorId};1\n`);
      expect(missingPump.commands.some((command) => /^(?:aW|up;[^;]+;w);/.test(command))).toBe(false);
      expect(missingPump.notices).toContainEqual({ plant: 1, message: expect.stringContaining("pump is unavailable") });
      expect(missingPump.notices).toContainEqual({ plant: 1, message: expect.stringContaining("Watering is disabled") });
      expect(missingPump.moistureIdentities).toEqual([{ plant: sensorId, plantId: plantId(1) }]);
      await pool.query("UPDATE devices SET enabled = true WHERE id = $1", [pumpId]);
      await pool.query("UPDATE devices SET relay = NULL WHERE id = $1", [pumpId]);
      await expect(loadPlantConfiguration(pool, boardId)).rejects.toThrow("pump relay");
      await pool.query("UPDATE devices SET relay = 6 WHERE id = $1", [pumpId]);
      await pool.query("UPDATE plants SET pot_size = NULL WHERE id = $1", [plantId(1)]);
      const missingPot = await loadPlantConfiguration(pool, boardId);
      expect(missingPot.commands).toContain(`pe;${sensorId};0\n`);
      expect(missingPot.commands).not.toContain(`pe;${sensorId};1\n`);
      expect(missingPot.commands.some((command) => command.startsWith("pv;"))).toBe(false);
      expect(missingPot.notices).toContainEqual({ plant: 1, message: expect.stringContaining("valve configuration is incomplete") });
      await pool.query("UPDATE plants SET pot_size = 3, watering_enabled = false WHERE id = $1", [plantId(1)]);
      const wateringOff = await loadPlantConfiguration(pool, boardId);
      expect(wateringOff.commands).toContain(`pv;${sensorId};3;4;2;5;${valveId}\n`);
      expect(wateringOff.commands).toContain(`pe;${sensorId};0\n`);
      expect(wateringOff.commands).not.toContain(`pe;${sensorId};1\n`);
      await pool.query("UPDATE plants SET watering_enabled = true WHERE id = $1", [plantId(1)]);
      await pool.query("UPDATE devices SET enabled = false WHERE id = $1", [valveId]);
      const disabledValve = await loadPlantConfiguration(pool, boardId);
      expect(disabledValve.commands).not.toContain(`pe;${sensorId};1\n`);
      expect(disabledValve.notices).toContainEqual({ plant: 1, message: expect.stringContaining("valve configuration is incomplete") });
      await pool.query("UPDATE devices SET enabled = true, relay = NULL WHERE id = $1", [valveId]);
      await expect(loadPlantConfiguration(pool, boardId)).rejects.toThrow("valve relay");
      await pool.query("UPDATE devices SET relay = 5 WHERE id = $1", [valveId]);
      const otherBoard = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('other-plant', 'plant', '/dev/other-plant', 1000000) RETURNING id`)).rows[0].id;
      await pool.query("UPDATE devices SET board_id = $1 WHERE id = $2", [otherBoard, valveId]);
      const wrongBoard = await loadPlantConfiguration(pool, boardId);
      expect(wrongBoard.commands).not.toContain(`pe;${sensorId};1\n`);
      expect(wrongBoard.notices).toContainEqual({ plant: 1, message: expect.stringContaining("valve configuration is incomplete") });
      await pool.query("UPDATE devices SET board_id = $1 WHERE id = $2", [boardId, valveId]);
      await pool.query("UPDATE devices SET assigned_plant_id = NULL WHERE name = 'orphan sensor'");
      await pool.query("UPDATE devices SET assigned_plant_id = $1 WHERE name = 'moisture'", [plantId(2)]);
      const reassigned = await loadPlantConfiguration(pool, boardId);
      expect(reassigned.moistureIdentities).toEqual([{ plant: sensorId, plantId: plantId(2) }]);
      expect(plan.moistureIdentities).toEqual([{ plant: sensorId, plantId: plantId(1) }]);
      await pool.query("UPDATE devices SET assigned_plant_id = $1 WHERE name = 'moisture'", [plantId(1)]);
      await pool.query("UPDATE devices SET calibration_low = NULL WHERE name = 'moisture'");
      await expect(loadPlantConfiguration(pool, boardId)).rejects.toThrow("dry calibration");
      await pool.query("UPDATE devices SET calibration_low = 1 WHERE name = 'moisture'");
      await pool.query("UPDATE devices SET calibration_low = NULL WHERE name = 'water'");
      await expect(loadPlantConfiguration(pool, boardId)).rejects.toThrow("water empty calibration");
      await pool.query("UPDATE devices SET calibration_low = 0.5 WHERE name = 'water'");
      await pool.query(`
        INSERT INTO devices (name, device_type, board_id, device_number, serial_bus, expander_board, port, calibration_low, calibration_high)
        VALUES ('duplicate water', 'water_level_sensor', $1, 8, 1, 2, 9, 1, 2)
      `, [boardId]);
      expect((await loadPlantConfiguration(pool, boardId)).commands)
        .toContain(`ap;${sensorId};1;2;3;1;3;45;70\n`);
      await pool.query("UPDATE devices SET deleted_at = now() WHERE name = 'duplicate water'");
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [boardId]);
      await expect(loadPlantConfiguration(pool, boardId)).rejects.toThrow("unavailable");
      expect((await pool.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    }
    finally
    {
      await pool.end();
    }
  }, 30000);

  it("plans a complete window configuration from saved settings without opening hardware", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    try
    {
      const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('window-plan', 'window', 'window-plan-port', 1000000) RETURNING id`)).rows[0].id;
      const zone: string = (await pool.query(`INSERT INTO zones (name, zone_number)
        VALUES ('window-plan-zone', 4) RETURNING id`)).rows[0].id;
      const zoneProtocolId = Number(zone);
      await expect(loadWindowConfiguration(pool, board)).rejects.toThrow("no saved configuration");
      await pool.query("INSERT INTO window_boards (board_id, zone_id, return_to_automatic) VALUES ($1, $2, true)", [board, zone]);
      await expect(loadWindowConfiguration(pool, board)).rejects.toThrow("No window settings");
      await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature)
        VALUES ($1, 'side', false, true, 85, 75), ($1, 'front', true, false, 80, 70)`, [board]);
      const plan = await loadWindowConfiguration(pool, board);
      expect(plan.commands).toEqual([
        `sz;${zoneProtocolId}\n`, "st;f;80;70\n", "st;s;85;75\n",
        "am;f;o;1\n", "am;f;c;0\n", "am;s;o;0\n", "am;s;c;1\n",
      ]);
      const simulator = new Simulator([{ name: "window-plan", type: "window", port: 0 }], 0);
      await simulator.start();
      const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
      const reader = createInterface({ input: socket });
      const lines: string[] = [];
      reader.on("line", (line) => lines.push(line));
      try
      {
        await once(socket, "connect");
        socket.write(plan.commands.join("") + "sa\n");
        await vi.waitFor(() => expect(lines.some((line) => line.startsWith("wc;1;0;0;1;"))).toBe(true));
        expect(simulator.boards[0].windowConfiguration()).toEqual({
          zone: zoneProtocolId, temperatures: { f: { open: 80, close: 70 }, s: { open: 85, close: 75 } },
        });
        expect(lines.some((line) => line.startsWith("U101;") || line.startsWith("W001"))).toBe(false);
      }
      finally
      {
        reader.close();
        socket.destroy();
        await simulator.stop();
      }
      await pool.query("UPDATE window_settings SET open_temperature = 81 WHERE board_id = $1 AND position = 'front'", [board]);
      expect((await loadWindowConfiguration(pool, board)).commands).toContain("st;f;81;70\n");
      expect(plan.commands).toContain("st;f;80;70\n");
      await pool.query("UPDATE window_settings SET open_temperature = NULL WHERE board_id = $1 AND position = 'front'", [board]);
      await expect(loadWindowConfiguration(pool, board)).rejects.toThrow("Missing open or close temperature");
      await pool.query("UPDATE window_settings SET open_temperature = 81 WHERE board_id = $1 AND position = 'front'", [board]);
      await pool.query("UPDATE zones SET deleted_at = now() WHERE id = $1", [zone]);
      await expect(loadWindowConfiguration(pool, board)).rejects.toThrow("No active zone");
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [board]);
      await expect(loadWindowConfiguration(pool, board)).rejects.toThrow("unavailable");
      expect((await pool.query("SELECT 1 AS ok")).rows[0].ok).toBe(1);
    }
    finally { await pool.end(); }
  }, 30000);

  it("plans environmental hardware without sending incomplete or unavailable assignments", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    try
    {
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('environment-plan', 'environment', '/dev/environment-plan', 1000000) RETURNING id`)).rows[0].id;
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('environment-zone', $1, 3) RETURNING id`, [board])).rows[0].id;
      const zoneProtocolId = Number(zone);
      await pool.query(`INSERT INTO board_relay_expanders (board_id, serial_bus, expander_board, relay_count)
        VALUES ($1, 1, 2, 8)`, [board]);
      await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_zone_id, device_number, serial_bus, expander_board, relay, enabled)
        VALUES ('plan-fan', 'fan', $1, $2, 1, 1, 2, 3, true),
          ('plan-humidifier', 'humidifier', $1, $2, 2, 1, 2, 4, true),
          ('plan-light', 'light', $1, $2, 3, 1, 2, 5, true),
          ('plan-disabled', 'fan', $1, $2, 9, 1, 2, 6, false),
          ('plan-missing-board', 'fan', NULL, $2, 10, 1, 2, 7, true)`, [board, zone]);
      await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_zone_id, device_number, serial_bus, expander_board, relay,
         heater_stage_count, stage2_serial_bus, stage2_expander_board, stage2_relay)
        VALUES ('plan-heater', 'heater', $1, $2, 4, 1, 2, 6, 2, 1, 2, 7),
          ('plan-one-stage', 'heater', $1, $2, 5, 1, 2, 8, 1, NULL, NULL, NULL)`, [board, zone]);
      await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_zone_id, device_number, serial_bus, expander_board, port, sensor_model, i2c_address)
        VALUES ('plan-dht', 'humidity_temperature_sensor', $1, $2, 1, 1, 2, 1, 'dht22', NULL),
          ('plan-cht', 'humidity_temperature_sensor', $1, $2, 2, 1, 2, 2, 'cht832x', '0x44'),
          ('plan-sht', 'humidity_temperature_sensor', $1, $2, 3, 1, 2, 3, 'sht45', '45'),
          ('plan-lum', 'luminosity_sensor', $1, $2, 1, 1, 2, 4, NULL, '23')`, [board, zone]);
      const devices = await pool.query<{ name: string; id: string }>(
        "SELECT name, id::text AS id FROM devices WHERE name LIKE 'plan-%'",
      );
      const deviceId = (name: string): number => Number(devices.rows.find((row) => row.name === name)?.id);
      const plan = await loadEnvironmentHardware(pool, board);
      expect(plan.zoneIdentities).toEqual([{ zone: zoneProtocolId, zoneId: zone }]);
      expect(plan.commands).toEqual([
        "re;1;2;8\n", `az;${zoneProtocolId}\n`,
        `aF;${deviceId("plan-fan")};${zoneProtocolId};1;2;3\n`,
        `aH;${deviceId("plan-humidifier")};${zoneProtocolId};1;2;4\n`,
        `aL;${deviceId("plan-light")};${zoneProtocolId};1;2;5\n`,
        `aT;${deviceId("plan-heater")};2;${zoneProtocolId};1;2;6;1;2;7\n`,
        `aT;${deviceId("plan-one-stage")};1;${zoneProtocolId};1;2;8;0;0;0\n`,
        `ah;${deviceId("plan-dht")};d;${zoneProtocolId};1;2;1\n`,
        `ah;${deviceId("plan-cht")};c;${zoneProtocolId};1;2;2;4;4\n`,
        `ah;${deviceId("plan-sht")};s;${zoneProtocolId};1;2;3;4;5\n`,
        `al;${deviceId("plan-lum")};${zoneProtocolId};1;2;4;2;3\n`,
      ]);
      expect(plan.notices).toEqual([
        { device: "plan-missing-board", message: expect.stringContaining("not configured") },
      ]);
      await expect(loadEnvironmentConfiguration(pool, board, { lat: 1, lng: 2 }, new Date(2026, 4, 10, 12)))
        .rejects.toThrow("Missing or invalid day cool-on");
      await pool.query(`UPDATE zones SET day_cool_on = 80, day_cool_off = 75,
        night_cool_on = 78, night_cool_off = 73, day_heat_on = 65, day_heat_off = 70,
        night_heat_on = 60, night_heat_off = 65, stage2_temperature_differential = 2,
        stage2_delay_seconds = 30, day_humidity_target = 55, night_humidity_target = 60,
        light_threshold = 150, light_interval_ms = 4294967296, climate_interval_ms = 2000,
        automatic_cooling = true, automatic_heating = false, automatic_humidity = true,
        automatic_lighting = false WHERE id = $1`, [zone]);
      await expect(loadEnvironmentConfiguration(pool, board, { lat: 1, lng: 2 }, new Date(2026, 4, 10, 12)))
        .rejects.toThrow("Incomplete schedules");
      await pool.query(`INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start)
        VALUES ($1, 'temperature', 'automatic', NULL, NULL),
          ($1, 'humidity', 'manual', '07:15', '20:45'), ($1, 'light', 'manual', '08:00', '21:00')`, [zone]);
      await pool.query("UPDATE zones SET light_interval_ms = 30000 WHERE id = $1", [zone]);
      await expect(loadEnvironmentConfiguration(pool, board, { lat: 1, lng: 2 }, new Date(2026, 4, 10, 12)))
        .rejects.toThrow("without usable sunrise and sunset");
      await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ('2026-05-09', 1, 2, 'UTC', '+00:00', 'normal', $1, $2, '{}')`, [
        new Date(2026, 4, 9, 6, 20), new Date(2026, 4, 9, 20, 40),
      ]);
      const full = await loadEnvironmentConfiguration(pool, board, { lat: 1, lng: 2 }, new Date(2026, 4, 10, 12));
      expect(full.commands).toEqual([
        ...plan.commands,
        `sC;${zoneProtocolId};80;75;78;73\n`, `sH;${zoneProtocolId};65;70;60;65;2;30\n`, `sM;${zoneProtocolId};55;60\n`,
        `sD;${zoneProtocolId};150\n`, `zl;${zoneProtocolId};30000\n`, `zt;${zoneProtocolId};2000\n`,
        `Ht;${zoneProtocolId};7;15;20;45\n`, `sL;${zoneProtocolId};8;0;21;0\n`,
        `${utcSchedule(zoneProtocolId, new Date(2026, 4, 9, 6, 20), new Date(2026, 4, 9, 20, 40))}\n`,
        `ec;${zoneProtocolId};1\n`, `eh;${zoneProtocolId};0\n`, `eH;${zoneProtocolId};1\n`, `eL;${zoneProtocolId};0\n`,
      ]);
      expect(full.hardwareNotices).toEqual(plan.notices);
      expect(full.zoneIdentities).toEqual(plan.zoneIdentities);
      expect(full.scheduleNotices).toEqual([
        { zone: 3, type: "temperature", message: expect.stringContaining("2026-05-09") },
      ]);
      const snapshotClient = await pool.connect();
      const originalQuery = snapshotClient.query.bind(snapshotClient);
      const querySpy = vi.spyOn(snapshotClient, "query");
      querySpy.mockImplementationOnce((...args) => originalQuery(...args));
      querySpy.mockImplementationOnce(async (...args) => {
        const result = await originalQuery(...args);
        await pool.query("UPDATE zones SET day_cool_on = 82 WHERE id = $1", [zone]);
        return result;
      });
      const connectSpy = vi.spyOn(pool, "connect").mockResolvedValueOnce(snapshotClient);
      try
      {
        const consistent = await loadEnvironmentConfiguration(pool, board, { lat: 1, lng: 2 }, new Date(2026, 4, 10, 12));
        expect(consistent.commands).toContain(`sC;${zoneProtocolId};80;75;78;73\n`);
      }
      finally
      {
        connectSpy.mockRestore();
        querySpy.mockRestore();
      }
      expect((await loadEnvironmentConfiguration(pool, board, { lat: 1, lng: 2 }, new Date(2026, 4, 10, 12))).commands)
        .toContain(`sC;${zoneProtocolId};82;75;78;73\n`);
      expect(full.commands).toContain(`sC;${zoneProtocolId};80;75;78;73\n`);
      const failures: { board: string; error: unknown }[] = [];
      const cache = new BoardConfigurationCache(pool, { lat: 1, lng: 2 }, (name, error) => failures.push({ board: name, error }));
      const today = new Date(2026, 4, 10, 12);
      const tomorrow = new Date(2026, 4, 11, 12);
      await cache.warm(today);
      await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ('2026-05-10', 1, 2, 'UTC', '+00:00', 'normal', $1, $2, '{}')`, [
        new Date(2026, 4, 10, 6, 35), new Date(2026, 4, 10, 20, 45),
      ]);
      const cached = await cache.get(board, today);
      expect(cached.commands).toContain(`sC;${zoneProtocolId};82;75;78;73\n`);
      expect(cached.commands).toContain(`${utcSchedule(zoneProtocolId, new Date(2026, 4, 10, 6, 35),
        new Date(2026, 4, 10, 20, 45))}\n`);
      expect(cached.notices.some((notice) => notice.includes("2026-05-09"))).toBe(false);
      cached.commands.length = 0;
      await pool.query("UPDATE zones SET day_cool_on = 83 WHERE id = $1", [zone]);
      expect((await cache.get(board, today)).commands).toContain(`sC;${zoneProtocolId};82;75;78;73\n`);
      const unavailable = vi.spyOn(pool, "connect").mockRejectedValueOnce(
        Object.assign(new Error("database unavailable"), { code: "ECONNREFUSED" }),
      );
      const stale = await cache.get(board, tomorrow);
      unavailable.mockRestore();
      expect(stale.staleSchedule).toBe(true);
      expect(stale.commands).toContain(`sC;${zoneProtocolId};82;75;78;73\n`);
      expect(failures).toContainEqual({ board: "environment-plan", error: expect.any(Error) });
      const invalid = vi.spyOn(pool, "connect").mockRejectedValueOnce(new Error("invalid configuration"));
      await expect(cache.get(board, tomorrow)).rejects.toThrow("invalid configuration");
      invalid.mockRestore();
      const refreshed = await cache.get(board, tomorrow);
      expect(refreshed.staleSchedule).toBe(false);
      expect(refreshed.commands).toContain(`sC;${zoneProtocolId};83;75;78;73\n`);
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [board]);
      cache.maintenance(board, true);
      await expect(cache.get(board, tomorrow)).rejects.toThrow("unavailable");
      await pool.query("UPDATE boards SET maintenance_disabled = false WHERE id = $1", [board]);
      cache.maintenance(board, false);
      expect((await cache.get(board, tomorrow)).commands).toContain(`sC;${zoneProtocolId};83;75;78;73\n`);
      const afterTomorrow = new Date(2026, 4, 12, 12);
      const reloadConnect = vi.spyOn(pool, "connect");
      const concurrent = await Promise.all([cache.get(board, afterTomorrow), cache.get(board, afterTomorrow)]);
      expect(concurrent[0]).toEqual(concurrent[1]);
      expect(reloadConnect).toHaveBeenCalledTimes(1);
      reloadConnect.mockRestore();
      let releaseMutation!: () => void;
      let mutationStarted!: () => void;
      const entered = new Promise<void>((resolve) => { mutationStarted = resolve; });
      const gate = new Promise<void>((resolve) => { releaseMutation = resolve; });
      const order: string[] = [];
      const mutation = cache.withBoardLock(board, async (refresh) => {
        const client = await pool.connect();
        try
        {
          await client.query("BEGIN");
          await client.query("UPDATE zones SET day_cool_on = 84 WHERE id = $1", [zone]);
          mutationStarted();
          await gate;
          await client.query("COMMIT");
          await refresh(afterTomorrow);
          order.push("first");
        }
        finally { client.release(); }
      });
      await entered;
      const queued = cache.withBoardLock(board, async () => { order.push("second"); });
      const blocked = cache.get(board, afterTomorrow);
      try
      {
        expect(await Promise.race([blocked.then(() => "returned"), new Promise<string>((resolve) => setTimeout(() => resolve("waiting"), 30))]))
          .toBe("waiting");
      }
      finally { releaseMutation(); }
      await Promise.all([mutation, queued]);
      expect(order).toEqual(["first", "second"]);
      expect((await blocked).commands).toContain(`sC;${zoneProtocolId};84;75;78;73\n`);
      await cache.withBoardLock(board, async (refresh) => {
        await pool.query("UPDATE zones SET day_cool_on = 83 WHERE id = $1", [zone]);
        await refresh(afterTomorrow);
      });
      await expect(cache.withBoardLock(board, async () => { throw new Error("rollback"); })).rejects.toThrow("rollback");
      expect((await cache.get(board, afterTomorrow)).commands).toContain(`sC;${zoneProtocolId};83;75;78;73\n`);
      let releaseRead!: () => void;
      let readStarted!: () => void;
      const readEntered = new Promise<void>((resolve) => { readStarted = resolve; });
      const readGate = new Promise<void>((resolve) => { releaseRead = resolve; });
      const connect = pool.connect.bind(pool);
      const slowRead = vi.spyOn(pool, "connect").mockImplementationOnce(async () => {
        const client = await connect();
        readStarted();
        await readGate;
        return client;
      });
      const reading = cache.get(board, new Date(2026, 4, 13, 12));
      await readEntered;
      let mutationEntered = false;
      const waitingMutation = cache.withBoardLock(board, async () => { mutationEntered = true; });
      try
      {
        await cache.withBoardLock("999999", async () => {});
        expect(mutationEntered).toBe(false);
      }
      finally { releaseRead(); }
      await Promise.all([reading, waitingMutation]);
      expect(mutationEntered).toBe(true);
      slowRead.mockRestore();
      let expiredRefresh: ((now?: Date) => Promise<unknown>) | undefined;
      await cache.withBoardLock(board, async (refresh) => { expiredRefresh = refresh; });
      await expect(expiredRefresh?.()).rejects.toThrow("no longer held");
      const racingClient = await pool.connect();
      const racingQuery = racingClient.query.bind(racingClient);
      const racingSpy = vi.spyOn(racingClient, "query");
      racingSpy.mockImplementationOnce((...args) => racingQuery(...args));
      racingSpy.mockImplementationOnce(async (...args) => {
        const result = await racingQuery(...args);
        await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [board]);
        cache.maintenance(board, true);
        return result;
      });
      const racingConnect = vi.spyOn(pool, "connect").mockResolvedValueOnce(racingClient);
      try
      {
        await expect(cache.get(board, new Date(2026, 4, 13, 12))).rejects.toThrow("changed during reload");
        await expect(cache.get(board, afterTomorrow)).rejects.toThrow("unavailable");
      }
      finally
      {
        racingConnect.mockRestore();
        racingSpy.mockRestore();
      }
      await pool.query("UPDATE boards SET maintenance_disabled = false WHERE id = $1", [board]);
      const simulator = new Simulator([{ name: "environment-plan", type: "environment", port: 0 }], 0);
      await simulator.start();
      const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
      const reader = createInterface({ input: socket });
      const lines: string[] = [];
      reader.on("line", (line) => lines.push(line));
      try
      {
        await once(socket, "connect");
        socket.write(full.commands.join("") +
          `di;F;${deviceId("plan-fan")}\ndi;T;${deviceId("plan-heater")}\ndi;T;${deviceId("plan-one-stage")}` +
          `\ndi;h;${deviceId("plan-cht")}\ndi;l;${deviceId("plan-lum")}\ndn\n`);
        await vi.waitFor(() => expect(lines).toContain("cfgok"));
        await vi.waitFor(() =>
          expect(lines).toContain(`dl;${deviceId("plan-lum")};1;2;4;${zoneProtocolId};23`));
        expect(lines).toContain(`dF;${deviceId("plan-fan")};1;2;3;${zoneProtocolId}`);
        expect(lines).toContain(`dT;${deviceId("plan-heater")};2;${zoneProtocolId};1;2;6;1;2;7`);
        expect(lines).toContain(`dT;${deviceId("plan-one-stage")};1;${zoneProtocolId};1;2;8;0;0;0`);
        expect(lines).toContain(`dh;${deviceId("plan-cht")};c;1;2;2;${zoneProtocolId};44`);
        expect(lines).toContain(`dl;${deviceId("plan-lum")};1;2;4;${zoneProtocolId};23`);
        expect(simulator.boards[0].environmentZoneSettings()).toContainEqual(
          { zone: zoneProtocolId, type: "lightInterval", values: [30000] },
        );
        expect(simulator.boards[0].environmentSchedules()).toHaveLength(3);
        expect(simulator.boards[0].environmentAutomaticControls()).toHaveLength(4);
        expect(lines.some((line) => /^(?:U101|E\d{3});/.test(line))).toBe(false);
      }
      finally
      {
        reader.close();
        socket.destroy();
        await simulator.stop();
      }
      const liveSimulator = new Simulator([{ name: "environment-plan", type: "environment", port: 0 }], 0, 100000);
      await liveSimulator.start();
      const apiPool = new pg.Pool({ ...settings, database: databases[6] });
      const apiCache = new BoardConfigurationCache(apiPool, { lat: 1, lng: 2 }, () => {});
      await apiCache.warm();
      const parserSecret = "parser-secret-for-controller-tests-012345";
      const app = await createControllerServer(apiPool, "website-secret-for-controller-tests-012345", apiPool, null,
        parserSecret, apiPool, apiCache);
      let liveCollector: Collector | undefined;
      try
      {
        await app.listen({ host: "127.0.0.1", port: 0 });
        const address = app.server.address();
        if(!address || typeof address === "string") throw new Error("Expected TCP address");
        const controller = new ParserControllerClient(`http://127.0.0.1:${address.port}`, parserSecret);
        liveCollector = new Collector({
          simulatorEnabled: true, discoveryIntervalMs: 100000,
          loadConfiguration: (id, type) => controller.configuration(id, type),
          loadDailySchedules: (id) => controller.dailySchedules(id),
          configs: [{ name: "environment-plan", boardId: board, boardType: "environment",
            port: `sim://127.0.0.1:${liveSimulator.boards[0].port}`, baudRate: 1000000 }],
        });
        const processor = new EventProcessor(null, new NotificationClient(`http://127.0.0.1:${address.port}/internal/parser/events`, parserSecret));
        liveCollector.on("initializationStatus", (event) => { void processor.status(processor.initializationStatus(event)); });
        liveCollector.on("dailyScheduleStatus", (event) => { void processor.status(processor.dailyScheduleStatus(event)); });
        await liveCollector.start();
        await vi.waitFor(() => expect(liveCollector?.snapshot()[0].initialization).toBe("initialized"));
        liveSimulator.boards[0].send(`gZ;${zoneProtocolId};7200;1`);
        liveSimulator.boards[0].send(`gH;${zoneProtocolId};5500;1`);
        liveSimulator.boards[0].send(`gL;${zoneProtocolId};50000;1`);
        liveSimulator.boards[0].send(`zF;${zoneProtocolId};on;1`);
        liveSimulator.boards[0].send(`zT;${zoneProtocolId};1;1`);
        liveSimulator.boards[0].send(`zH;${zoneProtocolId};off;1`);
        await vi.waitFor(() => {
          const readings = liveCollector?.snapshot()[0].readings ?? [];
          for(const kind of ["zoneTemperature", "zoneHumidity", "zoneLight", "zoneFan", "zoneHeat", "zoneHumidifier"])
            expect(readings).toContainEqual(expect.objectContaining({ kind, zoneId: zone }));
        });
        for(const [kind, table] of [["zoneTemperature", "temperature"], ["zoneHumidity", "humidity"],
          ["zoneLight", "luminosity"]] as const)
        {
          const record = liveCollector.snapshot()[0].readings.find((reading) => reading.kind === kind);
          if(!record) throw new Error(`Missing ${kind} reading`);
          expect(await controller.submitEvent({ id: randomUUID(), type: "reading", record }))
            .toMatchObject({ changed: true, persistence: "committed" });
          expect((await pool.query(`SELECT zone_id FROM ${table} WHERE device = 'environment-plan' ORDER BY id DESC LIMIT 1`)).rows)
            .toEqual([{ zone_id: zone }]);
        }
        for(const kind of ["zoneFan", "zoneHeat", "zoneHumidifier"])
        {
          const record = liveCollector.snapshot()[0].readings.find((reading) => reading.kind === kind);
          if(!record) throw new Error(`Missing ${kind} reading`);
          expect(await controller.submitEvent({ id: randomUUID(), type: "reading", record }))
            .toMatchObject({ changed: true, persistence: "committed" });
        }
        expect((await pool.query(`SELECT zone_id FROM equipment_state_readings
          WHERE board_id = $1 AND zone_number = $2 ORDER BY id`, [board, zoneProtocolId])).rows)
          .toEqual([{ zone_id: zone }, { zone_id: zone }, { zone_id: zone }]);
        const history = liveSimulator.boards[0].commandHistory().commands.map((entry) => entry.line);
        expect(history[0]).toMatch(/^ts;/);
        expect(history).toContain(`sC;${zoneProtocolId};83;75;78;73`);
        const initialSunrise = new Date(2026, 4, 10, 6, 35);
        const initialSunset = new Date(2026, 4, 10, 20, 45);
        expect(history).toContain(utcSchedule(zoneProtocolId, initialSunrise, initialSunset));
        expect(history).not.toContain("aF;9;3;1;2;6");
        expect(history.at(-1)).toBe("dn");
        const now = new Date();
        const today = utcDay(now);
        const dailySunrise = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 5, 45));
        const dailySunset = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 21, 15));
        await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
          VALUES ($1::date, 1, 2, 'UTC', '+00:00', 'normal', $2, $3, '{}')
          ON CONFLICT (day, lat, lng) DO UPDATE SET sunrise = EXCLUDED.sunrise, sunset = EXCLUDED.sunset`, [
          today, dailySunrise, dailySunset,
        ]);
        await liveCollector.syncDailySchedules();
        expect(liveSimulator.boards[0].commandHistory().commands.slice(history.length).map((entry) => entry.line))
          .toEqual([utcSchedule(zoneProtocolId, dailySunrise, dailySunset)]);
        await vi.waitFor(async () => {
          const observations = await pool.query(`SELECT component, temperatures FROM parser_schedule_observations
            WHERE board_id = $1 ORDER BY observed_at`, [board]);
          expect(observations.rows).toContainEqual({ component: "initialization",
            temperatures: [{ zone: zoneProtocolId, zoneId: zone, dayStart: utcMinutes(initialSunrise), nightStart: utcMinutes(initialSunset) }] });
          expect(observations.rows).toContainEqual({ component: "dailySchedule",
            temperatures: [{ zone: zoneProtocolId, zoneId: zone, dayStart: utcMinutes(dailySunrise), nightStart: utcMinutes(dailySunset) }] });
          const current = await pool.query(`SELECT current_temperatures FROM parser_schedule_observations
            WHERE board_id = $1 AND generation = $2::uuid`, [board, liveCollector?.snapshot()[0].scheduleGeneration]);
          expect(current.rows).toContainEqual({
            current_temperatures: [{ zone: zoneProtocolId, zoneId: zone, dayStart: utcMinutes(dailySunrise), nightStart: utcMinutes(dailySunset) }],
          });
        });
        const generation = liveCollector.snapshot()[0].scheduleGeneration;
        if(!generation) throw new Error("Missing live schedule generation");
        const scheduleBoard: ParserSnapshot["boards"][number] = {
          device: "environment-plan", boardId: board, path: "/dev/environment-plan", wasConnected: true,
          status: "connected", initialization: "initialized", scheduleGeneration: generation,
          maintenanceDisabled: false, readings: [], errors: [],
        };
        expect(await liveTemperatureSchedule(pool, scheduleBoard)).toMatchObject({
          board: "environment-plan", boardId: board, generation,
          temperatures: [{ zone: zoneProtocolId, zoneId: zone, dayStart: utcMinutes(dailySunrise), nightStart: utcMinutes(dailySunset) }],
        });
        expect(await liveTemperatureSchedule(pool, { ...scheduleBoard, scheduleGeneration: randomUUID() })).toBeNull();
        expect(await liveTemperatureSchedule(pool, { ...scheduleBoard, device: "replacement" })).toBeNull();
        expect(await liveTemperatureSchedule(pool, { ...scheduleBoard, status: "disconnected" })).toBeNull();
        const conflictingEvent = randomUUID();
        await pool.query("INSERT INTO parser_notification_receipts (event_id, payload) VALUES ($1, '{}')", [conflictingEvent]);
        await pool.query(`INSERT INTO parser_schedule_observations
          (event_id, board_id, component, observed_at, temperatures, generation, current_temperatures)
          VALUES ($1, $2, 'dailySchedule', now(), '[]', $3, '[]')`, [conflictingEvent, board, generation]);
        await expect(liveTemperatureSchedule(pool, scheduleBoard)).rejects.toThrow("Conflicting snapshots");
        await pool.query("DELETE FROM parser_schedule_observations WHERE event_id = $1", [conflictingEvent]);
        await pool.query("DELETE FROM parser_notification_receipts WHERE event_id = $1", [conflictingEvent]);
        await pool.query("DELETE FROM sun_times WHERE day = $1::date AND lat = 1 AND lng = 2", [today]);
        const beforeMissing = liveSimulator.boards[0].commandHistory().commands.length;
        await liveCollector.syncDailySchedules();
        expect(liveSimulator.boards[0].commandHistory().commands).toHaveLength(beforeMissing);
        await vi.waitFor(async () => {
          const current = await pool.query(`SELECT message FROM alerts WHERE board_id = $1
            AND kind = 'daily_schedule' AND closed_at IS NULL`, [board]);
          expect(current.rows).toHaveLength(1);
          expect(current.rows[0].message).toContain("No usable sunrise");
        });
        const outputSnapshot: ParserSnapshot = {
          controllerState: "connected",
          boards: [{ device: "environment-plan", boardId: board, path: "/dev/environment-plan", wasConnected: true,
            status: "connected", maintenanceDisabled: false, outputStatus: "warning", readings: [], errors: [] }],
        };
        expect(await reconcileOutputAlerts(pool, outputSnapshot)).toBe(false);
        outputSnapshot.boards[0].outputStatus = "alert";
        outputSnapshot.boards[0].boardId = "9223372036854775807";
        expect(await reconcileOutputAlerts(pool, outputSnapshot)).toBe(false);
        outputSnapshot.boards[0].boardId = board;
        expect(await reconcileOutputAlerts(pool, outputSnapshot)).toBe(true);
        expect(await reconcileOutputAlerts(pool, outputSnapshot)).toBe(false);
        expect((await pool.query(`SELECT kind, category FROM alerts WHERE parser_inactive_board = 'environment-plan'
          AND closed_at IS NULL`)).rows).toEqual([{ kind: "inactivity", category: "reading_errors" }]);
        outputSnapshot.boards[0].outputStatus = undefined;
        expect(await reconcileOutputAlerts(pool, outputSnapshot)).toBe(false);
        outputSnapshot.boards[0].outputStatus = "normal";
        outputSnapshot.boards[0].boardId = null;
        expect(await reconcileOutputAlerts(pool, outputSnapshot)).toBe(false);
        outputSnapshot.boards[0].boardId = board;
        expect(await reconcileOutputAlerts(pool, outputSnapshot)).toBe(true);
        expect((await pool.query(`SELECT count(*)::int AS count FROM alerts WHERE parser_inactive_board = 'environment-plan'
          AND closed_at IS NULL`)).rows[0].count).toBe(0);
        await vi.waitFor(async () => {
          const current = await pool.query(`SELECT state FROM parser_initialization_status WHERE board_id = $1`, [board]);
          expect(current.rows).toEqual([{ state: "initialized" }]);
        });
        const warning = await pool.query(`SELECT message FROM alerts WHERE board_id = $1
          AND kind = 'initialization' AND closed_at IS NULL`, [board]);
        expect(warning.rows).toHaveLength(1);
        expect(warning.rows[0].message).toContain("plan-missing-board");
        const send = (payload: object) => app.inject({
          method: "POST", url: "/internal/parser/events", headers: { "x-ezgreen-parser-secret": parserSecret }, payload,
        });
        const dailyFailure = { eventId: randomUUID(), type: "status", component: "dailySchedule", board: "environment-plan",
          boardId: board, state: "failed", message: "Daily update failed", notices: [], at: "2030-01-01T00:00:00.000Z" };
        expect((await send(dailyFailure)).statusCode).toBe(200);
        expect((await send(dailyFailure)).statusCode).toBe(200);
        expect((await send({ ...dailyFailure, message: "different" })).statusCode).toBe(409);
        const dailySuccess = { ...dailyFailure, eventId: randomUUID(), state: "updated", message: null,
          at: "2030-01-01T00:00:01.000Z", scheduleObservation: { boardId: board,
            temperatures: [{ zone: zoneProtocolId, zoneId: zone, dayStart: 300, nightStart: 1200 }] } };
        expect((await send(dailySuccess)).statusCode).toBe(200);
        expect((await send(dailySuccess)).statusCode).toBe(200);
        expect((await send({ ...dailySuccess, eventId: randomUUID(), boardId: "9223372036854775807",
          scheduleObservation: { ...dailySuccess.scheduleObservation, boardId: "9223372036854775807" } })).statusCode).toBe(409);
        expect((await send({ ...dailySuccess, eventId: randomUUID(),
          scheduleObservation: { ...dailySuccess.scheduleObservation, temperatures: [
            { zone: zoneProtocolId, zoneId: zone, dayStart: 1440, nightStart: 1200 },
          ] } })).statusCode).toBe(400);
        expect((await pool.query(`SELECT count(*)::int AS count FROM parser_schedule_observations WHERE event_id = $1`,
          [dailySuccess.eventId])).rows[0].count).toBe(1);
        expect((await pool.query(`SELECT state FROM parser_schedule_status_events WHERE event_id = ANY($1::uuid[])
          ORDER BY observed_at`, [[dailyFailure.eventId, dailySuccess.eventId]])).rows)
          .toEqual([{ state: "failed" }, { state: "updated" }]);
        const replacedBoard = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
          VALUES ('replaced-schedule-board', 'environment', 'replaced-schedule-port', 1000000) RETURNING id`)).rows[0].id;
        await pool.query("UPDATE boards SET deleted_at = now() WHERE id = $1", [replacedBoard]);
        const replacement = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
          VALUES ('replaced-schedule-board', 'environment', 'replacement-schedule-port', 1000000) RETURNING id`)).rows[0].id;
        const delayed = { ...dailyFailure, eventId: randomUUID(), board: "replaced-schedule-board", boardId: replacedBoard };
        expect((await send(delayed)).statusCode).toBe(200);
        expect((await pool.query("SELECT board_id FROM parser_schedule_status_events WHERE event_id = $1", [delayed.eventId])).rows)
          .toEqual([{ board_id: replacedBoard }]);
        expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE board_id = ANY($1::bigint[])",
          [[replacedBoard, replacement]])).rows[0].count).toBe(0);
        expect((await send({ ...dailyFailure, eventId: randomUUID() })).statusCode).toBe(200);
        expect((await pool.query(`SELECT count(*)::int AS count FROM alerts WHERE board_id = $1
          AND kind = 'daily_schedule' AND closed_at IS NULL`, [board])).rows[0].count).toBe(0);
        const failure = { eventId: randomUUID(), type: "status", component: "initialization", board: "environment-plan",
          state: "failed", message: "Configuration failed", notices: [], at: "2030-01-01T00:00:00.000Z" };
        expect((await send(failure)).statusCode).toBe(200);
        expect((await send(failure)).statusCode).toBe(200);
        expect((await send({ ...failure, message: "different" })).statusCode).toBe(409);
        const success = { ...failure, eventId: randomUUID(), state: "initialized", message: null,
          at: "2030-01-01T00:00:01.000Z" };
        expect((await send(success)).statusCode).toBe(200);
        expect((await send({ ...failure, eventId: randomUUID() })).statusCode).toBe(200);
        expect((await pool.query(`SELECT count(*)::int AS count FROM alerts WHERE board_id = $1
          AND kind = 'initialization' AND closed_at IS NULL`, [board])).rows[0].count).toBe(0);
        expect((await pool.query(`SELECT state FROM parser_initialization_status WHERE board_id = $1`, [board])).rows)
          .toEqual([{ state: "initialized" }]);
      }
      finally
      {
        await liveCollector?.stop();
        await liveSimulator.stop();
        await app.close();
      }
      await pool.query("UPDATE devices SET i2c_address = 'invalid' WHERE name = 'plan-cht'");
      await expect(loadEnvironmentHardware(pool, board)).rejects.toThrow("I2C address");
      await pool.query("UPDATE devices SET i2c_address = '44' WHERE name = 'plan-cht'");
      const duplicate = await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_zone_id, device_number, serial_bus, expander_board, relay)
        VALUES ('plan-duplicate', 'fan', $1, $2, 1, 1, 2, 9) RETURNING id`, [board, zone]);
      expect((await loadEnvironmentHardware(pool, board)).commands).toContain(
        `aF;${Number(duplicate.rows[0].id)};${zoneProtocolId};1;2;9\n`);
      await pool.query("UPDATE devices SET deleted_at = now() WHERE name = 'plan-duplicate'");
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [board]);
      await expect(loadEnvironmentHardware(pool, board)).rejects.toThrow("unavailable");
    }
    finally { await pool.end(); }
  }, 30000);

  it("stores captured plant IDs through reassignment and delayed recovery", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    const sink = new ParserEventStore(pool);
    try
    {
      const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('identity-board', 'plant', 'identity-port', 1000000) RETURNING id`)).rows[0].id;
      const plants = await pool.query(`INSERT INTO plants (name, device, plant, board_id)
        VALUES ('identity-first', 'identity-board', 1, $1), ('identity-second', 'identity-board', 2, $1)
        RETURNING id, name`, [board]);
      const first: string = plants.rows.find((row) => row.name === "identity-first").id;
      const second: string = plants.rows.find((row) => row.name === "identity-second").id;
      await pool.query(`INSERT INTO devices (name, device_type, board_id, serial_bus, expander_board, port, assigned_plant_id)
        VALUES ('identity-sensor', 'moisture_sensor', $1, 1, 1, 1, $2)`, [board, first]);
      const reading = (plantId: string, timestamp: number) => {
        const line = `pm;1;225;0;${timestamp}`;
        const message = parseMessage(line);
        return { device: "identity-board", key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date(`2026-01-01T00:00:0${timestamp}.000Z`), plantId };
      };
      const delayed = reading(first, 1);
      expect(await sink.reading(reading(first, 0))).toBe(true);
      await pool.query("UPDATE devices SET assigned_plant_id = $1 WHERE name = 'identity-sensor'", [second]);
      expect(await sink.reading(reading(second, 2))).toBe(true);
      expect(await sink.reading(delayed, randomUUID())).toBe(true);
      expect((await pool.query(`SELECT plant_id, value FROM plant_moisture
        WHERE device = 'identity-board' ORDER BY id`)).rows).toEqual([
        { plant_id: first, value: 2.25 }, { plant_id: second, value: 2.25 }, { plant_id: first, value: 2.25 },
      ]);
      await expect(sink.reading(reading("0", 4))).rejects.toThrow("Invalid plant identity");
    }
    finally { await sink.close(); }
  }, 30000);

  it("preserves zone identities through zone-number reuse and delayed readings", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    const sink = new ParserEventStore(pool);
    try
    {
      const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('zone-identity-board', 'environment', 'zone-identity-port', 1000000) RETURNING id`)).rows[0].id;
      const first: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('first zone', $1, 1) RETURNING id`, [board])).rows[0].id;
      const reading = (prefix: string, zoneId: string | undefined, timestamp: number) => {
        const line = `${prefix};1;225;${timestamp}`;
        const message = parseMessage(line);
        return { device: "zone-identity-board", key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date(`2026-01-01T00:00:0${timestamp}.000Z`),
          ...(zoneId === undefined ? {} : { zoneId }) };
      };
      for(const prefix of ["gZ", "gH", "gL"]) expect(await sink.reading(reading(prefix, first, 0))).toBe(true);
      await pool.query("UPDATE zones SET deleted_at = now() WHERE id = $1", [first]);
      const second: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('replacement zone', $1, 1) RETURNING id`, [board])).rows[0].id;
      for(const [prefix, table] of [["gZ", "temperature"], ["gH", "humidity"], ["gL", "luminosity"]])
      {
        expect(await sink.reading(reading(prefix, second, 2))).toBe(true);
        expect(await sink.reading(reading(prefix, first, 1), randomUUID())).toBe(true);
        expect(await sink.reading(reading(prefix, undefined, 3))).toBe(true);
        expect((await pool.query(`SELECT zone_id FROM ${table} WHERE device = 'zone-identity-board' ORDER BY id`)).rows)
          .toEqual([{ zone_id: first }, { zone_id: second }, { zone_id: first }, { zone_id: null }]);
      }
      const stateReading = (zoneId: string | undefined, timestamp: number) => {
        const line = `zF;1;on;${timestamp}`;
        const message = parseMessage(line);
        return { device: "zone-identity-board", key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date(`2026-01-01T00:00:0${timestamp}.000Z`),
          ...(zoneId === undefined ? {} : { zoneId }) };
      };
      for(const [identity, time] of [[first, 0], [second, 2], [first, 1], [undefined, 3]] as const)
        expect(await sink.reading(stateReading(identity, time), randomUUID())).toBe(true);
      expect((await pool.query("SELECT zone_id FROM equipment_state_readings WHERE board_id = $1 ORDER BY id", [board])).rows)
        .toEqual([{ zone_id: first }, { zone_id: second }, { zone_id: first }, { zone_id: null }]);
      await expect(sink.reading(reading("gZ", "0", 4))).rejects.toThrow("Invalid zone identity");
      await expect(sink.reading(reading("gt", first, 4))).rejects.toThrow("Invalid zone identity");
    }
    finally { await sink.close(); }
  }, 30000);

  it("passes calibrated plant readings from a simulated board through the Controller API", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    const apiPool = new pg.Pool({ ...settings, database: databases[6] });
    const parserSecret = "parser-secret-for-controller-tests-012345";
    const app = await createControllerServer(apiPool, "website-secret-for-controller-tests-012345", apiPool, null, parserSecret);
    const simulator = new Simulator([{ name: "calibrated-e2e", type: "plant", port: 0 }], 0, 100000);
    let collector: Collector | undefined;
    try
    {
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant, moisture_low, moisture_high)
        VALUES ('calibrated-e2e-plant', 'calibrated-e2e', 1, 25, 75) RETURNING id`)).rows[0].id;
      const alarm = (await pool.query(`INSERT INTO alarms (name, measurement, plant_id, low_value, high_value, enabled)
        VALUES ('calibrated-e2e-alarm', 'moisture', $1, 20, 70, true) RETURNING id`, [plant])).rows[0].id;
      await simulator.start();
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const controller = new ParserControllerClient(address, parserSecret);
      collector = new Collector({
        simulatorEnabled: true, discoveryIntervalMs: 100000,
        loadConfiguration: async () => ({ boardId: "1", boardType: "plant", commands: ["ap;1;1;2;3;3;1;20;70\n", "pe;1;0\n"],
          notices: [], moistureIdentities: [{ plant: 1, plantId: plant }], zoneIdentities: [],
          plannedDay: "2026-01-01", staleSchedule: false }),
        configs: [{ name: "calibrated-e2e", boardId: "1", boardType: "plant",
          port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      });
      await collector.start();
      await vi.waitFor(() => expect(collector?.snapshot()[0].initialization).toBe("initialized"));
      simulator.boards[0].send("pm;1;280;0;123");
      await vi.waitFor(() => expect(collector?.snapshot()[0].readings)
        .toContainEqual(expect.objectContaining({ kind: "plantMoisture", plantId: plant,
          moistureCalibration: { dry: 3, wet: 1 } })));
      const record = collector.snapshot()[0].readings.find((item) => item.kind === "plantMoisture");
      if(!record) throw new Error("Missing simulated moisture reading");
      expect(await controller.submitEvent({ id: randomUUID(), type: "reading", record }))
        .toMatchObject({ changed: true, persistence: "committed" });
      expect((await pool.query(`SELECT value, moisture_percent FROM plant_moisture WHERE plant_id = $1`, [plant])).rows)
        .toEqual([{ value: expect.closeTo(2.8), moisture_percent: 10 }]);
      expect((await pool.query("SELECT reading_value, moisture_verified FROM alerts WHERE alarm_id = $1", [alarm])).rows)
        .toEqual([{ reading_value: 10, moisture_verified: true }]);
      expect((await pool.query(`SELECT category, reading_value, range_low, range_high FROM alerts
        WHERE moisture_range_plant_id = $1 AND closed_at IS NULL`, [plant])).rows)
        .toEqual([{ category: "plants", reading_value: 10, range_low: 25, range_high: 75 }]);
    }
    finally
    {
      if(collector) await collector.stop();
      await simulator.stop();
      await app.close();
      await pool.end();
    }
  }, 30000);

  it("atomically tracks plant desired-range alerts using calibrated current readings", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    const otherPool = new pg.Pool({ ...settings, database: databases[6] });
    const sink = new ParserEventStore(pool);
    const otherSink = new ParserEventStore(otherPool);
    try
    {
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant, moisture_low, moisture_high)
        VALUES ('range-check-plant', 'range-check-board', 1, 20, 70) RETURNING id`)).rows[0].id;
      const reading = (line: string, seconds: number, calibrated = true) => {
        const message = parseMessage(line);
        return { device: "range-check-board", key: messageKey(message), kind: message.kind, line, message, plantId: plant,
          receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)),
          ...(calibrated ? { moistureCalibration: { dry: 3, wet: 1 } } : {}) };
      };
      const first = reading("pm;1;280;0;1", 1);
      const eventId = randomUUID();
      await pool.query("ALTER TABLE alerts ADD CONSTRAINT range_check_failure CHECK (kind <> 'moisture_range') NOT VALID");
      try
      {
        await expect(sink.reading(first, eventId)).rejects.toThrow();
        expect((await pool.query("SELECT id FROM plant_moisture WHERE plant_id = $1", [plant])).rows).toEqual([]);
        expect((await pool.query("SELECT event_id FROM ingestion_receipts WHERE event_id = $1", [eventId])).rows).toEqual([]);
      }
      finally { await pool.query("ALTER TABLE alerts DROP CONSTRAINT range_check_failure"); }
      expect(await sink.reading(first, eventId)).toBe(true);
      expect(await sink.reading(first, eventId)).toBe(true);
      await Promise.all([
        sink.reading(reading("pm;1;270;0;2", 2), randomUUID()),
        otherSink.reading(reading("pm;1;260;0;3", 3), randomUUID()),
      ]);
      let alerts = await pool.query(`SELECT kind, category, reading_value, closing_reason FROM alerts
        WHERE moisture_range_plant_id = $1 ORDER BY id`, [plant]);
      expect(alerts.rows).toEqual([{ kind: "moisture_range", category: "plants", reading_value: 10, closing_reason: "in_range" }]);
      expect(await sink.reading(reading("pm;1;280;0;4", 4), randomUUID())).toBe(true);
      expect(await sink.reading(reading("pm;1;200;0;5", 5, false), randomUUID())).toBe(true);
      alerts = await pool.query(`SELECT closing_reason FROM alerts WHERE moisture_range_plant_id = $1 ORDER BY id`, [plant]);
      expect(alerts.rows).toEqual([{ closing_reason: "in_range" }, { closing_reason: null }]);
      expect(await sink.reading(reading("pm;1;200;0;6", 6), randomUUID())).toBe(true);
      expect(await sink.reading(reading("pm;1;290;0;0", 0), randomUUID())).toBe(true);
      alerts = await pool.query(`SELECT closing_reason FROM alerts WHERE moisture_range_plant_id = $1 ORDER BY id`, [plant]);
      expect(alerts.rows).toEqual([{ closing_reason: "in_range" }, { closing_reason: "in_range" }]);
      expect(await sink.reading(reading("pm;1;100;0;7", 7), randomUUID())).toBe(true);
      alerts = await pool.query(`SELECT category, reading_value, closing_reason FROM alerts
        WHERE moisture_range_plant_id = $1 ORDER BY id DESC LIMIT 1`, [plant]);
      expect(alerts.rows).toEqual([{ category: "plants", reading_value: 100, closing_reason: null }]);
    }
    finally { await sink.close(); await otherSink.close(); }
  }, 30000);

  it("atomically checks captured readings against enabled alarms, including delayed recovery", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[6] });
    const pool = new pg.Pool({ ...settings, database: databases[6] });
    const sink = new ParserEventStore(pool);
    try
    {
      const zone: string = (await pool.query(`INSERT INTO zones (name, zone_number)
        VALUES ('alarm-reading-zone', 1) RETURNING id`)).rows[0].id;
      const other: string = (await pool.query(`INSERT INTO zones (name, zone_number)
        VALUES ('alarm-reading-other', 1) RETURNING id`)).rows[0].id;
      const plant: string = (await pool.query(`INSERT INTO plants (name, device, plant)
        VALUES ('alarm-reading-plant', 'alarm-reading-board', 1) RETURNING id`)).rows[0].id;
      const alarms = await pool.query(`INSERT INTO alarms (name, measurement, zone_id, plant_id, low_value, high_value, enabled)
        VALUES ('zone alarm', 'temperature', $1, NULL, 60, 80, true),
          ('other zone alarm', 'temperature', $2, NULL, 60, 80, true),
          ('disabled zone alarm', 'temperature', $1, NULL, 60, 80, false),
          ('plant alarm', 'moisture', NULL, $3, 20, 70, true),
          ('humidity alarm', 'humidity', $1, NULL, 30, 70, true),
          ('light alarm', 'luminosity', $1, NULL, 100, 500, true)
        RETURNING id, name`, [zone, other, plant]);
      const alarm = (name: string): string => alarms.rows.find((row) => row.name === name).id;
      const reading = (line: string, seconds: number, identity: { zoneId?: string; plantId?: string;
        moistureCalibration?: { dry: number; wet: number } }) => {
        const message = parseMessage(line);
        return { device: "alarm-reading-board", key: messageKey(message), kind: message.kind, line, message,
          receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)), ...identity };
      };
      const first = reading("gZ;1;8500;1", 1, { zoneId: zone });
      const eventId = randomUUID();
      expect(await sink.reading(first, eventId)).toBe(true);
      expect(await sink.reading(first, eventId)).toBe(true);
      expect(await sink.reading(reading("gZ;1;8600;2", 2, { zoneId: zone }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("pm;1;1500;0;2", 2, { plantId: plant }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("gH;1;2000;2", 2, { zoneId: zone }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("gL;1;60000;2", 2, { zoneId: zone }), randomUUID())).toBe(true);
      let alerts = await pool.query(`SELECT alarm_id, kind, category, reading_value, range_low, range_high, closed_at
        FROM alerts WHERE alarm_id = ANY($1::bigint[]) ORDER BY id`, [alarms.rows.map((row) => row.id)]);
      expect(alerts.rows).toEqual([
        { alarm_id: alarm("zone alarm"), kind: "alarm", category: "custom_alarms",
          reading_value: 85, range_low: 60, range_high: 80, closed_at: null },
        { alarm_id: alarm("humidity alarm"), kind: "alarm", category: "custom_alarms",
          reading_value: 20, range_low: 30, range_high: 70, closed_at: null },
        { alarm_id: alarm("light alarm"), kind: "alarm", category: "custom_alarms",
          reading_value: 600, range_low: 100, range_high: 500, closed_at: null },
      ]);
      await pool.query(`INSERT INTO alerts (kind, message, alarm_id) VALUES ('alarm', 'unverified', $1)`, [alarm("plant alarm")]);
      expect(await sink.reading(reading("gZ;1;8000;3", 3, { zoneId: zone }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("pm;1;2000;0;3", 3, { plantId: plant }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("gH;1;3000;3", 3, { zoneId: zone }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("gL;1;50000;3", 3, { zoneId: zone }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("gZ;1;9900;0", 0, { zoneId: zone }), randomUUID())).toBe(true);
      alerts = await pool.query(`SELECT alarm_id, closing_reason FROM alerts
        WHERE alarm_id = ANY($1::bigint[]) ORDER BY id`, [alarms.rows.map((row) => row.id)]);
      expect(alerts.rows).toEqual([
        { alarm_id: alarm("zone alarm"), closing_reason: "in_range" },
        { alarm_id: alarm("humidity alarm"), closing_reason: "in_range" },
        { alarm_id: alarm("light alarm"), closing_reason: "in_range" },
        { alarm_id: alarm("plant alarm"), closing_reason: null },
      ]);
      expect((await pool.query("SELECT closed_at FROM alerts WHERE alarm_id = $1", [alarm("plant alarm")])).rows)
        .toEqual([{ closed_at: null }]);
      const calibration = { dry: 3, wet: 1 };
      expect(await sink.reading(reading("pm;1;280;0;5", 5, { plantId: plant, moistureCalibration: calibration }), randomUUID())).toBe(true);
      let plantAlerts = await pool.query(`SELECT reading_value, closing_reason, moisture_verified
        FROM alerts WHERE alarm_id = $1 ORDER BY id`, [alarm("plant alarm")]);
      expect(plantAlerts.rows).toEqual([
        { reading_value: null, closing_reason: "superseded_unverified", moisture_verified: false },
        { reading_value: 10, closing_reason: null, moisture_verified: true },
      ]);
      expect(await sink.reading(reading("pm;1;200;0;6", 6, { plantId: plant }), randomUUID())).toBe(true);
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE alarm_id = $1 AND moisture_verified",
        [alarm("plant alarm")])).rows).toEqual([{ closing_reason: null }]);
      expect(await sink.reading(reading("pm;1;200;0;7", 7, { plantId: plant, moistureCalibration: calibration }), randomUUID())).toBe(true);
      expect(await sink.reading(reading("pm;1;290;0;4", 4, { plantId: plant }), randomUUID())).toBe(true);
      plantAlerts = await pool.query(`SELECT reading_value, closing_reason, moisture_verified
        FROM alerts WHERE alarm_id = $1 ORDER BY id`, [alarm("plant alarm")]);
      expect(plantAlerts.rows[1]).toEqual({ reading_value: 10, closing_reason: "in_range", moisture_verified: true });
      expect(plantAlerts.rows).toHaveLength(2);
      expect((await pool.query(`SELECT moisture_percent, calibration_dry, calibration_wet FROM plant_moisture
        WHERE plant_id = $1 AND device_time IN (5, 6, 7) ORDER BY device_time`, [plant])).rows).toEqual([
        { moisture_percent: 10, calibration_dry: 3, calibration_wet: 1 },
        { moisture_percent: null, calibration_dry: null, calibration_wet: null },
        { moisture_percent: 50, calibration_dry: 3, calibration_wet: 1 },
      ]);
      expect(await sink.reading(reading("gZ;1;9900;4", 4, {}), randomUUID())).toBe(true);
      expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE alarm_id = $1", [alarm("zone alarm")])).rows[0].count).toBe(1);
      await pool.query(`ALTER TABLE alerts ADD CONSTRAINT alarm_reading_test_reject CHECK (kind <> 'alarm') NOT VALID`);
      const retry = reading("gZ;1;9900;5", 5, { zoneId: zone });
      const retryId = randomUUID();
      try
      {
        await expect(sink.reading(retry, retryId)).rejects.toThrow();
        expect((await pool.query("SELECT count(*)::int AS count FROM temperature WHERE zone_id = $1 AND device_time = 5", [zone])).rows[0].count).toBe(0);
        expect((await pool.query("SELECT count(*)::int AS count FROM ingestion_receipts WHERE event_id = $1", [retryId])).rows[0].count).toBe(0);
      }
      finally { await pool.query("ALTER TABLE alerts DROP CONSTRAINT alarm_reading_test_reject"); }
      expect(await sink.reading(retry, retryId)).toBe(true);
      expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL",
        [alarm("zone alarm")])).rows[0].count).toBe(1);
      const mutation = await pool.connect();
      let transaction = false;
      try
      {
        await mutation.query("BEGIN");
        transaction = true;
        await mutation.query("UPDATE alarms SET enabled = false WHERE id = $1", [alarm("zone alarm")]);
        await mutation.query(`UPDATE alerts SET closed_at = now(), closing_reason = 'alarm_disabled'
          WHERE alarm_id = $1 AND closed_at IS NULL`, [alarm("zone alarm")]);
        let finished = false;
        const concurrent = sink.reading(reading("gZ;1;10000;6", 6, { zoneId: zone }), randomUUID())
          .then((result) => { finished = true; return result; });
        await new Promise((resolve) => setTimeout(resolve, 50));
        expect(finished).toBe(false);
        await mutation.query("COMMIT");
        transaction = false;
        expect(await concurrent).toBe(true);
        expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL",
          [alarm("zone alarm")])).rows[0].count).toBe(0);
      }
      finally
      {
        if(transaction) await mutation.query("ROLLBACK");
        mutation.release();
      }
    }
    finally { await sink.close(); }
  }, 30000);

  it("preserves NUL and other control characters in unparsed lines", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const line = "bad;\0;\x07;\r";
    try
    {
      await sink.unparsed({
        device: "test-board", path: "test-port", line, reason: "invalid\0", gapMs: 42, chunkBytes: 16,
        receivedAt: new Date("2026-01-01T00:00:00Z"),
      });
      const result = await pool.query("SELECT line, raw_line, reason, gap_ms, chunk_bytes FROM unparsed_messages WHERE device = 'test-board'");
      expect(result.rows).toEqual([{
        line: "bad;\\0;\x07;\r", raw_line: Buffer.from(line, "utf8"), reason: "invalid\\0", gap_ms: 42, chunk_bytes: 16,
      }]);
    }
    finally
    {
      await sink.close();
    }
  }, 30000);

  it("atomically deduplicates recovery records across retries and rejects conflicting IDs", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const other = new ParserEventStore(pool);
    const line = "gw;1;700;1";
    const message = parseMessage(line);
    const record = {
      device: "recovery-test", key: messageKey(message), kind: message.kind,
      line, message, receivedAt: new Date("2026-01-01T00:00:00Z"),
    };
    const eventId = randomUUID();
    try
    {
      await expect(sink.reading(record, eventId)).rejects.toThrow();
      expect((await pool.query("SELECT 1 FROM ingestion_receipts WHERE event_id = $1", [eventId])).rowCount).toBe(0);
      await pool.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('recovery-test', 'plant', 'test-recovery-port', 1000000)");
      expect(await Promise.all([sink.reading(record, eventId), other.reading(record, eventId)])).toEqual([true, true]);
      const changed = { ...record, line: "gw;1;800;2" };
      await expect(sink.reading(changed, eventId)).rejects.toThrow("conflicts with a different record");
      const unchanged = { ...record, line: "gw;1;700;2", message: parseMessage("gw;1;700;2") };
      const unchangedId = randomUUID();
      expect(await sink.reading(unchanged, unchangedId)).toBe(false);
      expect(await other.reading(unchanged, unchangedId)).toBe(false);
      const diagnostic = {
        device: "recovery-test", path: "test-recovery-port", line: "garbled", reason: "invalid",
        receivedAt: new Date("2026-01-01T00:00:01Z"), gapMs: 1, chunkBytes: 7,
      };
      const diagnosticId = randomUUID();
      await sink.unparsed(diagnostic, diagnosticId);
      await other.unparsed(diagnostic, diagnosticId);
      const connection = { device: "recovery-test", path: "test-recovery-port", event: "connected" as const, at: diagnostic.receivedAt };
      const connectionId = randomUUID();
      await sink.connection(connection, connectionId);
      await other.connection(connection, connectionId);
      const counts = await pool.query(`
        SELECT
          (SELECT count(*)::int FROM water_level_readings w JOIN boards b ON b.id = w.board_id WHERE b.name = 'recovery-test') AS readings,
          (SELECT count(*)::int FROM unparsed_messages WHERE device = 'recovery-test') AS diagnostics,
          (SELECT count(*)::int FROM connection_events WHERE device = 'recovery-test') AS connections
      `);
      expect(counts.rows).toEqual([{ readings: 1, diagnostics: 1, connections: 1 }]);
      const newer = { ...record, line: "gw;1;800;3", message: parseMessage("gw;1;800;3") };
      expect(await sink.reading(newer, randomUUID())).toBe(true);
      await expect(sink.reading(changed, eventId)).rejects.toThrow("conflicts with a different record");
      expect(await sink.reading(record, eventId)).toBe(true);
      await sink.connection(connection, connectionId);
      expect(await sink.reading(newer, randomUUID())).toBe(false);
    }
    finally
    {
      await sink.close();
    }
  }, 30000);

  it("replays staged readings after restart and an uncertain committed write", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const path = await mkdtemp(join(tmpdir(), "ezgreen-replay-test-"));
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const disconnectedServer = createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      disconnectedServer.once("error", reject);
      disconnectedServer.listen(0, "127.0.0.1", resolve);
    });
    const disconnectedAddress = disconnectedServer.address();
    if(!disconnectedAddress || typeof disconnectedAddress === "string") throw new Error("Expected TCP address");
    const unavailable = new ParserEventStore(new pg.Pool({
      ...settings, host: "127.0.0.1", port: disconnectedAddress.port, database: databases[0], connectionTimeoutMillis: 1000,
    }));
    const send = vi.fn();
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => {});
    let queue: RecoveryQueue | undefined;
    const handlerFor = (processor: EventProcessor) => (event: RecoveryEvent): Promise<boolean> => {
      switch(event.type)
      {
        case "reading": return processor.reading(event.record, event.id);
        case "unparsed": return processor.unparsed(event.record, event.id);
        case "connection": return processor.connection(event.record, event.id);
        case "status": return processor.status(event.record, event.id);
      }
    };
    const record = (line: string, receivedAt: Date): RecoveryEvent => {
      const message = parseMessage(line);
      return {
        id: randomUUID(), type: "reading",
        record: { device: "replay-test", key: messageKey(message), kind: message.kind, line, message, receivedAt },
      };
    };
    try
    {
      await pool.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('replay-test', 'plant', 'test-replay-port', 1000000)");
      let journal = await RecoveryJournal.open(path, async () => {});
      queue = new RecoveryQueue(journal, handlerFor(new EventProcessor(unavailable, { send })), () => {}, 60000);
      const first = record("gw;1;700;1", new Date("2026-01-01T00:00:00Z"));
      const second = record("gw;1;800;2", new Date("2026-01-01T00:01:00Z"));
      await Promise.all([queue.stage(first), queue.stage(second)]);
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "alert", source: "database" })));
      expect(send.mock.calls.some(([event]) => event.type === "change")).toBe(false);
      await queue.close();

      let uncertain = true;
      const sometimesUncertain: ReadingSink = {
        reading: async (reading, id) => {
          const result = await sink.reading(reading, id);
          if(uncertain)
          {
            uncertain = false;
            throw Object.assign(new Error("connection lost after commit"), { code: "ECONNRESET" });
          }
          return result;
        },
        unparsed: (reading, id) => sink.unparsed(reading, id),
        connection: (reading, id) => sink.connection(reading, id),
        close: async () => {},
      };
      journal = await RecoveryJournal.open(path, async () => {});
      queue = new RecoveryQueue(journal, handlerFor(new EventProcessor(sometimesUncertain, { send })), () => {}, 60000);
      send.mockClear();
      queue.retry();
      await vi.waitFor(() => expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "alert", source: "database" })));
      expect(send.mock.calls.some(([event]) => event.type === "change")).toBe(false);
      expect((await journal.entries()).map((entry) => entry.event.id)).toEqual([first.id, second.id]);
      queue.retry();
      await vi.waitFor(async () => expect(await journal.entries()).toHaveLength(0));
      const rows = await pool.query(`SELECT w.value, w.received_at FROM water_level_readings w
        JOIN boards b ON b.id = w.board_id WHERE b.name = 'replay-test' ORDER BY w.device_time`);
      expect(rows.rows).toEqual([
        { value: 7, received_at: new Date("2026-01-01T00:00:00Z") },
        { value: 8, received_at: new Date("2026-01-01T00:01:00Z") },
      ]);
      expect(send.mock.calls.filter(([event]) => event.type === "change")).toHaveLength(2);
    }
    finally
    {
      await queue?.close();
      await unavailable.close();
      await new Promise<void>((resolve, reject) => disconnectedServer.close((error) => error ? reject(error) : resolve()));
      await sink.close();
      errorLog.mockRestore();
      await rm(path, { recursive: true, force: true });
    }
  }, 30000);

  it("restores change-only state after the sink loses a successful commit response", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    try
    {
      await pool.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('uncertain-test', 'plant', 'test-uncertain-port', 1000000)");
      const line = "gw;1;700;1";
      const message = parseMessage(line);
      const reading = {
        device: "uncertain-test", key: messageKey(message), kind: message.kind,
        line, message, receivedAt: new Date("2026-01-01T00:00:00Z"),
      };
      const client = await pool.connect();
      const query = client.query.bind(client);
      let loseResponse = true;
      vi.spyOn(client, "query").mockImplementation(async (...args) => {
        const result = await query(...args);
        if(args[0] === "COMMIT" && loseResponse)
        {
          loseResponse = false;
          throw Object.assign(new Error("lost commit response"), { code: "ECONNRESET" });
        }
        return result;
      });
      const connect = vi.spyOn(pool, "connect").mockResolvedValueOnce(client);
      const id = randomUUID();
      await expect(sink.reading(reading, id)).rejects.toThrow("lost commit response");
      connect.mockRestore();
      expect(await sink.reading(reading, id)).toBe(true);
      const unchanged = { ...reading, line: "gw;1;700;2", message: parseMessage("gw;1;700;2") };
      expect(await sink.reading(unchanged, randomUUID())).toBe(false);
      const rows = await pool.query(`SELECT count(*)::int AS count FROM water_level_readings w
        JOIN boards b ON b.id = w.board_id WHERE b.name = 'uncertain-test'`);
      expect(rows.rows).toEqual([{ count: 1 }]);
      const newer = { ...reading, line: "gw;1;800;3", message: parseMessage("gw;1;800;3") };
      expect(await sink.reading(newer, randomUUID())).toBe(true);
      const duplicateClient = await pool.connect();
      const duplicateQuery = duplicateClient.query.bind(duplicateClient);
      vi.spyOn(duplicateClient, "query").mockImplementation(async (...args) => {
        const result = await duplicateQuery(...args);
        if(args[0] === "COMMIT") throw new Error("lost duplicate commit response");
        return result;
      });
      const duplicateConnect = vi.spyOn(pool, "connect").mockResolvedValueOnce(duplicateClient);
      await expect(sink.reading(reading, id)).rejects.toThrow("lost duplicate commit response");
      duplicateConnect.mockRestore();
      expect(await sink.reading(reading, id)).toBe(true);
      expect(await sink.reading(newer, randomUUID())).toBe(false);
    }
    finally { await sink.close(); }
  }, 30000);

  it("stores window position and automatic-control replies for their registered board", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    try
    {
      await pool.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('window-test', 'window', 'test-window-port', 1000000)");
      for(const line of ["wc;s;c;123", "wc;1;0;0;1;1;1"])
      {
        const message = parseMessage(line);
        await sink.reading({
          device: "window-test", key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date("2026-01-01T00:00:00Z"),
        });
      }
      const position = await pool.query(`SELECT p.position, p.state, p.device_time
        FROM window_position_readings p JOIN boards b ON b.id = p.board_id WHERE b.name = 'window-test'`);
      const automatic = await pool.query(`SELECT a.front_open, a.front_close, a.side_open, a.side_close,
        a.top_open, a.top_close, a.device_time FROM window_automatic_readings a
        JOIN boards b ON b.id = a.board_id WHERE b.name = 'window-test'`);
      expect(position.rows).toEqual([{ position: "side", state: "closed", device_time: "123" }]);
      expect(automatic.rows).toEqual([{
        front_open: true, front_close: false, side_open: false, side_close: true,
        top_open: true, top_close: true, device_time: null,
      }]);
    }
    finally
    {
      await sink.close();
    }
  }, 30000);

  it("stores equipment states, water levels, and device information", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    try
    {
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES
        ('equipment-test', 'environment', 'test-equipment-port', 1000000),
        ('water-test', 'plant', 'test-water-port', 1000000)`);
      for(const [device, line] of [
        ["equipment-test", "zF;2;on;125"],
        ["equipment-test", "zT;2;2;126"],
        ["equipment-test", "zT;2;0;127"],
        ["equipment-test", "zH;2;off;128"],
        ["equipment-test", "dF;3;1;2;3;2"],
        ["equipment-test", "dZ;1;0;0;0;0;0;0;0;0;0;0;0;0;0;9000;8000;9000;8000;6700;7000;6700;7000;500;600;0;0;0;0;0;0;0"],
        ["water-test", "gw;4;725;129"],
      ])
      {
        const message = parseMessage(line);
        await sink.reading({
          device, key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date("2026-01-01T00:00:00Z"),
        });
      }
      const equipment = await pool.query(`SELECT e.zone_number, e.equipment, e.state, e.stage, e.device_time
        FROM equipment_state_readings e JOIN boards b ON b.id = e.board_id
        WHERE b.name = 'equipment-test' ORDER BY e.device_time`);
      expect(equipment.rows).toEqual([
        { zone_number: "2", equipment: "fan", state: "on", stage: null, device_time: "125" },
        { zone_number: "2", equipment: "heater", state: "on", stage: 2, device_time: "126" },
        { zone_number: "2", equipment: "heater", state: "off", stage: null, device_time: "127" },
        { zone_number: "2", equipment: "humidifier", state: "off", stage: null, device_time: "128" },
      ]);
      const water = await pool.query(`SELECT w.sensor_number, w.value, w.device_time
        FROM water_level_readings w JOIN boards b ON b.id = w.board_id WHERE b.name = 'water-test'`);
      expect(water.rows).toEqual([{ sensor_number: "4", value: 7.25, device_time: "129" }]);
      const info = await pool.query(`SELECT d.reply_type, d.source_number, d.fields, d.raw_line
        FROM device_information_replies d JOIN boards b ON b.id = d.board_id WHERE b.name = 'equipment-test' ORDER BY d.id`);
      expect(info.rows).toEqual([{
        reply_type: "fan", source_number: "3", fields: [1, 2, 3, 2], raw_line: "dF;3;1;2;3;2",
      }, {
        reply_type: "zone", source_number: "1",
        fields: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 90, 80, 90, 80, 67, 70, 67, 70, 5, 600, 0, 0,
          false, false, false, 0, false],
        raw_line: "dZ;1;0;0;0;0;0;0;0;0;0;0;0;0;0;9000;8000;9000;8000;6700;7000;6700;7000;500;600;0;0;0;0;0;0;0",
      }]);
      const missing = parseMessage("gw;4;725;130");
      await expect(sink.reading({
        device: "missing-board", key: messageKey(missing), kind: missing.kind,
        line: "gw;4;725;130", message: missing, receivedAt: new Date("2026-01-01T00:00:00Z"),
      })).rejects.toThrow();
    }
    finally
    {
      await sink.close();
    }
  }, 30000);

  it("persists configuration transitions once and serializes writes for each board", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const client = await pool.connect();
    try
    {
      const makeRecord = (line: string) => {
        const message = parseMessage(line, "environment");
        return { device: "configuration-test", key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date("2026-01-01T00:00:00Z") };
      };
      const eventId = randomUUID();
      const fallback = makeRecord("dfcfg");
      expect(await sink.reading(fallback, eventId)).toBe(true);
      expect(await sink.reading(fallback, eventId)).toBe(true);
      await client.query("BEGIN");
      await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 20261227))", ["configuration-test"]);
      let completed = false;
      const configured = sink.reading(makeRecord("cfgok"), randomUUID()).then(() => { completed = true; });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(completed).toBe(false);
      expect(await sink.reading({ ...fallback, device: "configuration-other" }, randomUUID())).toBe(true);
      await client.query("COMMIT");
      await configured;
      const result = await pool.query(`SELECT device, state FROM board_configuration_events
        WHERE device IN ('configuration-test', 'configuration-other') ORDER BY id`);
      expect(result.rows).toEqual([
        { device: "configuration-test", state: "default" },
        { device: "configuration-other", state: "default" },
        { device: "configuration-test", state: "configured" },
      ]);
    }
    finally
    {
      await client.query("ROLLBACK");
      client.release();
      await sink.close();
    }
  }, 30000);

  it("replays configuration transitions in order after recovery journal reopening", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const path = await mkdtemp(join(tmpdir(), "ezgreen-config-replay-test-"));
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    let queue: RecoveryQueue | undefined;
    try
    {
      let journal = await RecoveryJournal.open(path, async () => {});
      for(const [line, at] of [["dfcfg", "2026-01-01T00:00:00Z"], ["cfgok", "2026-01-01T00:00:01Z"]])
      {
        const message = parseMessage(line, "environment");
        await journal.stage({ id: randomUUID(), type: "reading", record: {
          device: "configuration-replay", key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date(at),
        } });
      }
      journal = await RecoveryJournal.open(path, async () => {});
      const send = vi.fn();
      const failures: unknown[] = [];
      const processor = new EventProcessor(sink, { send });
      queue = new RecoveryQueue(journal, async (event) => {
        if(event.type !== "reading") throw new Error("Unexpected recovery event");
        return processor.reading(event.record, event.id);
      }, (error) => failures.push(error));
      queue.retry();
      await vi.waitFor(async () => expect(await journal.entries()).toHaveLength(0));
      expect((await pool.query(`SELECT state FROM board_configuration_events
        WHERE device = 'configuration-replay' ORDER BY id`)).rows).toEqual([
        { state: "default" }, { state: "configured" },
      ]);
      expect(send.mock.calls.filter(([event]) => event.type === "change").map(([event]) => event.kind))
        .toEqual(["defaultConfiguration", "configurationComplete"]);
      expect(failures).toEqual([]);
    }
    finally
    {
      await queue?.close();
      await sink.close();
      await rm(path, { recursive: true, force: true });
    }
  }, 30000);

  it("stores configuration status received from a simulated environmental board", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const simulator = new Simulator([{ name: "configuration-simulator", type: "environment", port: 0 }], 0);
    const events: ParserNotification[] = [];
    const failures: unknown[] = [];
    const processor = new EventProcessor(sink, { send: (event) => events.push(event) });
    let collector: Collector | undefined;
    try
    {
      await simulator.start();
      collector = new Collector({ simulatorEnabled: true, configs: [{
        name: "configuration-simulator", boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000,
      }] });
      collector.on("reading", (record) => { void processor.reading(record, randomUUID()).catch((error: unknown) => failures.push(error)); });
      collector.on("deviceError", ({ error }) => failures.push(error));
      await collector.start();
      simulator.boards[0].send("dfcfg");
      simulator.boards[0].send("cfgok");
      await vi.waitFor(async () => expect((await pool.query(`SELECT state FROM board_configuration_events
        WHERE device = 'configuration-simulator' ORDER BY id`)).rows).toEqual([
        { state: "default" }, { state: "configured" },
      ]));
      expect(events.filter((event) => event.type === "change").map((event) => event.kind))
        .toEqual(["defaultConfiguration", "configurationComplete"]);
      expect(failures).toEqual([]);
    }
    finally
    {
      await collector?.stop();
      await simulator.stop();
      await sink.close();
    }
  }, 30000);

  it("deduplicates only successfully stored values and resets after reconnect", async () =>
  {
    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const record = (line: string) =>
    {
      const message = parseMessage(line);
      return {
        device: "dedup-test", key: messageKey(message), kind: message.kind,
        line, message, receivedAt: new Date("2026-01-01T00:00:00Z"),
      };
    };
    try
    {
      await expect(sink.reading(record("gw;1;700;1"))).rejects.toThrow();
      await pool.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('dedup-test', 'plant', 'test-dedup-port', 1000000)");
      const concurrent = await Promise.all([
        sink.reading(record("gw;1;700;2")),
        sink.reading(record("gw;1;700;3")),
      ]);
      expect(concurrent).toEqual([true, false]);
      expect(await sink.reading(record("gw;1;800;4"))).toBe(true);
      await sink.connection({ device: "dedup-test", path: "test-dedup-port", event: "disconnected", at: new Date() });
      await sink.connection({ device: "dedup-test", path: "test-dedup-port", event: "connected", at: new Date() });
      expect(await sink.reading(record("gw;1;800;5"))).toBe(true);
      expect(await sink.reading(record("gw;2;800;6"))).toBe(true);
      await sink.reading(record("P007;1"));
      await sink.reading(record("P007;1"));
      await sink.reading(record("dF;3;1;2;3;2"));
      await sink.reading(record("dF;3;1;2;3;2"));
      const restarted = new ParserEventStore(new pg.Pool({ ...settings, database: databases[0] }));
      try
      {
        expect(await restarted.reading(record("gw;1;800;7"))).toBe(true);
      }
      finally
      {
        await restarted.close();
      }
      const water = await pool.query(`SELECT w.sensor_number, w.value, w.device_time FROM water_level_readings w
        JOIN boards b ON b.id = w.board_id WHERE b.name = 'dedup-test' ORDER BY w.device_time`);
      expect(water.rows).toEqual([
        { sensor_number: "1", value: 7, device_time: "2" }, { sensor_number: "1", value: 8, device_time: "4" },
        { sensor_number: "1", value: 8, device_time: "5" }, { sensor_number: "2", value: 8, device_time: "6" },
        { sensor_number: "1", value: 8, device_time: "7" },
      ]);
      const errors = await pool.query("SELECT COUNT(*)::int AS count FROM device_errors WHERE device = 'dedup-test'");
      expect(errors.rows).toEqual([{ count: 2 }]);
      const info = await pool.query(`SELECT COUNT(*)::int AS count FROM device_information_replies d
        JOIN boards b ON b.id = d.board_id WHERE b.name = 'dedup-test'`);
      expect(info.rows).toEqual([{ count: 2 }]);
    }
    finally
    {
      await sink.close();
    }
  }, 30000);

  it("upgrades an older schema without deleting legacy tables or error rows", async () =>
  {
    const client = await connect(databases[1]);
    try
    {
      await client.query(`CREATE TABLE device_errors (
        id BIGSERIAL PRIMARY KEY, device TEXT NOT NULL, scope TEXT NOT NULL,
        code TEXT NOT NULL, description TEXT NOT NULL, plant INTEGER, pump INTEGER,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now(), cleared_at TIMESTAMPTZ
      )`);
      await client.query("INSERT INTO device_errors (device, scope, code, description) VALUES ('test', 'plant', 'P001', 'preserve')");
      await client.query("CREATE TABLE readings (value INTEGER NOT NULL); INSERT INTO readings VALUES (42)");
      await client.query("CREATE TABLE sensors (value INTEGER NOT NULL); INSERT INTO sensors VALUES (43)");
      await client.query(`CREATE TABLE unparsed_messages (
        id BIGSERIAL PRIMARY KEY, device TEXT NOT NULL, path TEXT NOT NULL, line TEXT NOT NULL,
        reason TEXT NOT NULL, gap_ms INTEGER NOT NULL, chunk_bytes INTEGER NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      await client.query("INSERT INTO unparsed_messages (device, path, line, reason, gap_ms, chunk_bytes) VALUES ('old-board', 'port', $1, 'invalid', 2, 4)", ["old;\x07"]);
      await client.query(`CREATE TABLE plant_sensors (
        id BIGSERIAL PRIMARY KEY, device TEXT NOT NULL, serial_bus INTEGER NOT NULL,
        board INTEGER NOT NULL, port INTEGER NOT NULL, calibration_dry REAL,
        calibration_wet REAL, enabled BOOLEAN NOT NULL DEFAULT true,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        UNIQUE (device, serial_bus, board, port)
      )`);
      await client.query("INSERT INTO plant_sensors (device, serial_bus, board, port) VALUES ('old-board', 1, 1, 1)");
      await client.query(`CREATE TABLE plants (
        id BIGSERIAL PRIMARY KEY, name TEXT NOT NULL, image_url TEXT, device TEXT NOT NULL, plant INTEGER NOT NULL,
        plant_sensor_id BIGINT REFERENCES plant_sensors (id), moisture_low REAL, moisture_high REAL,
        watering_enabled BOOLEAN NOT NULL DEFAULT true, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (device, plant), UNIQUE (plant_sensor_id)
      )`);
      await client.query("INSERT INTO plants (name, device, plant) VALUES ('legacy watering', 'old-board', 1)");
    }
    finally
    {
      await client.end();
    }

    runScript("scripts/migrate.mjs", { ...process.env, PGDB: databases[1] });
    const upgraded = await connect(databases[1]);
    try
    {
      const errors = await upgraded.query("SELECT description, target_type, target, detail FROM device_errors");
      const readings = await upgraded.query("SELECT value FROM readings");
      const sensors = await upgraded.query("SELECT value FROM sensors");
      const oldSensors = await upgraded.query("SELECT device FROM plant_sensors");
      const newDevices = await upgraded.query("SELECT id FROM devices");
      const oldLine = await upgraded.query("SELECT raw_line FROM unparsed_messages");
      const reconciliation = await upgraded.query("SELECT baseline_id FROM parser_error_reconciliation_state");
      const oldPlant = await upgraded.query("SELECT watering_enabled FROM plants WHERE name = 'legacy watering'");
      const newPlant = await upgraded.query(`INSERT INTO plants (name, device, plant)
        VALUES ('new watering', 'old-board', 2) RETURNING watering_enabled`);

      expect(errors.rows).toEqual([{ description: "preserve", target_type: null, target: null, detail: null }]);
      expect(readings.rows).toEqual([{ value: 42 }]);
      expect(sensors.rows).toEqual([{ value: 43 }]);
      expect(oldSensors.rows).toEqual([{ device: "old-board" }]);
      expect(newDevices.rows).toEqual([]);
      expect(oldLine.rows).toEqual([{ raw_line: Buffer.from("old;\x07", "utf8") }]);
      expect(reconciliation.rows).toEqual([{ baseline_id: "1" }]);
      expect(oldPlant.rows).toEqual([{ watering_enabled: true }]);
      expect(newPlant.rows).toEqual([{ watering_enabled: false }]);
    }
    finally
    {
      await upgraded.end();
    }
  }, 30000);

  it("rolls back all schema changes when an existing row violates a constraint", async () =>
  {
    const client = await connect(databases[2]);
    try
    {
      await client.query(`CREATE TABLE device_errors (
        id BIGSERIAL PRIMARY KEY, device TEXT NOT NULL, scope TEXT NOT NULL,
        code TEXT NOT NULL, description TEXT NOT NULL, plant INTEGER, pump INTEGER,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now(), cleared_at TIMESTAMPTZ
      )`);
      await client.query("INSERT INTO device_errors (device, scope, code, description) VALUES ('test', 'invalid', 'P001', 'preserve')");
    }
    finally
    {
      await client.end();
    }

    const result = runScriptProcess("scripts/migrate.mjs", { ...process.env, PGDB: databases[2] });

    expect(result.status).not.toBe(0);
    const unchanged = await connect(databases[2]);
    try
    {
      const tables = await unchanged.query("SELECT to_regclass('public.plants') AS plants, to_regclass('public.schema_migrations') AS migrations");
      const rows = await unchanged.query("SELECT description FROM device_errors");

      expect(tables.rows[0]).toEqual({ plants: null, migrations: null });
      expect(rows.rows).toEqual([{ description: "preserve" }]);
    }
    finally
    {
      await unchanged.end();
    }
  }, 30000);

  it("resets only a separate E2E database to the same fixed fixtures", async () =>
  {
    const env = { ...process.env, E2E_DB_NAME: databases[0] };
    const snapshot = async () =>
    {
      const client = await connect(databases[0]);
      try
      {
        const result = await client.query(`SELECT
          (SELECT json_agg(row_to_json(b) ORDER BY b.name)
             FROM (SELECT name, board_type, port_path FROM boards) b) AS boards,
          (SELECT json_agg(row_to_json(p) ORDER BY p.name)
             FROM (SELECT name, device, plant, moisture_low, moisture_high FROM plants) p) AS plants,
          (SELECT json_agg(row_to_json(u) ORDER BY u.display_name)
             FROM (SELECT display_name, temperature_unit, notifications_enabled FROM app_users) u) AS users`);
        return result.rows[0];
      }
      finally
      {
        await client.end();
      }
    };

    runScript("scripts/reset-e2e-db.mjs", env);
    const first = await snapshot();
    expect(first.boards).toHaveLength(3);
    expect(first.plants).toHaveLength(1);
    expect(first.users).toHaveLength(2);
    const client = await connect(databases[0]);
    try
    {
      await client.query("INSERT INTO boards (name, board_type, port_path, baud_rate) VALUES ('temporary', 'plant', 'sim://temporary', 1000000)");
    }
    finally
    {
      await client.end();
    }
    runScript("scripts/reset-e2e-db.mjs", env);
    expect(await snapshot()).toEqual(first);

    const refused = runScriptProcess("scripts/reset-e2e-db.mjs", {
      ...process.env, PGDB: databases[0], E2E_DB_NAME: databases[0],
    });
    expect(refused.status).not.toBe(0);
    expect(await snapshot()).toEqual(first);

    const invalid = runScriptProcess("scripts/reset-e2e-db.mjs", {
      ...process.env, E2E_DB_NAME: "not_a_test_database",
    });
    expect(invalid.status).not.toBe(0);

    const rollbackClient = await connect(databases[0]);
    try
    {
      await expect(resetE2eDatabase(rollbackClient, databases[0], settings.database,
        "INSERT INTO nonexistent_seed_table VALUES (1)")).rejects.toThrow();
    }
    finally
    {
      await rollbackClient.end();
    }
    expect(await snapshot()).toEqual(first);
  }, 30000);

  it("uses the seeded simulator identities to store readings and an injected P007", async () =>
  {
    runScript("scripts/reset-e2e-db.mjs", { ...process.env, E2E_DB_NAME: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const simulator = new Simulator([{ name: "e2e:plant", type: "plant", port: 0 }], 0, 25);
    let collector: Collector | undefined;
    const failures: unknown[] = [];
    const notifications: ParserNotification[] = [];
    const processor = new EventProcessor(sink, { send: (event) => notifications.push(event) });
    try
    {
      const seeded = await pool.query("SELECT name, board_type, port_path FROM boards ORDER BY name");
      const expected = E2E_BOARDS.map((item) => ({
        name: item.name, board_type: item.type, port_path: `sim://127.0.0.1:${item.port}`,
      })).sort((a, b) => a.name.localeCompare(b.name));
      expect(seeded.rows).toEqual(expected);
      expect((await pool.query("SELECT watering_enabled FROM plants WHERE name = 'E2E plant'")).rows)
        .toEqual([{ watering_enabled: false }]);

      await simulator.start();
      collector = new Collector({
        simulatorEnabled: true,
        configs: [{ name: "e2e:plant", boardType: "plant", port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      });
      collector.on("reading", (record) => {
        void processor.reading(record).catch((error: unknown) => failures.push(error));
      });
      collector.on("connection", (record) => { void processor.connection(record).catch((error: unknown) => failures.push(error)); });
      collector.on("status", (event) => processor.boardStatus(event));
      collector.on("deviceError", ({ error }) => failures.push(error));
      await collector.start();
      await collector.send("e2e:plant", formatCommand("plant.addPlant", 1, 1, 1, 1, 1.2, 3.1, 40, 70).slice(0, -1));
      await collector.send("e2e:plant", formatCommand("plant.done").slice(0, -1));
      await vi.waitFor(async () => {
        const readings = await pool.query("SELECT plant, sensor_id, value FROM plant_moisture WHERE device = 'e2e:plant'");
        expect(readings.rows).toEqual([{ plant: null, sensor_id: "1", value: 2.25 }]);
      });
      const response = await fetch(`http://127.0.0.1:${simulator.port}/boards/e2e%3Aplant/action`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "send", line: "P007;1" }),
      });
      expect(response.status).toBe(200);
      await vi.waitFor(async () => {
        const errors = await pool.query("SELECT code, plant FROM device_errors WHERE device = 'e2e:plant'");
        expect(errors.rows).toEqual([{ code: "P007", plant: null }]);
      });
      await vi.waitFor(() => {
        expect(notifications.some((event) => event.type === "change" && event.board === "e2e:plant" && event.kind === "plantMoisture")).toBe(true);
        expect(notifications.some((event) => event.type === "alert" && event.source === "board" && event.board === "e2e:plant")).toBe(true);
      });
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try
      {
        const missing = parseMessage("gw;1;725;130");
        await processor.reading({
          device: "not-registered", key: messageKey(missing), kind: missing.kind,
          line: "gw;1;725;130", message: missing, receivedAt: new Date("2026-01-01T00:00:00Z"),
        });
        expect(notifications.some((event) => event.type === "alert" && event.source === "database" && event.board === "not-registered")).toBe(true);
        expect(notifications.some((event) => event.type === "change" && event.board === "not-registered")).toBe(false);
        expect(notifications.some((event) => event.type === "status" && event.component === "controller" && event.state === "disconnected")).toBe(false);
      }
      finally
      {
        log.mockRestore();
      }
      expect(failures).toEqual([]);
    }
    finally
    {
      if(collector) await collector.stop();
      await simulator.stop();
      await sink.close();
    }
  }, 30000);

  it("keeps another simulated board reading during a disconnect and reconnect", async () =>
  {
    runScript("scripts/reset-e2e-db.mjs", { ...process.env, E2E_DB_NAME: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const simulator = new Simulator([
      { name: "e2e:plant", type: "plant", port: 0 },
      { name: "e2e:environment", type: "environment", port: 0 },
    ], 0, 25);
    let collector: Collector | undefined;
    const failures: unknown[] = [];
    const processor = new EventProcessor(sink, { send: () => {} });
    try
    {
      await simulator.start();
      collector = new Collector({
        simulatorEnabled: true,
        discoveryIntervalMs: 5000,
        configs: simulator.boards.map((board) => ({
          name: board.config.name, boardType: board.config.type,
          port: `sim://127.0.0.1:${board.port}`, baudRate: 1000000,
        })),
      });
      collector.on("reading", (record) => { void processor.reading(record).catch((error: unknown) => failures.push(error)); });
      collector.on("connection", (record) => { void processor.connection(record).catch((error: unknown) => failures.push(error)); });
      await collector.start();
      await collector.send("e2e:plant", "ap;1;1;1;1;1.2;3.1;40;70");
      await collector.send("e2e:plant", "dn");
      await collector.send("e2e:environment", "az;1");
      await collector.send("e2e:environment", "dn");
      await vi.waitFor(async () => {
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM plant_moisture WHERE device = 'e2e:plant'")).rows[0].count).toBe(1);
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM temperature WHERE device = 'e2e:environment' AND value = 72")).rows[0].count).toBe(1);
      });

      simulator.boards[0].setSilent(true);
      simulator.boards[0].disconnect();
      await vi.waitFor(async () => {
        const events = await pool.query("SELECT event FROM connection_events WHERE device = 'e2e:plant' ORDER BY id");
        expect(events.rows.map((row) => row.event)).toEqual(["connected", "disconnected"]);
      });
      simulator.boards[1].send("gZ;1;7600;1770000000");
      await vi.waitFor(async () => {
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM temperature WHERE device = 'e2e:environment' AND value = 76")).rows[0].count).toBe(1);
      });

      await collector.sync();
      await vi.waitFor(async () => {
        const events = await pool.query("SELECT event FROM connection_events WHERE device = 'e2e:plant' ORDER BY id");
        expect(events.rows.map((row) => row.event)).toEqual(["connected", "disconnected", "connected"]);
      });
      simulator.boards[0].setSilent(false);
      await collector.send("e2e:plant", "ap;1;1;1;1;1.2;3.1;40;70");
      await collector.send("e2e:plant", "dn");
      await vi.waitFor(async () => {
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM plant_moisture WHERE device = 'e2e:plant'")).rows[0].count).toBe(2);
      });
      expect(failures).toEqual([]);
    }
    finally
    {
      if(collector) await collector.stop();
      await simulator.stop();
      await sink.close();
    }
  }, 30000);

  it("continues processing simulated readings when notifications are rejected", async () =>
  {
    runScript("scripts/reset-e2e-db.mjs", { ...process.env, E2E_DB_NAME: databases[0] });
    const pool = new pg.Pool({ ...settings, database: databases[0] });
    const sink = new ParserEventStore(pool);
    const simulator = new Simulator([{ name: "e2e:plant", type: "plant", port: 0 }], 0, 25);
    const unavailable = createHttpServer((_request, response) => {
      response.writeHead(503);
      response.end();
    });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const failures: unknown[] = [];
    let collector: Collector | undefined;
    try
    {
      await new Promise<void>((resolve, reject) => {
        unavailable.once("error", reject);
        unavailable.listen(0, "127.0.0.1", resolve);
      });
      const address = unavailable.address();
      if(!address || typeof address === "string") throw new Error("Missing test listener address");
      const processor = new EventProcessor(sink, new NotificationClient(`http://127.0.0.1:${address.port}/events`, "test-secret-".padEnd(32, "x"), 250));
      await simulator.start();
      collector = new Collector({
        simulatorEnabled: true,
        configs: [{ name: "e2e:plant", boardType: "plant", port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      });
      collector.on("reading", (record) => { void processor.reading(record).catch((error: unknown) => failures.push(error)); });
      await collector.start();
      await collector.send("e2e:plant", "ap;1;1;1;1;1.2;3.1;40;70");
      await collector.send("e2e:plant", "dn");
      await vi.waitFor(async () => {
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM plant_moisture WHERE device = 'e2e:plant' AND value = 2.25")).rows[0].count).toBe(1);
        expect(failures.some((error) => error instanceof Error && error.message.includes("HTTP 503"))).toBe(true);
      });
      simulator.boards[0].send("pm;1;250;1;1770000000");
      await vi.waitFor(async () => {
        expect((await pool.query("SELECT COUNT(*)::int AS count FROM plant_moisture WHERE device = 'e2e:plant' AND value = 2.5")).rows[0].count).toBe(1);
      });
      expect(failures.every((error) => error instanceof Error && error.message.includes("HTTP 503"))).toBe(true);
    }
    finally
    {
      if(collector) await collector.stop();
      await simulator.stop();
      await sink.close();
      if(unavailable.listening) await new Promise<void>((resolve, reject) => unavailable.close((error) => error ? reject(error) : resolve()));
      log.mockRestore();
    }
  }, 30000);
});
