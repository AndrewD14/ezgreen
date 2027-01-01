import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer as createHttpServer, get } from "node:http";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import pg from "pg";
import WebSocket from "ws";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { databaseSettings } from "../scripts/database.mjs";
import { createPool } from "../src/db.ts";
import { createServer } from "../src/server.ts";
import { authorize } from "../src/authorization.ts";
import { downloadHistory } from "../src/history/download.ts";
import { EventProcessor } from "../../ezgreen-parser/src/notifications/eventProcessor.ts";
import { ParserControllerClient } from "../../ezgreen-parser/src/controller/client.ts";
import { ControllerEventSink } from "../../ezgreen-parser/src/controller/eventSink.ts";
import { RecoveryJournal } from "../../ezgreen-parser/src/recovery/journal.ts";
import { NotificationClient, type ParserNotification } from "../../ezgreen-parser/src/notifications/client.ts";
import { Collector, ParserApiRequestError, type DeviceSnapshot } from "../../ezgreen-parser/src/collector.ts";
import { createDiagnosticsServer } from "../../ezgreen-parser/src/diagnostics/server.ts";
import { Simulator } from "../../ezgreen-parser/src/simulator/simulator.ts";
import { ParserEventStore } from "../src/parser/eventStore.ts";
import { ParserEventProcessor } from "../src/parser/eventProcessor.ts";
import { ParserEventRecovery } from "../src/parser/eventRecovery.ts";
import { ParserPersistenceAlerts } from "../src/parser/persistenceAlerts.ts";
import { checkReadingAlarms } from "../src/parser/readingAlarms.ts";
import { loadBoardRegistry } from "../src/parser/boardRegistry.ts";
import { loadPlantConfiguration } from "../src/parser/plantConfiguration.ts";
import { BoardConfigurationCache } from "../src/parser/configurationCache.ts";
import { publishParserEvent } from "../src/parser/eventNotifications.ts";
import type { ReadingRecord } from "ezgreen-parser/events";
import { messageKey, parseMessage } from "../../ezgreen-parser/src/serial/serialProtocol.ts";
import { ConnectionAlertMonitor, reconcileConnectionAlerts, reconcileOutputAlerts } from "../src/connectionAlerts.ts";
import { BoardErrorMonitor, InvalidBoardErrorReport, reconcileBoardErrors } from "../src/boardErrorReconciliation.ts";
import { ConfigurationAlertMonitor, reconcileConfigurationAlerts } from "../src/configurationAlerts.ts";
import { readParserDiagnostics, type ParserSnapshot } from "../src/parserDiagnostics.ts";
import { claimWindowAutomaticTransitions, finishWindowAutomaticTransition,
  latestTemperatureTransition, liveTemperatureSchedule, recoverUncertainWindowTransitions, rejectWindowAutomaticGuard,
  reserveDeferredWindowTransition } from "../src/windowSchedule.ts";
import { WindowAutomaticMonitor } from "../src/windowAutomatic.ts";
import { TopicHub } from "../src/topics.ts";
import { utcDay } from "../src/sun/sunTimes.ts";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const controllerRoot = fileURLToPath(new URL("../", import.meta.url));

describe.skipIf(!enabled)("PostgreSQL authorization", () =>
{
  const database = `controller_${randomUUID().replaceAll("-", "")}_e2e`;
  let settings: ReturnType<typeof databaseSettings>;
  let admin: pg.Client;
  let created = false;

  beforeAll(async () =>
  {
    try { process.loadEnvFile(join(controllerRoot, ".env")); }
    catch(error)
    {
      if(!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
    }
    settings = databaseSettings();
    admin = new pg.Client({
      ...settings, database: "postgres",
      user: process.env.E2E_ADMIN_USER || settings.user,
      password: process.env.E2E_ADMIN_PASSWORD || settings.password,
    });
    await admin.connect();
    const exists = await admin.query("SELECT 1 FROM pg_database WHERE datname = $1", [database]);
    if(exists.rowCount) throw new Error("Refusing to use an existing test database");
    await admin.query(`CREATE DATABASE ${pg.escapeIdentifier(database)} OWNER ${pg.escapeIdentifier(settings.user)}`);
    created = true;
    const migration = spawnSync(process.execPath, ["scripts/migrate.mjs"], {
      cwd: controllerRoot, env: { ...process.env, PGDB: database }, encoding: "utf8",
    });
    if(migration.status !== 0) throw new Error(`Test database migration failed: ${migration.stderr}`);
  }, 30000);

  afterAll(async () =>
  {
    if(!admin) return;
    try
    {
      if(created) await admin.query(`DROP DATABASE ${pg.escapeIdentifier(database)}`);
    }
    finally
    {
      await admin.end();
    }
  }, 30000);

  const manageUsers = async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    const previous = await pool.query<{ id: string }>("SELECT id FROM app_users WHERE enabled");
    try
    {
      await pool.query("UPDATE app_users SET enabled = false WHERE id = ANY($1::bigint[])", [previous.rows.map((row) => row.id)]);
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('manage-admin', true, 'F', false), ('manage-user', true, 'F', false) RETURNING id, display_name`);
      const admin: string = users.rows.find((row) => row.display_name === "manage-admin").id;
      const user: string = users.rows.find((row) => row.display_name === "manage-user").id;
      for(const [id, code] of [[admin, "ADMIN"], [user, "USER"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const headers = (id: string) => ({ "x-ezgreen-secret": secret, "x-ezgreen-user-id": id });
      const role = (actor: string, target: string, value: string) => app.inject({
        method: "PUT", url: `/internal/admin/users/${target}/role`, headers: headers(actor), payload: { role: value },
      });
      const action = (actor: string, target: string, method: "DELETE" | "POST", operation = "") =>
        app.inject({ method, url: `/internal/admin/users/${target}${operation}`, headers: headers(actor) });
      expect((await app.inject({ method: "GET", url: "/internal/admin/users" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/internal/admin/users", headers: headers(user) })).statusCode).toBe(403);
      expect((await role(user, admin, "USER")).statusCode).toBe(403);
      expect((await role(admin, user, "RECOVERY")).statusCode).toBe(400);
      expect((await role(admin, "0", "USER")).statusCode).toBe(400);
      expect((await role(admin, "9223372036854775807", "USER")).statusCode).toBe(404);
      const listed = await app.inject({ method: "GET", url: "/internal/admin/users", headers: headers(admin) });
      expect(listed.json().users.filter((item: { id: string }) => item.id === admin || item.id === user))
        .toEqual(expect.arrayContaining([
          { id: admin, name: "manage-admin", enabled: true, role: "ADMIN" },
          { id: user, name: "manage-user", enabled: true, role: "USER" },
        ]));
      expect((await role(admin, admin, "USER")).statusCode).toBe(409);
      expect((await action(admin, admin, "POST", "/disable")).statusCode).toBe(409);
      expect((await action(admin, admin, "DELETE")).statusCode).toBe(409);
      await pool.query(`ALTER TABLE user_roles ADD CONSTRAINT user_role_test_reject
        CHECK (user_id <> ${user}::bigint OR deleted_at IS NULL) NOT VALID`);
      try
      {
        expect((await role(admin, user, "ADMIN")).statusCode).toBe(503);
        expect((await app.inject({ method: "GET", url: "/internal/me", headers: headers(user) })).statusCode).toBe(200);
        expect((await role(user, admin, "USER")).statusCode).toBe(403);
      }
      finally { await pool.query("ALTER TABLE user_roles DROP CONSTRAINT user_role_test_reject"); }
      expect((await role(admin, user, "ADMIN")).json()).toEqual({ id: user, role: "ADMIN" });
      expect((await role(user, admin, "USER")).json()).toEqual({ id: admin, role: "USER" });
      expect((await role(admin, user, "USER")).statusCode).toBe(403);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`, { headers: headers(admin) });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["plant"] }));
      await subscribed;
      expect((await action(user, admin, "POST", "/disable")).json()).toEqual({ id: admin, enabled: false });
      expect((await app.inject({ method: "GET", url: "/internal/me", headers: headers(admin) })).statusCode).toBe(403);
      const closed = once(socket, "close");
      await app.topicHub.publish(["plant"]);
      expect((await closed)[0]).toBe(1008);
      expect((await action(user, admin, "POST", "/enable")).json()).toEqual({ id: admin, enabled: true });
      expect((await role(user, admin, "ADMIN")).statusCode).toBe(200);
      const results = await Promise.all([role(admin, user, "USER"), role(user, admin, "USER")]);
      expect(results.filter((result) => result.statusCode === 200)).toHaveLength(1);
      expect(results.filter((result) => result.statusCode === 403 || result.statusCode === 409)).toHaveLength(1);
      const activeAdmins = await pool.query<{ id: string }>(`
        SELECT u.id FROM app_users u JOIN user_roles ur ON ur.user_id = u.id AND ur.deleted_at IS NULL
        JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL AND r.code = 'ADMIN'
        WHERE u.id = ANY($1::bigint[]) AND u.enabled AND u.deleted_at IS NULL`, [[admin, user]]);
      expect(activeAdmins.rows).toHaveLength(1);
      const remaining = activeAdmins.rows[0].id;
      const other = remaining === admin ? user : admin;
      expect((await action(remaining, other, "DELETE")).json()).toEqual({ id: other, deleted: true });
      expect((await pool.query(`SELECT deleted_at, (SELECT count(*)::int FROM user_roles WHERE user_id = u.id) AS role_count
        FROM app_users u WHERE id = $1`, [other])).rows).toEqual([{ deleted_at: expect.any(Date), role_count: 2 }]);
      expect((await action(remaining, other, "DELETE")).statusCode).toBe(404);
    }
    finally
    {
      await pool.query("UPDATE app_users SET enabled = true WHERE id = ANY($1::bigint[])", [previous.rows.map((row) => row.id)]);
      await app.close();
    }
  };

  it("uses active current roles and rejects revoked or disabled accounts", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    app.get("/test/admin", async (request, reply) => {
      const userId = await authorize(request, reply, pool, secret, "ADMIN");
      return userId === null ? reply : { userId };
    });

    try
    {
      const users = await pool.query(`
        INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('developer', true, 'F', false), ('regular', true, 'F', false)
        RETURNING id, display_name
      `);
      const roles = await pool.query("INSERT INTO roles (code) VALUES ('developer'), ('regular') RETURNING id, code");
      const id = (name: string): string => users.rows.find((row) => row.display_name === name).id;
      const role = (name: string): string => roles.rows.find((row) => row.code === name).id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2), ($3, $4)",
        [id("developer"), role("developer"), id("regular"), role("regular")]);
      const migration = await readFile(join(controllerRoot, "sql", "migrations", "012_application_role_names.sql"), "utf8");
      await pool.query(migration);
      const renamed = await pool.query("SELECT id, code FROM roles ORDER BY id");
      expect(renamed.rows).toEqual([
        { id: role("developer"), code: "ADMIN" },
        { id: role("regular"), code: "USER" },
      ]);
      const client = await pool.connect();
      try
      {
        await client.query("BEGIN");
        await client.query("INSERT INTO roles (code) VALUES ('developer')");
        await expect(client.query(migration)).rejects.toThrow("corresponding ADMIN or USER role already exists");
        await client.query("ROLLBACK");
      }
      finally
      {
        client.release();
      }
      const request = (userId: string) => app.inject({
        method: "GET", url: "/internal/me?role=developer&userId=1",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": userId, "x-role": "developer" },
      });

      expect((await request(id("developer"))).json()).toEqual({ userId: id("developer") });
      expect((await request(id("regular"))).json()).toEqual({ userId: id("regular") });
      const adminRequest = (userId: string) => app.inject({
        method: "GET", url: "/test/admin",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": userId },
      });
      expect((await adminRequest(id("developer"))).statusCode).toBe(200);
      expect((await adminRequest(id("regular"))).statusCode).toBe(403);
      await pool.query(`INSERT INTO connection_events (device, path, event, at)
        SELECT 'diagnostic-board', 'serial-path', 'connected',
          '2020-01-01T00:00:00Z'::timestamptz + n * interval '1 minute'
        FROM generate_series(1, 55) n`);
      await pool.query(`INSERT INTO connection_events (device, path, event, at)
        VALUES ('other-board', 'other-path', 'disconnected', '2020-01-03T00:00:00Z')`);
      await pool.query(`INSERT INTO unparsed_messages
        (device, path, line, raw_line, reason, gap_ms, chunk_bytes, received_at)
        VALUES ('diagnostic-board', 'serial-path', 'bad', decode('62006164', 'hex'), 'invalid', 2, 4, '2020-01-02T00:00:00Z')`);
      await pool.query(`INSERT INTO device_errors (device, scope, code, description, plant, received_at)
        SELECT 'diagnostic-board', 'plant', 'P007', 'sensor error', n,
          '2020-01-01T00:00:00Z'::timestamptz + n * interval '1 minute'
        FROM generate_series(1, 55) n`);
      await pool.query(`INSERT INTO device_errors (device, scope, code, description, target_type, target, detail, received_at, cleared_at)
        VALUES ('other-board', 'environment', 'E001', 'fan error', 'fan', 3, 'detail',
          '2020-01-03T00:00:00Z', '2020-01-04T00:00:00Z')`);
      const adminHeaders = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": id("developer") };
      const userHeaders = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": id("regular") };
      for(const path of ["connections", "unparsed", "errors"])
      {
        const url = `/internal/admin/diagnostics/${path}`;
        expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
        expect((await app.inject({ method: "GET", url, headers: userHeaders })).statusCode).toBe(403);
        expect((await app.inject({ method: "GET", url: `${url}?board=a&board=b`, headers: adminHeaders })).statusCode).toBe(400);
        expect((await app.inject({ method: "GET", url: `${url}?unknown=x`, headers: adminHeaders })).statusCode).toBe(400);
        expect((await app.inject({ method: "GET", url: `${url}?before=0`, headers: adminHeaders })).statusCode).toBe(400);
        expect((await app.inject({ method: "GET", url: `${url}?before=9223372036854775807`, headers: adminHeaders })).statusCode).toBe(400);
      }
      const connections = await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/connections?board=diagnostic-board", headers: adminHeaders,
      });
      expect(connections.json().items).toHaveLength(50);
      expect(connections.json().items[0]).toEqual(expect.objectContaining({
        board: "diagnostic-board", path: "serial-path", event: "connected", at: "2020-01-01T00:55:00.000Z",
      }));
      const connectionPage = await app.inject({ method: "GET", headers: adminHeaders,
        url: `/internal/admin/diagnostics/connections?board=diagnostic-board&before=${connections.json().nextBefore}` });
      expect(connectionPage.json().items).toHaveLength(5);
      expect(connectionPage.json().nextBefore).toBeNull();
      expect((await app.inject({ method: "GET", headers: adminHeaders,
        url: `/internal/admin/diagnostics/connections?board=other-board&before=${connections.json().nextBefore}` })).statusCode).toBe(400);
      const allConnections = await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/connections", headers: adminHeaders,
      });
      expect(allConnections.json().items[0].board).toBe("other-board");
      const unparsed = await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/unparsed?board=diagnostic-board", headers: adminHeaders,
      });
      expect(unparsed.json().items).toEqual([expect.objectContaining({
        board: "diagnostic-board", path: "serial-path", line: "bad", rawLineBase64: "YgBhZA==",
        reason: "invalid", gapMs: 2, chunkBytes: 4, receivedAt: "2020-01-02T00:00:00.000Z",
      })]);
      expect((await app.inject({ method: "GET", headers: adminHeaders,
        url: `/internal/admin/diagnostics/unparsed?before=${unparsed.json().items[0].id}` })).json())
        .toEqual({ items: [], nextBefore: null });
      expect((await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/unparsed?board=other-board", headers: adminHeaders,
      })).json().items).toEqual([]);
      const errors = await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/errors?board=diagnostic-board", headers: adminHeaders,
      });
      expect(errors.json().items).toHaveLength(50);
      expect(errors.json().items[0]).toEqual(expect.objectContaining({
        board: "diagnostic-board", scope: "plant", code: "P007", description: "sensor error",
        plant: 55, receivedAt: "2020-01-01T00:55:00.000Z", clearedAt: null,
      }));
      const allErrors = await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/errors", headers: adminHeaders,
      });
      expect(allErrors.json().items[0]).toEqual(expect.objectContaining({
        board: "other-board", targetType: "fan", targetId: "3", targetIdIsDatabaseId: false,
        detail: "detail", clearedAt: "2020-01-04T00:00:00.000Z",
      }));
      await pool.query(`INSERT INTO device_errors (device, scope, code, description, received_at)
        SELECT 'tie-board', 'board', 'U100', 'timeout',
          '2020-01-01T00:00:00Z'::timestamptz + n * interval '1 microsecond'
        FROM generate_series(1, 55) n`);
      const expectedOrder = (await pool.query("SELECT id FROM device_errors WHERE device = 'tie-board' ORDER BY received_at DESC, id DESC")).rows
        .map((row) => row.id);
      const firstErrors = (await app.inject({ method: "GET", headers: adminHeaders,
        url: "/internal/admin/diagnostics/errors?board=tie-board" })).json();
      const secondErrors = (await app.inject({ method: "GET", headers: adminHeaders,
        url: `/internal/admin/diagnostics/errors?board=tie-board&before=${firstErrors.nextBefore}` })).json();
      expect([...firstErrors.items, ...secondErrors.items].map((row: { id: string }) => row.id)).toEqual(expectedOrder);
      expect(secondErrors.nextBefore).toBeNull();
      await pool.query("UPDATE user_roles SET deleted_at = now() WHERE user_id = $1", [id("developer")]);
      expect((await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/connections", headers: adminHeaders,
      })).statusCode).toBe(403);
      await pool.query("UPDATE user_roles SET deleted_at = NULL WHERE user_id = $1", [id("developer")]);
      await pool.query(`
        INSERT INTO alerts (kind, message, opened_at, closed_at)
        VALUES ('board', 'open issue', '2026-01-02T00:00:00Z', NULL),
          ('board', 'resolved issue', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00Z')
      `);
      await pool.query("INSERT INTO alerts (kind, message) SELECT 'board', 'new issue ' || n FROM generate_series(1, 50) n");
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": id("regular") };
      const openAlerts = await app.inject({
        method: "GET", url: "/internal/alerts/open", headers,
      });
      expect(openAlerts.statusCode).toBe(200);
      const firstPage = openAlerts.json();
      expect(firstPage.alerts).toHaveLength(50);
      expect(firstPage.nextBefore).toBe(firstPage.alerts[49].id);
      const secondPage = await app.inject({
        method: "GET", url: `/internal/alerts/open?before=${firstPage.nextBefore}`, headers,
      });
      expect(secondPage.json().alerts).toEqual([
        expect.objectContaining({ kind: "board", message: "open issue", openedAt: "2026-01-02T00:00:00.000Z" }),
      ]);
      expect(secondPage.json().nextBefore).toBeNull();
      expect((await app.inject({ method: "GET", url: "/internal/alerts/open?before=0", headers })).statusCode).toBe(400);
      await pool.query("UPDATE alerts SET closing_reason = 'resolved' WHERE message = 'resolved issue'");
      const history = await app.inject({ method: "GET", url: "/internal/alerts/history", headers });
      expect(history.statusCode).toBe(200);
      const historyFirst = history.json();
      expect(historyFirst.alerts).toHaveLength(50);
      const historySecond = await app.inject({
        method: "GET", url: `/internal/alerts/history?before=${historyFirst.nextBefore}`, headers,
      });
      expect(historySecond.json()).toEqual({
        alerts: [
          expect.objectContaining({
            message: "resolved issue", closedAt: "2026-01-01T01:00:00.000Z",
            closingReason: "resolved", acknowledgedAt: null, acknowledgedBy: null,
          }),
          expect.objectContaining({ message: "open issue", closedAt: null, closingReason: null }),
        ],
        nextBefore: null,
      });
      expect((await app.inject({ method: "GET", url: "/internal/alerts/history?before=0", headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/alerts/history" })).statusCode).toBe(401);
      const plant = (await pool.query("INSERT INTO plants (name, device, plant) VALUES ('history plant', 'history-board', 1) RETURNING id")).rows[0].id;
      const zone = (await pool.query("INSERT INTO zones (name, zone_number) VALUES ('history zone', 1) RETURNING id")).rows[0].id;
      const device = (await pool.query("INSERT INTO devices (name, device_type) VALUES ('history device', 'fan') RETURNING id")).rows[0].id;
      await pool.query("UPDATE alerts SET plant_id = $1, zone_id = $2, device_id = $3 WHERE message = 'resolved issue'", [plant, zone, device]);
      const filtered = await app.inject({
        method: "GET", headers,
        url: `/internal/alerts/history?from=2026-01-01T00:30:00Z&to=2026-01-02T00:00:00Z&plantId=${plant}&zoneId=${zone}&deviceId=${device}`,
      });
      expect(filtered.json().alerts).toEqual([expect.objectContaining({ message: "resolved issue" })]);
      const boundary = await app.inject({
        method: "GET", headers, url: "/internal/alerts/history?from=2026-01-01T01:00:00Z&to=2026-01-02T00:00:00Z",
      });
      expect(boundary.json().alerts).toEqual([]);
      await pool.query(`
        INSERT INTO alerts (kind, message, zone_id, opened_at, closed_at)
        VALUES ('board', 'older than week', $1, now() - interval '10 days', now() - interval '8 days'),
          ('board', 'within week', $1, now() - interval '6 days', now() - interval '5 days'),
          ('board', 'spans week boundary', $1, now() - interval '8 days', now() - interval '6 days')
      `, [zone]);
      const recent = await app.inject({
        method: "GET", url: `/internal/alerts/history?recent=true&zoneId=${zone}`, headers,
      });
      expect(recent.statusCode).toBe(200);
      expect(recent.json().alerts.map((alert: { message: string }) => alert.message)).toEqual([
        "spans week boundary", "within week",
      ]);
      expect(Date.parse(recent.json().range.to) - Date.parse(recent.json().range.from)).toBe(7 * 24 * 60 * 60 * 1000);
      expect(recent.json().nextBefore).toBeNull();
      const recentFirst = (await app.inject({ method: "GET", url: "/internal/alerts/history?recent=true", headers })).json();
      expect(recentFirst.alerts).toHaveLength(50);
      expect(recentFirst.nextBefore).toBe(recentFirst.alerts[49].id);
      const recentSecond = (await app.inject({
        method: "GET", url: `/internal/alerts/history?recent=true&before=${recentFirst.nextBefore}`, headers,
      })).json();
      expect(recentSecond.nextBefore).toBeNull();
      expect(recentSecond.alerts).toEqual(expect.arrayContaining([expect.objectContaining({ message: "open issue" })]));
      expect(recentSecond.alerts.some((alert: { message: string }) => alert.message === "older than week")).toBe(false);
      for(const query of [
        "from=2026-02-30T00:00:00Z", "from=0000-01-01T00:00:00Z",
        "from=2026-01-02T00:00:00Z&to=2026-01-01T00:00:00Z",
        "deviceId=0", "zoneId=1&zoneId=2", "unknown=1", "recent=false",
        "recent=true&recent=true", "recent=true&from=2026-01-01T00:00:00Z",
      ])
      {
        expect((await app.inject({ method: "GET", url: `/internal/alerts/history?${query}`, headers })).statusCode).toBe(400);
      }
      expect((await app.inject({
        method: "GET", url: "/internal/alerts/history",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": id("developer") },
      })).statusCode).toBe(200);
      const alertIds = await pool.query("SELECT id, message FROM alerts WHERE message IN ('open issue', 'resolved issue')");
      const alertId = (message: string): string => alertIds.rows.find((row) => row.message === message).id;
      const acknowledge = (alert: string, userId: string, payload?: object) => app.inject({
        method: "POST", url: `/internal/alerts/${alert}/acknowledge`,
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": userId }, payload,
      });
      const acknowledged = await acknowledge(alertId("open issue"), id("regular"), { userId: id("developer") });
      expect(acknowledged.statusCode).toBe(200);
      expect(acknowledged.json()).toEqual({
        id: alertId("open issue"), acknowledgedAt: expect.any(String),
        acknowledgedBy: id("regular"), closedAt: null,
      });
      expect((await acknowledge(alertId("open issue"), id("developer"))).json()).toEqual(acknowledged.json());
      const closed = await acknowledge(alertId("resolved issue"), id("developer"));
      expect(closed.json()).toEqual(expect.objectContaining({
        acknowledgedBy: id("developer"), closedAt: "2026-01-01T01:00:00.000Z",
      }));
      expect((await acknowledge("0", id("regular"))).statusCode).toBe(400);
      expect((await acknowledge("9223372036854775807", id("regular"))).statusCode).toBe(404);
      expect((await app.inject({
        method: "POST", url: `/internal/alerts/${alertId("open issue")}/acknowledge`,
      })).statusCode).toBe(401);
      const preference = (userId: string, method: "GET" | "PUT", payload?: object) => app.inject({
        method, url: "/internal/me/temperature-unit",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": userId }, payload,
      });
      expect((await preference(id("developer"), "GET")).json()).toEqual({ unit: "F" });
      const update = await preference(id("developer"), "PUT", { unit: "C", userId: id("regular") });
      expect(update.statusCode).toBe(200);
      expect(update.json()).toEqual({ unit: "C" });
      expect((await preference(id("developer"), "GET")).json()).toEqual({ unit: "C" });
      expect((await preference(id("regular"), "GET")).json()).toEqual({ unit: "F" });
      expect((await preference(id("regular"), "PUT", { unit: "C" })).statusCode).toBe(200);
      const stored = await pool.query("SELECT display_name, temperature_unit FROM app_users ORDER BY display_name");
      expect(stored.rows).toEqual([
        { display_name: "developer", temperature_unit: "C" },
        { display_name: "regular", temperature_unit: "C" },
      ]);
      const notifications = (userId: string, method: "GET" | "PUT", payload?: object) => app.inject({
        method, url: "/internal/me/notifications-enabled",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": userId }, payload,
      });
      expect((await notifications(id("regular"), "GET")).json()).toEqual({ enabled: false });
      expect((await notifications(id("regular"), "PUT", { enabled: true, userId: id("developer") })).json()).toEqual({ enabled: true });
      expect((await notifications(id("developer"), "GET")).json()).toEqual({ enabled: false });
      expect((await notifications(id("regular"), "PUT", { enabled: "false" })).statusCode).toBe(400);
      expect((await notifications(id("regular"), "GET")).json()).toEqual({ enabled: true });
      const categories = (userId: string, method: "GET" | "PUT", category = "", payload?: object) => app.inject({
        method, url: `/internal/me/notification-preferences${category ? `/${category}` : ""}`,
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": userId }, payload,
      });
      const unset = ["plants", "temperature", "windows", "custom_alarms", "reading_errors"]
        .map((category) => ({ category, enabled: null, whileClosed: null }));
      expect((await categories(id("regular"), "GET")).json()).toEqual({ categories: unset });
      expect((await categories(id("regular"), "PUT", "plants", { enabled: true, whileClosed: false })).json())
        .toEqual({ category: "plants", enabled: true, whileClosed: false });
      expect((await categories(id("regular"), "PUT", "reading_errors", { enabled: false, whileClosed: true })).statusCode).toBe(200);
      expect((await categories(id("regular"), "GET")).json()).toEqual({ categories: [
        { category: "plants", enabled: true, whileClosed: false }, ...unset.slice(1, 4),
        { category: "reading_errors", enabled: false, whileClosed: true },
      ] });
      expect((await categories(id("developer"), "GET")).json()).toEqual({ categories: unset });
      expect((await categories(id("regular"), "PUT", "plants", { enabled: false, whileClosed: true })).json())
        .toEqual({ category: "plants", enabled: false, whileClosed: true });
      for(const [category, body] of [
        ["other", { enabled: true, whileClosed: true }],
        ["plants", { enabled: true }],
        ["plants", { enabled: true, whileClosed: "true" }],
        ["plants", { enabled: true, whileClosed: true, userId: id("developer") }],
      ] as const)
        expect((await categories(id("regular"), "PUT", category, body)).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/me/notification-preferences" })).statusCode).toBe(401);
      expect((await notifications(id("regular"), "GET")).json()).toEqual({ enabled: true });
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [id("developer")]);
      expect((await request(id("developer"))).statusCode).toBe(403);
      expect((await acknowledge(alertId("open issue"), id("developer"))).statusCode).toBe(403);
      expect((await notifications(id("developer"), "PUT", { enabled: true })).statusCode).toBe(403);
      expect((await categories(id("developer"), "GET")).statusCode).toBe(403);
      expect((await categories(id("developer"), "PUT", "plants", { enabled: true, whileClosed: true })).statusCode).toBe(403);
      expect((await app.inject({
        method: "GET", url: "/internal/alerts/history",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": id("developer") },
      })).statusCode).toBe(403);
      expect((await app.inject({
        method: "GET", url: "/internal/alerts/open",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": id("developer") },
      })).statusCode).toBe(403);
      expect((await preference(id("developer"), "PUT", { unit: "F" })).statusCode).toBe(403);
      await pool.query("UPDATE app_users SET enabled = true WHERE id = $1", [id("developer")]);
      await pool.query("UPDATE user_roles SET deleted_at = now() WHERE user_id = $1", [id("developer")]);
      expect((await request(id("developer"))).statusCode).toBe(403);
      await pool.query("UPDATE user_roles SET deleted_at = NULL WHERE user_id = $1", [id("developer")]);
      await pool.query("UPDATE roles SET deleted_at = now() WHERE id = $1", [role("developer")]);
      expect((await request(id("developer"))).statusCode).toBe(403);
      await pool.query("UPDATE roles SET deleted_at = NULL WHERE id = $1", [role("developer")]);
      await pool.query("UPDATE app_users SET deleted_at = now() WHERE id = $1", [id("developer")]);
      expect((await request(id("developer"))).statusCode).toBe(403);
    }
    finally
    {
      await app.close();
    }
  }, 30000);

  it("manages existing users and prevents concurrent removal of the last enabled ADMIN", manageUsers, 30000);

  it("opens and clears default-configuration alerts and reconciles missed notifications", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    let monitor: ConfigurationAlertMonitor | null = null;
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('configuration-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('configuration-board', 'environment', 'configuration-port', 1000000),
               ('configuration-missed', 'environment', 'configuration-missed-port', 1000000)`);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const events: ParserNotification[] = [];
      const processor = new EventProcessor(new ParserEventStore(pool), { send: (event) => events.push(event) });
      const write = async (device: string, line: string, at: string) => {
        const message = parseMessage(line, "environment");
        expect(await processor.reading({ device, key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date(at) }, randomUUID())).toBe(true);
        const event = events.findLast((item) => item.type === "change" && item.board === device);
        if(!event) throw new Error("Missing configuration notification");
        return event;
      };
      const send = (payload: object) => app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload });
      const fallback = await write("configuration-board", "dfcfg", "2026-01-02T03:04:05.000Z");
      expect((await send({ ...fallback, at: "2026-01-02T03:04:06.000Z" })).statusCode).toBe(409);
      expect((await send(fallback)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toEqual([{ type: "refresh", topic: "alert" }]));
      expect((await send(fallback)).statusCode).toBe(200);
      const repeated = await write("configuration-board", "dfcfg", "2026-01-02T03:04:07.000Z");
      expect((await send(repeated)).statusCode).toBe(200);
      let alerts = await pool.query(`SELECT opened_at, closed_at, closing_reason FROM alerts
        WHERE parser_default_configuration_board = 'configuration-board' ORDER BY id`);
      expect(alerts.rows).toEqual([{ opened_at: new Date("2026-01-02T03:04:05.000Z"), closed_at: null, closing_reason: null }]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const inventory = async () => (await app.inject({ method: "GET", url: "/internal/admin/inventory", headers })).json();
      expect((await inventory()).boards).toContainEqual(expect.objectContaining({
        name: "configuration-board", lastConfigurationState: "default", lastConfigurationAt: expect.any(String),
      }));
      const configured = await write("configuration-board", "cfgok", "2026-01-02T03:04:10.000Z");
      expect(configured.kind).toBe("configurationComplete");
      expect((await send(configured)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect((await send(fallback)).statusCode).toBe(200);
      alerts = await pool.query(`SELECT opened_at, closed_at, closing_reason FROM alerts
        WHERE parser_default_configuration_board = 'configuration-board' ORDER BY id`);
      expect(alerts.rows).toEqual([{
        opened_at: new Date("2026-01-02T03:04:05.000Z"), closed_at: new Date("2026-01-02T03:04:10.000Z"),
        closing_reason: "configuration_applied",
      }]);
      expect((await inventory()).boards).toContainEqual(expect.objectContaining({
        name: "configuration-board", lastConfigurationState: "configured",
      }));
      await write("configuration-missed", "dfcfg", "2026-01-02T03:05:00.000Z");
      await write("configuration-missed", "cfgok", "2026-01-02T03:05:01.000Z");
      expect((await Promise.all([reconcileConfigurationAlerts(pool), reconcileConfigurationAlerts(pool)]))
        .filter(Boolean)).toHaveLength(1);
      const missed = await pool.query(`SELECT closed_at, closing_reason FROM alerts
        WHERE parser_default_configuration_board = 'configuration-missed'`);
      expect(missed.rows).toEqual([{ closed_at: new Date("2026-01-02T03:05:01.000Z"), closing_reason: "configuration_applied" }]);
      await write("configuration-missed", "dfcfg", "2026-01-02T03:06:00.000Z");
      const failures: unknown[] = [];
      monitor = new ConfigurationAlertMonitor(pool, app.topicHub, (error) => failures.push(error));
      monitor.start();
      await vi.waitFor(async () => expect((await pool.query(`SELECT count(*)::int AS count FROM alerts
        WHERE parser_default_configuration_board = 'configuration-missed' AND closed_at IS NULL`)).rows[0].count).toBe(1));
      expect(failures).toEqual([]);
    }
    finally { await monitor?.close(); await app.close(); }
  }, 30000);

  it("reconciles only current disconnections and closes alerts when serial connections return", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret);
    const failures: unknown[] = [];
    let monitor: ConnectionAlertMonitor | null = null;
    const board = (device: string, status: ParserSnapshot["boards"][number]["status"], maintenanceDisabled = false) =>
      ({ device, status, maintenanceDisabled, path: "test", wasConnected: true, readings: [], errors: [] });
    const snapshot: ParserSnapshot = { controllerState: "connected", boards: [
      board("monitor-offline", "disconnected"), board("monitor-recovered", "connected"),
      board("monitor-disabled", "disconnected", true), board("monitor-unknown", "disconnected"),
      board("monitor-db-disabled", "disconnected"),
    ] };
    const parser = createHttpServer((request, response) => {
      if(request.headers["x-ezgreen-parser-api-secret"] !== parserSecret) { response.writeHead(401).end(); return; }
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(snapshot));
    });
    try
    {
      const registered = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        SELECT name, 'plant', name || '-port', 1000000 FROM unnest($1::text[]) name RETURNING id, name`,
      [["monitor-offline", "monitor-recovered", "monitor-disabled", "monitor-unknown", "monitor-db-disabled"]]);
      for(const item of snapshot.boards)
        item.boardId = registered.rows.find((row) => row.name === item.device).id;
      await pool.query("UPDATE boards SET created_at = '2025-01-01T00:00:00Z' WHERE id = ANY($1::bigint[])",
        [registered.rows.map((row) => row.id)]);
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE name = 'monitor-db-disabled'");
      await pool.query(`INSERT INTO connection_events (device, path, event, at) VALUES
        ('monitor-offline', 'port', 'disconnected', '2026-01-01T01:00:00Z'),
        ('monitor-recovered', 'port', 'disconnected', '2026-01-01T01:00:00Z'),
        ('monitor-recovered', 'port', 'connected', '2026-01-01T02:00:00Z'),
        ('monitor-disabled', 'port', 'disconnected', '2026-01-01T01:00:00Z'),
        ('monitor-db-disabled', 'port', 'disconnected', '2026-01-01T01:00:00Z'),
        ('monitor-unknown', 'port', 'connected', '2026-01-01T01:00:00Z')`);
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('connection-monitor-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      await new Promise<void>((resolve) => parser.listen(0, "127.0.0.1", resolve));
      const port = parser.address();
      if(!port || typeof port === "string") throw new Error("Missing parser test port");
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert"] }));
      await subscribed;
      const refresh = once(socket, "message");
      monitor = new ConnectionAlertMonitor(pool, app.topicHub,
        { url: new URL(`http://127.0.0.1:${port.port}`), secret: parserSecret }, (error) => failures.push(error));
      monitor.start();
      expect(JSON.parse((await refresh)[0].toString())).toEqual({ type: "refresh", topic: "alert" });
      await monitor.close();
      const open = await pool.query(`SELECT parser_disconnection_board, category, closed_at FROM alerts
        WHERE parser_disconnection_board LIKE 'monitor-%'`);
      expect(open.rows).toEqual([{ parser_disconnection_board: "monitor-offline", category: "reading_errors", closed_at: null }]);
      expect(await reconcileConnectionAlerts(pool, snapshot)).toBe(false);
      const offlineId = snapshot.boards[0].boardId;
      snapshot.boards[0].boardId = snapshot.boards[1].boardId;
      snapshot.boards[0].status = "connected";
      expect(await reconcileConnectionAlerts(pool, snapshot)).toBe(false);
      expect((await pool.query(`SELECT closed_at FROM alerts WHERE parser_disconnection_board = 'monitor-offline'`))
        .rows[0].closed_at).toBeNull();
      snapshot.boards[0].boardId = offlineId;
      snapshot.boards[0].status = "error";
      expect(await reconcileConnectionAlerts(pool, snapshot)).toBe(false);
      snapshot.boards[0].status = "connected";
      const closedRefresh = once(socket, "message");
      monitor = new ConnectionAlertMonitor(pool, app.topicHub,
        { url: new URL(`http://127.0.0.1:${port.port}`), secret: parserSecret }, (error) => failures.push(error));
      monitor.start();
      expect(JSON.parse((await closedRefresh)[0].toString())).toEqual({ type: "refresh", topic: "alert" });
      await monitor.close();
      expect((await pool.query(`SELECT closed_at, closing_reason FROM alerts
        WHERE parser_disconnection_board = 'monitor-offline'`)).rows[0]).toEqual({
        closed_at: expect.any(Date), closing_reason: "board_reconnected",
      });
      const raceId = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('monitor-race', 'plant', 'monitor-race-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO connection_events (device, path, event)
        VALUES ('monitor-race', 'port', 'disconnected')`);
      const race: ParserSnapshot = { controllerState: "connected", boards: [board("monitor-race", "disconnected")] };
      expect(await reconcileConnectionAlerts(pool, race)).toBe(false);
      race.boards[0].boardId = snapshot.boards[1].boardId;
      expect(await reconcileConnectionAlerts(pool, race)).toBe(false);
      race.boards[0].boardId = raceId;
      expect((await Promise.all([reconcileConnectionAlerts(pool, race), reconcileConnectionAlerts(pool, race)]))
        .sort()).toEqual([false, true]);
      expect((await pool.query(`SELECT count(*)::integer AS count FROM alerts
        WHERE parser_disconnection_board = 'monitor-race' AND closed_at IS NULL`)).rows[0].count).toBe(1);
      const reused = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('monitor-reused', 'plant', 'monitor-reused-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO connection_events (device, path, event, at)
        VALUES ('monitor-reused', 'old-port', 'disconnected', '2020-01-01T00:00:00Z')`);
      expect(await reconcileConnectionAlerts(pool, {
        controllerState: "connected", boards: [{ ...board("monitor-reused", "disconnected"), boardId: reused }],
      })).toBe(false);
      expect(failures).toEqual([]);
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      monitor = new ConnectionAlertMonitor(pool, app.topicHub,
        { url: new URL(`http://127.0.0.1:${port.port}`), secret: parserSecret }, (error) => failures.push(error));
      monitor.start();
      await vi.waitFor(() => expect(failures).toHaveLength(1));
      await monitor.close();
    }
    finally
    {
      if(monitor) await monitor.close();
      await app.close();
      if(parser.listening) await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
    }
  }, 30000);

  it("reconciles post-baseline board errors without losing delayed commits or starving on invalid rows", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    const delayed = await pool.connect();
    let delayedOpen = false;
    let monitor: BoardErrorMonitor | null = null;
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('reconciliation-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      await pool.query(`INSERT INTO device_errors (device, scope, code, description)
        VALUES ('recon-old', 'plant', 'P007', 'old report')`);
      await pool.query(`UPDATE parser_error_reconciliation_state SET baseline_id =
        (SELECT COALESCE(max(id), 0) FROM device_errors) WHERE singleton`);

      await delayed.query("BEGIN");
      delayedOpen = true;
      const late = (await delayed.query(`INSERT INTO device_errors (device, scope, code, description)
        VALUES ('recon-late', 'plant', 'P007', 'late commit') RETURNING id`)).rows[0].id;
      const inserted = await pool.query(`INSERT INTO device_errors
        (device, scope, code, description, cleared_at)
        VALUES ('recon-new', 'plant', 'P007', 'new report', NULL),
          ('recon-invalid', 'plant', 'BAD', 'invalid report', NULL),
          ('recon-cleared', 'plant', 'P007', 'cleared report', now())
        RETURNING id, device`);
      const id = (device: string): string => inserted.rows.find((row) => row.device === device).id;
      const source = { board: "recon-precision", scope: "plant", code: "P007",
        plant: null, sensorId: null, pump: null, target: null, targetId: null };
      await pool.query(`INSERT INTO alerts (kind, message, opened_at, closed_at, parser_error_source)
        VALUES ('board', 'earlier error', '2026-01-01T00:00:00Z', '2026-01-02T00:00:00.123400Z', $1::jsonb)`,
      [JSON.stringify(source)]);
      await pool.query(`INSERT INTO device_errors (device, scope, code, description, received_at)
        VALUES ('recon-precision', 'plant', 'P007', 'newer error', '2026-01-02T00:00:00.123456Z')`);
      const at = "2026-01-02T03:04:05.000Z";
      await pool.query(`INSERT INTO device_errors (device, scope, code, description, received_at)
        VALUES ('recon-notified', 'plant', 'P007', 'already notified', $1)`, [at]);
      const payload = {
        eventId: randomUUID(), type: "alert", source: "board", board: "recon-notified",
        kind: "error", key: "error:P007", message: "already notified", at,
        detail: { kind: "error", scope: "plant", code: "P007", description: "already notified",
          plant: null, sensorId: null, pump: null, target: null, targetId: null, detail: null },
      };
      expect((await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload })).statusCode).toBe(200);

      await pool.query(`ALTER TABLE parser_error_reconciliation_receipts
        ADD CONSTRAINT test_reconciliation_failure CHECK (failure IS NULL)`);
      await expect(reconcileBoardErrors(pool)).rejects.toThrow();
      expect((await pool.query(`SELECT count(*)::integer AS count FROM alerts
        WHERE parser_error_source->>'board' = 'recon-new'`)).rows[0].count).toBe(0);
      expect((await pool.query("SELECT count(*)::integer AS count FROM parser_error_reconciliation_receipts")).rows[0].count).toBe(0);
      await pool.query("ALTER TABLE parser_error_reconciliation_receipts DROP CONSTRAINT test_reconciliation_failure");

      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const socket = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert", "plant", "dashboard"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const failures: unknown[] = [];
      monitor = new BoardErrorMonitor(pool, app.topicHub, (error) => failures.push(error));
      monitor.start();
      await vi.waitFor(() => expect(messages).toHaveLength(3));
      await monitor.close();
      expect(messages).toEqual(expect.arrayContaining([
        { type: "refresh", topic: "alert" }, { type: "refresh", topic: "plant" },
        { type: "refresh", topic: "dashboard" },
      ]));
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(InvalidBoardErrorReport);
      expect((failures[0] as InvalidBoardErrorReport).errorId).toBe(id("recon-invalid"));
      const diagnostic = await app.inject({
        method: "GET", url: "/internal/admin/diagnostics/errors?board=recon-invalid", headers,
      });
      expect(diagnostic.json().items[0].reconciliationFailure).toBe("Invalid board error report");
      const rows = await pool.query(`SELECT parser_error_source->>'board' AS board FROM alerts
        WHERE parser_error_source->>'board' LIKE 'recon-%' AND closed_at IS NULL ORDER BY board`);
      expect(rows.rows).toEqual([{ board: "recon-new" }, { board: "recon-notified" }, { board: "recon-precision" }]);
      expect((await pool.query(`SELECT error_id, failure FROM parser_error_reconciliation_receipts
        WHERE error_id = ANY($1::bigint[]) ORDER BY error_id`,
      [[id("recon-new"), id("recon-invalid"), id("recon-cleared")]])).rows).toEqual([
        { error_id: id("recon-new"), failure: null },
        { error_id: id("recon-invalid"), failure: "Invalid board error report" },
        { error_id: id("recon-cleared"), failure: null },
      ]);

      await delayed.query("COMMIT");
      delayedOpen = false;
      await pool.query(`INSERT INTO device_errors (device, scope, code, description)
        VALUES ('recon-duplicate', 'plant', 'P007', 'repeat'), ('recon-duplicate', 'plant', 'P007', 'repeat')`);
      const results = await Promise.all([reconcileBoardErrors(pool), reconcileBoardErrors(pool)]);
      expect(results.flatMap((result) => result.failures)).toEqual([]);
      expect(results.flatMap((result) => result.topics)).toContain("alert");
      expect((await pool.query("SELECT error_id FROM parser_error_reconciliation_receipts WHERE error_id = $1", [late])).rowCount).toBe(1);
      expect((await pool.query(`SELECT count(*)::integer AS count FROM alerts
        WHERE parser_error_source->>'board' = 'recon-duplicate' AND closed_at IS NULL`)).rows[0].count).toBe(1);
      expect(await reconcileBoardErrors(pool)).toEqual({ topics: [], failures: [] });
    }
    finally
    {
      if(delayedOpen) await delayed.query("ROLLBACK");
      delayed.release();
      if(monitor) await monitor.close();
      await app.close();
    }
  }, 30000);

  it("signals plant refresh only for validated, committed moisture readings", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('moisture-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const plants = await pool.query(`INSERT INTO plants (name, device, plant)
        VALUES ('moisture-first', 'moisture-board', 3), ('moisture-second', 'moisture-board', 4) RETURNING id, name`);
      const plantId: string = plants.rows.find((row) => row.name === "moisture-first").id;
      const otherPlantId: string = plants.rows.find((row) => row.name === "moisture-second").id;
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["plant", `plant/${plantId}`, `plant/${otherPlantId}`, "environment"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const at = "2026-01-02T03:04:05.000Z";
      const sensorId = 3;
      const payload = {
        eventId: randomUUID(), type: "change", board: "moisture-board", kind: "plantMoisture",
        key: `plantMoisture:${sensorId}`, at,
        item: { kind: "plantMoisture", plant: sensorId, value: 42.37, wateringAttempt: 1, timestamp: 123 },
      };
      const send = (body: object) => app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: body });
      expect((await send(payload)).statusCode).toBe(409);
      expect((await send({ ...payload, key: "plantMoisture:4" })).statusCode).toBe(400);
      expect((await send({ ...payload, item: { ...payload.item, plant: 2147483648 } })).statusCode).toBe(400);
      expect(messages).toEqual([]);
      await pool.query(`INSERT INTO plant_moisture (device, plant, sensor_id, value, watering_attempt, device_time, received_at)
        VALUES ('moisture-board', 3, $1, 42.37, 1, 123, $2)`, [sensorId, at]);
      expect((await send({ ...payload, item: { ...payload.item, value: 42.38 } })).statusCode).toBe(409);
      expect((await send(payload)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toEqual([{ type: "refresh", topic: "plant" }]));
      await pool.query(`UPDATE plant_moisture SET plant_id = $1 WHERE device = 'moisture-board' AND sensor_id = $2
        AND value = 42.37 AND device_time = 123 AND received_at = $3`, [plantId, sensorId, at]);
      expect((await send(payload)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages[1]).toEqual({ type: "refresh", topic: "plant" });
      const parserEvents: ParserNotification[] = [];
      const processor = new EventProcessor(new ParserEventStore(pool), { send: (event) => parserEvents.push(event) });
      const line = "pm;3;4381;2;124";
      const parsed = parseMessage(line);
      expect(await processor.reading({
        device: "moisture-board", kind: parsed.kind, key: messageKey(parsed), line,
        message: parsed, receivedAt: new Date("2026-01-02T03:04:06.000Z"), plantId,
      }, randomUUID())).toBe(true);
      const notification = parserEvents.find((event) => event.type === "change");
      if(!notification) throw new Error("Parser did not emit a change notification");
      expect((await send(notification)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toEqual([
        { type: "refresh", topic: "plant" }, { type: "refresh", topic: "plant" },
        { type: "refresh", topic: "plant", resourceId: plantId },
        { type: "refresh", topic: `plant/${plantId}`, resourceId: plantId },
      ]));
      await pool.query(`INSERT INTO plant_moisture (device, plant, sensor_id, value, watering_attempt, device_time, received_at, plant_id)
        VALUES ('moisture-board', 3, $1, 43.81, 2, 124, '2026-01-02T03:04:06.000Z', $2)`, [sensorId, otherPlantId]);
      expect((await send(notification)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(5));
      expect(messages[4]).toEqual({ type: "refresh", topic: "plant" });
      const sent: ParserNotification[] = [];
      const controller = new ParserControllerClient(address.replace("ws:", "http:"), parserSecret);
      const controllerProcessor = new EventProcessor(new ControllerEventSink(controller), { send: (event) => sent.push(event) });
      const currentLine = "pm;3;4635;2;125";
      const current = parseMessage(currentLine);
      expect(await controllerProcessor.reading({
        device: "moisture-board", kind: current.kind, key: messageKey(current), line: currentLine,
        message: current, receivedAt: new Date("2026-01-02T03:04:07.000Z"), plantId,
      }, randomUUID())).toBe(true);
      await vi.waitFor(() => expect(messages).toHaveLength(7));
      expect(messages.slice(5)).toEqual([
        { type: "refresh", topic: "plant", resourceId: plantId },
        { type: "refresh", topic: `plant/${plantId}`, resourceId: plantId },
      ]);
      expect(sent.filter((event) => event.type === "change" || event.type === "alert")).toEqual([]);
      const unchanged = parseMessage("pm;3;4635;2;126");
      expect(await controllerProcessor.reading({
        device: "moisture-board", kind: unchanged.kind, key: messageKey(unchanged),
        line: "pm;3;4635;2;126", message: unchanged, receivedAt: new Date("2026-01-02T03:04:08.000Z"), plantId,
      }, randomUUID())).toBe(true);
      expect(messages).toHaveLength(7);
      await pool.query(`ALTER TABLE plant_moisture ADD CONSTRAINT test_reject_moisture
        CHECK (device <> 'moisture-board') NOT VALID`);
      try
      {
        const failed = parseMessage("pm;3;4700;2;127");
        expect(await controllerProcessor.reading({
          device: "moisture-board", kind: failed.kind, key: messageKey(failed),
          line: "pm;3;4700;2;127", message: failed, receivedAt: new Date("2026-01-02T03:04:09.000Z"), plantId,
        }, randomUUID())).toBe(false);
        expect(messages).toHaveLength(7);
        expect(sent).toContainEqual(expect.objectContaining({ type: "alert", source: "database" }));
      }
      finally { await pool.query("ALTER TABLE plant_moisture DROP CONSTRAINT test_reject_moisture"); }
    }
    finally { await app.close(); }
  }, 30000);

  it("verifies environmental sensor and zone readings before signaling their page topics", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('reading-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["environment", "dashboard", "plant"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const parserEvents: ParserNotification[] = [];
      const processor = new EventProcessor(new ParserEventStore(pool), { send: (event) => parserEvents.push(event) });
      const cases = [
        { line: "gt;2;7137;101", topics: ["environment"] },
        { line: "gh;2;4243;102", topics: ["environment"] },
        { line: "gl;2;10000;103", topics: ["environment"] },
        { line: "gZ;2;7141;104", topics: ["environment", "dashboard"] },
        { line: "gH;2;4251;105", topics: ["environment", "dashboard"] },
        { line: "gL;2;10100;106", topics: ["environment"] },
      ];
      for(const [index, entry] of cases.entries())
      {
        const parsed = parseMessage(entry.line);
        parserEvents.length = 0;
        expect(await processor.reading({ device: "reading-board", kind: parsed.kind, key: messageKey(parsed),
          line: entry.line, message: parsed, receivedAt: new Date(`2026-01-02T03:04:0${index}.000Z`),
        }, randomUUID())).toBe(true);
        const event = parserEvents.find((item) => item.type === "change");
        if(!event) throw new Error("Parser did not emit a reading notification");
        const send = (payload: object) => app.inject({ method: "POST", url: "/internal/parser/events",
          headers: { "x-ezgreen-parser-secret": parserSecret }, payload });
        expect((await send({ ...event, key: "wrong" })).statusCode).toBe(400);
        expect((await send({ ...event, board: "not-stored" })).statusCode).toBe(409);
        if(index === 0)
        {
          expect((await send({ ...event, kind: "zoneTemperature", key: "zoneTemperature:2",
            item: { kind: "zoneTemperature", zone: 2, value: 71.37, timestamp: 101 } })).statusCode).toBe(409);
        }
        const before = messages.length;
        expect((await send(event)).statusCode).toBe(200);
        await vi.waitFor(() => expect(messages).toHaveLength(before + entry.topics.length));
        expect(messages.slice(before)).toEqual(entry.topics.map((topic) => ({ type: "refresh", topic })));
      }
    }
    finally { await app.close(); }
  }, 30000);

  it("verifies saved equipment and window states before signaling environment refreshes", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('state-env', 'environment', 'state-env-port', 1000000),
          ('state-window', 'window', 'state-window-port', 1000000)`);
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('state-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["environment", "dashboard", "plant"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const parserEvents: ParserNotification[] = [];
      const processor = new EventProcessor(new ParserEventStore(pool), { send: (event) => parserEvents.push(event) });
      const cases = [
        { board: "state-env", line: "zF;3;on;10" },
        { board: "state-env", line: "zH;3;off;11" },
        { board: "state-env", line: "zT;3;2;12" },
        { board: "state-env", line: "zT;3;0;13" },
        { board: "state-window", line: "wc;f;o;14" },
        { board: "state-window", line: "wc;1;0;1;0;1;0" },
      ];
      for(const [index, entry] of cases.entries())
      {
        const parsed = parseMessage(entry.line);
        parserEvents.length = 0;
        expect(await processor.reading({ device: entry.board, kind: parsed.kind, key: messageKey(parsed),
          line: entry.line, message: parsed, receivedAt: new Date(`2026-01-03T03:04:0${index}.000Z`),
        }, randomUUID())).toBe(true);
        const event = parserEvents.find((item) => item.type === "change");
        if(!event) throw new Error("Parser did not emit a state notification");
        const send = (payload: object) => app.inject({ method: "POST", url: "/internal/parser/events",
          headers: { "x-ezgreen-parser-secret": parserSecret }, payload });
        expect((await send({ ...event, key: "wrong" })).statusCode).toBe(400);
        expect((await send({ ...event, board: "not-stored" })).statusCode).toBe(409);
        if(event.kind === "zoneHeat")
          expect((await send({ ...event, item: { ...event.item, stage: 9 } })).statusCode).toBe(400);
        const before = messages.length;
        expect((await send(event)).statusCode).toBe(200);
        await vi.waitFor(() => expect(messages).toHaveLength(before + 1));
        expect(messages[before]).toEqual({ type: "refresh", topic: "environment" });
      }
    }
    finally { await app.close(); }
  }, 30000);

  it("accepts a real parser notification after its board error is committed", async () =>
  {
    const pool = createPool({ ...settings, database });
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, "x".repeat(32), pool, null, parserSecret);
    const sink = new ParserEventStore(pool);
    try
    {
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('parser-alert-board', 'plant', 'parser-alert-port', 1000000)`);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const processor = new EventProcessor(sink, new NotificationClient(`${address}/internal/parser/events`, parserSecret, 2000));
      const line = "P007;1";
      const message = parseMessage(line, "plant");
      expect(message.kind).toBe("error");
      const eventId = randomUUID();
      expect(await processor.reading({ device: "parser-alert-board", key: messageKey(message),
        kind: message.kind, line, message, receivedAt: new Date() }, eventId)).toBe(true);
      await vi.waitFor(async () => {
        const alerts = await pool.query("SELECT message, category, parser_error_source FROM alerts WHERE parser_error_source->>'board' = 'parser-alert-board'");
        expect(alerts.rows).toEqual([{ message: "parser-alert-board: Plant moisture sensor is disconnected or open",
          category: "reading_errors", parser_error_source: expect.objectContaining({
            code: "P007", plant: null, sensorId: 1,
          }) }]);
      });
      expect((await pool.query("SELECT count(*)::integer AS count FROM device_errors WHERE device = 'parser-alert-board'")).rows[0].count).toBe(1);
      expect((await pool.query("SELECT count(*)::integer AS count FROM parser_notification_receipts WHERE event_id = $1", [eventId])).rows[0].count).toBe(1);
      const unrelatedLine = "P001;2";
      const unrelated = parseMessage(unrelatedLine, "plant");
      expect(await processor.reading({ device: "parser-alert-board", key: messageKey(unrelated),
        kind: unrelated.kind, line: unrelatedLine, message: unrelated, receivedAt: new Date() }, randomUUID())).toBe(true);
      await vi.waitFor(async () => expect((await pool.query(`SELECT category FROM alerts
        WHERE parser_error_source->>'board' = 'parser-alert-board' AND parser_error_source->>'code' = 'P001'`)).rows)
        .toEqual([{ category: "reading_errors" }]));
      const wateringLine = "P010;1";
      const watering = parseMessage(wateringLine, "plant");
      expect(await processor.reading({ device: "parser-alert-board", key: messageKey(watering),
        kind: watering.kind, line: wateringLine, message: watering, receivedAt: new Date() }, randomUUID())).toBe(true);
      await vi.waitFor(async () => expect((await pool.query(`SELECT category FROM alerts
        WHERE parser_error_source->>'board' = 'parser-alert-board' AND parser_error_source->>'code' = 'P010'`)).rows)
        .toEqual([{ category: "plants" }]));
      for(const line of ["P003;2147483648", "P004;1;9007199254740991"])
      {
        const error = parseMessage(line, "plant");
        expect(await processor.reading({ device: "parser-alert-board", key: messageKey(error),
          kind: error.kind, line, message: error, receivedAt: new Date() }, randomUUID())).toBe(true);
        const fields = line.split(";");
        const code = fields[0];
        const expectedPump = Number(fields.at(-1));
        await vi.waitFor(async () => expect((await pool.query(`SELECT parser_error_source FROM alerts
          WHERE parser_error_source->>'board' = 'parser-alert-board' AND parser_error_source->>'code' = $1`, [code])).rows)
          .toEqual([{ parser_error_source: expect.objectContaining({ pump: expectedPump }) }]));
      }
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('parser-alert-environment', 'environment', 'parser-alert-env-port', 1000000)`);
      const zoneLine = "E026;1";
      const zoneError = parseMessage(zoneLine, "environment");
      expect(await processor.reading({ device: "parser-alert-environment", key: messageKey(zoneError),
        kind: zoneError.kind, line: zoneLine, message: zoneError, receivedAt: new Date() }, randomUUID())).toBe(true);
      await vi.waitFor(async () => expect((await pool.query(`SELECT category FROM alerts
        WHERE parser_error_source->>'board' = 'parser-alert-environment' AND parser_error_source->>'code' = 'E026'`)).rows)
        .toEqual([{ category: "reading_errors" }]));
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('parser-alert-window', 'window', 'parser-alert-window-port', 1000000)`);
      for(const [board, line, type, category] of [
        ["parser-alert-environment", "E022;1", "environment", "temperature"],
        ["parser-alert-environment", "E023;1", "environment", "temperature"],
        ["parser-alert-window", "W001", "window", "windows"],
      ] as const)
      {
        const error = parseMessage(line, type);
        expect(await processor.reading({ device: board, key: messageKey(error),
          kind: error.kind, line, message: error, receivedAt: new Date() }, randomUUID())).toBe(true);
        await vi.waitFor(async () => expect((await pool.query(`SELECT category FROM alerts
          WHERE parser_error_source->>'board' = $1 AND parser_error_source->>'code' = $2`, [board, line.split(";")[0]])).rows)
          .toEqual([{ category }]));
        if(type === "environment")
          expect((await pool.query(`SELECT parser_error_source FROM alerts
            WHERE parser_error_source->>'board' = $1 AND parser_error_source->>'code' = $2`,
          [board, line.split(";")[0]])).rows[0].parser_error_source).toMatchObject({
            target: "zone", targetId: 1, targetIdIsDatabaseId: true,
          });
      }
    }
    finally { await app.close(); }
  }, 30000);

  it("persists serial and database parser alerts with idempotent notification receipts", async () =>
  {
    const pool = createPool({ ...settings, database });
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, "x".repeat(32), pool, null, parserSecret);
    try
    {
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('parser-operational-alert-board', 'plant', 'parser-operational-alert-port', 1000000)`);
      const headers = { "x-ezgreen-parser-secret": parserSecret };
      for(const source of ["serial", "database"] as const)
      {
        const event = { eventId: randomUUID(), type: "alert", source, board: "parser-operational-alert-board",
          kind: source === "serial" ? "serial" : "reading", key: source === "serial" ? "/dev/ttyP1" : "plantMoisture:1",
          message: source === "serial" ? "Serial connection error" : "Controller could not accept the event",
          at: new Date().toISOString() };
        const response = await app.inject({ method: "POST", url: "/internal/parser/events", headers, payload: event });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ accepted: true });

        const stored = await pool.query(`SELECT kind, category, message FROM alerts WHERE message = $1`,
          [`${event.board}: ${event.message}`]);
        expect(stored.rows).toEqual([{
          kind: source, category: source === "serial" ? "reading_errors" : null,
          message: `${event.board}: ${event.message}`,
        }]);

        const retry = await app.inject({ method: "POST", url: "/internal/parser/events", headers, payload: event });
        expect(retry.statusCode).toBe(200);
        expect((await pool.query("SELECT count(*)::integer AS count FROM alerts WHERE message = $1",
          [`${event.board}: ${event.message}`])).rows[0].count).toBe(1);
      }
    }
    finally { await app.close(); }
  }, 30000);

  it("alerts on unclassified persistence failures but not rejected event identities or missing boards", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('unconfirmed-event-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('unconfirmed-event-board', 'plant', 'unconfirmed-event-port', 1000000)`);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert", "diagnostics"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const event = { eventId: randomUUID(), type: "connection", record: {
        device: "unconfirmed-event-board", path: "port", event: "connected", at: "2026-01-02T03:04:05.000Z",
      } };
      const send = (payload: object) => app.inject({
        method: "POST", url: "/internal/parser/events", headers: { "x-ezgreen-parser-secret": parserSecret }, payload,
      });
      const connect = vi.spyOn(pool, "connect").mockRejectedValueOnce(new Error("pool acquisition failed"));
      expect((await send(event)).statusCode).toBe(503);
      connect.mockRestore();
      const alerts = await pool.query(`SELECT id, closed_at FROM alerts WHERE parser_persistence_event_id = $1`, [event.eventId]);
      expect(alerts.rows).toHaveLength(1);
      const alertId = alerts.rows[0].id;
      expect(alerts.rows[0].closed_at).toBeNull();
      await vi.waitFor(() => expect(messages).toEqual([{ type: "refresh", topic: "alert", resourceId: alertId }]));
      expect((await pool.query("SELECT count(*)::int AS count FROM connection_events WHERE device = $1", [event.record.device]))
        .rows[0].count).toBe(0);

      expect((await send(event)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages.slice(1)).toEqual([
        { type: "refresh", topic: "alert", resourceId: alertId }, { type: "refresh", topic: "diagnostics" },
      ]));
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE id = $1", [alertId])).rows[0].closing_reason)
        .toBe("parser_event_committed");

      const conflict = { ...event, record: { ...event.record, event: "disconnected" } };
      expect((await send(conflict)).statusCode).toBe(503);
      const missingBoard = { eventId: randomUUID(), type: "status",
        board: "unconfirmed-missing-board", component: "initialization", state: "failed",
        message: "Failed", notices: [], at: "2026-01-02T03:04:05.000Z",
      };
      expect((await send(missingBoard)).statusCode).toBe(409);
      const missingScheduleBoard = { ...missingBoard, eventId: randomUUID(), component: "dailySchedule" };
      expect((await send(missingScheduleBoard)).statusCode).toBe(409);
      const status = { ...missingBoard, eventId: randomUUID(), board: event.record.device, state: "initialized", message: null };
      expect((await send(status)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(4));
      expect(messages[3]).toEqual({ type: "refresh", topic: "diagnostics" });
      expect((await send({ ...status, state: "failed", message: "Different status" })).statusCode).toBe(409);
      expect((await send({ ...event, eventId: "invalid" })).statusCode).toBe(400);
      expect((await pool.query(`SELECT count(*)::int AS count FROM alerts WHERE kind = 'parser_persistence'
        AND parser_persistence_event_id = ANY($1::uuid[])`,
      [[event.eventId, missingBoard.eventId, missingScheduleBoard.eventId, status.eventId]])).rows[0].count).toBe(1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(messages).toHaveLength(4);
      socket.terminate();
    }
    finally
    {
      vi.restoreAllMocks();
      await app.close();
    }
  }, 30000);

  it("reports parser write errors and closes only the matching committed event's alert", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    let constraint = false;
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('persistence-alert-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('persistence-alert-board', 'plant', 'persistence-alert-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query(`ALTER TABLE plant_moisture ADD CONSTRAINT persistence_alert_test_check
        CHECK (device <> 'persistence-alert-board')`);
      constraint = true;
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert", "plant"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const id = randomUUID();
      const makeEvent = (line: string) => {
        const message = parseMessage(line);
        return { eventId: id, type: "reading", record: {
          device: "persistence-alert-board", key: messageKey(message), kind: message.kind,
          line, message, receivedAt: "2026-01-02T03:04:05.000Z",
        } };
      };
      const first = makeEvent("pm;1;4200;0;123");
      const second = makeEvent("pm;1;4300;0;123");
      const send = (payload: object) => app.inject({
        method: "POST", url: "/internal/parser/events", headers: { "x-ezgreen-parser-secret": parserSecret }, payload,
      });
      const failed = await send(first);
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error.code).toBe("event_processing_failed");
      expect((await send(first)).statusCode).toBe(503);
      let alerts = await pool.query(`SELECT id, closed_at FROM alerts
        WHERE kind = 'parser_persistence' AND board_id = $1 ORDER BY id`, [board]);
      expect(alerts.rows).toHaveLength(1);
      const firstAlert = alerts.rows[0].id;
      await vi.waitFor(() => expect(messages).toEqual([{ type: "refresh", topic: "alert", resourceId: firstAlert }]));
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [first.record.device]))
        .rows[0].count).toBe(0);

      expect((await send(second)).statusCode).toBe(503);
      alerts = await pool.query(`SELECT id, closed_at FROM alerts
        WHERE kind = 'parser_persistence' AND board_id = $1 ORDER BY id`, [board]);
      expect(alerts.rows).toHaveLength(2);
      const secondAlert = alerts.rows[1].id;
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages[1]).toEqual({ type: "refresh", topic: "alert", resourceId: secondAlert });

      const originalQuery = pool.query.bind(pool);
      const query = vi.spyOn(pool, "query").mockImplementation((...args) => {
        if(typeof args[0] === "string" && args[0].includes("INSERT INTO alerts"))
          return Promise.reject(new Error("alert storage failed"));
        return originalQuery(...args);
      });
      const third = { ...first, eventId: randomUUID() };
      expect((await send(third)).statusCode).toBe(503);
      await vi.waitFor(() => expect(messages).toHaveLength(3));
      expect(messages[2]).toEqual({ type: "parser_persistence_failed", board: first.record.device, eventId: third.eventId });
      query.mockRestore();

      await pool.query("ALTER TABLE plant_moisture DROP CONSTRAINT persistence_alert_test_check");
      constraint = false;
      expect((await send(first)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(5));
      expect(messages.slice(3)).toEqual([
        { type: "refresh", topic: "alert", resourceId: firstAlert }, { type: "refresh", topic: "plant" },
      ]);
      alerts = await pool.query(`SELECT id, closed_at, closing_reason FROM alerts
        WHERE kind = 'parser_persistence' AND board_id = $1 ORDER BY id`, [board]);
      expect(alerts.rows[0]).toEqual({ id: firstAlert, closed_at: expect.any(Date), closing_reason: "parser_event_committed" });
      expect(alerts.rows[1]).toEqual({ id: secondAlert, closed_at: null, closing_reason: null });
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [first.record.device]))
        .rows[0].count).toBe(1);
    }
    finally
    {
      vi.restoreAllMocks();
      if(constraint) await pool.query("ALTER TABLE plant_moisture DROP CONSTRAINT persistence_alert_test_check");
      await app.close();
    }
  }, 30000);

  it("retains a staged event through a replay write error and resolves its alert after commit", async () =>
  {
    const directory = await mkdtemp(join(tmpdir(), "ezgreen-persistence-replay-test-"));
    const pool = createPool({ ...settings, database });
    const app = await createServer(pool, "x".repeat(32));
    const journal = await RecoveryJournal.open(directory, async () => {});
    const sink = new ParserEventStore(pool);
    const offline = Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
    let online = false;
    let constraint = false;
    const store = {
      reading: async (...args: Parameters<typeof sink.reading>) => {
        if(!online) throw offline;
        return sink.reading(...args);
      },
      unparsed: sink.unparsed.bind(sink), connection: sink.connection.bind(sink), status: sink.status.bind(sink),
    };
    const alerts = new ParserPersistenceAlerts(pool, app.topicHub, vi.fn());
    const processor = new ParserEventProcessor(store, (event, changed) => publishParserEvent(pool, app.topicHub, event, changed), alerts);
    const report = vi.fn();
    const recovery = new ParserEventRecovery(processor, journal, (error) => error === offline, report, 60000);
    try
    {
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('persistence-replay-board', 'plant', 'persistence-replay-port', 1000000)`);
      await pool.query(`ALTER TABLE plant_moisture ADD CONSTRAINT persistence_replay_test_check
        CHECK (device <> 'persistence-replay-board')`);
      constraint = true;
      const line = "pm;1;4200;0;123";
      const message = parseMessage(line);
      const event = { id: randomUUID(), type: "reading" as const, record: {
        device: "persistence-replay-board", key: messageKey(message), kind: message.kind,
        line, message, receivedAt: new Date("2026-01-02T03:04:05.000Z"),
      } };
      await recovery.start();
      expect(await recovery.submit(event)).toEqual({ changed: false, persistence: "staged" });
      online = true;
      recovery.retry();
      await vi.waitFor(async () => {
        const result = await pool.query(`SELECT closed_at FROM alerts WHERE parser_persistence_event_id = $1`, [event.id]);
        expect(result.rows).toEqual([{ closed_at: null }]);
      });
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(2));
      expect(await journal.entries()).toHaveLength(1);
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [event.record.device]))
        .rows[0].count).toBe(0);
      await pool.query("ALTER TABLE plant_moisture DROP CONSTRAINT persistence_replay_test_check");
      constraint = false;
      const originalQuery = pool.query.bind(pool);
      const query = vi.spyOn(pool, "query").mockImplementation((...args) => {
        if(typeof args[0] === "string" && args[0].includes("UPDATE alerts SET closed_at"))
          return Promise.reject(offline);
        return originalQuery(...args);
      });
      recovery.retry();
      await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(3));
      expect(await journal.entries()).toHaveLength(1);
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [event.record.device]))
        .rows[0].count).toBe(1);
      query.mockRestore();
      recovery.retry();
      await vi.waitFor(async () => expect(await journal.entries()).toHaveLength(0));
      const status = await pool.query(`SELECT closed_at, closing_reason FROM alerts WHERE parser_persistence_event_id = $1`, [event.id]);
      expect(status.rows).toEqual([{ closed_at: expect.any(Date), closing_reason: "parser_event_committed" }]);
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [event.record.device]))
        .rows[0].count).toBe(1);
    }
    finally
    {
      await recovery.close();
      vi.restoreAllMocks();
      if(constraint) await pool.query("ALTER TABLE plant_moisture DROP CONSTRAINT persistence_replay_test_check");
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);

  it("acknowledges staged parser events and replays them after a Controller restart", async () =>
  {
    const directory = await mkdtemp(join(tmpdir(), "ezgreen-controller-outage-test-"));
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const pool = createPool({ ...settings, database });
    const observer = createPool({ ...settings, database });
    const subscriptionPool = createPool({ ...settings, database });
    const journal = await RecoveryJournal.open(directory, async () => {});
    let app: Awaited<ReturnType<typeof createServer>> | null = null;
    try
    {
      const user = (await observer.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('recovery-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await observer.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await observer.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await observer.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board = (await observer.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('recovery-status-board', 'environment', 'recovery-status-port', 1000000) RETURNING id`)).rows[0].id;
      const zone = (await observer.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('recovery-status-zone', $1, 1) RETURNING id`, [board])).rows[0].id;
      app = await createServer(pool, secret, pool, null, parserSecret, subscriptionPool, null, journal);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const socket = new WebSocket(`${address.replace("http:", "ws:")}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      vi.spyOn(pool, "connect").mockRejectedValue(Object.assign(new Error("offline"), { code: "ECONNREFUSED" }));
      const client = new ParserControllerClient(address, parserSecret);
      const first = { id: randomUUID(), type: "connection" as const, record: {
        device: "recovery-board", path: "port", event: "connected" as const, at: new Date("2026-01-02T03:04:05.000Z"),
      } };
      const second = { id: randomUUID(), type: "connection" as const, record: {
        device: "recovery-board", path: "port", event: "disconnected" as const, at: new Date("2026-01-02T03:04:06.000Z"),
      } };
      const staged = { changed: false, notificationsHandled: true, persistence: "staged" };
      expect(await client.submitEvent(first)).toEqual(staged);
      expect(await client.submitEvent(first)).toEqual(staged);
      expect(await client.submitEvent(second)).toEqual(staged);
      const statuses = [
        { eventId: randomUUID().toUpperCase(), component: "initialization", state: "failed",
          message: "Configuration failed", at: "2026-01-02T03:04:05Z" },
        { eventId: randomUUID(), component: "dailySchedule", state: "failed",
          message: "Schedule failed", at: "2026-01-02T03:04:05.000Z" },
        { eventId: randomUUID(), component: "initialization", state: "initialized",
          message: null, at: "2026-01-02T03:04:06Z" },
        { eventId: randomUUID(), component: "dailySchedule", state: "updated",
          message: null, at: "2026-01-02T03:04:06.000Z", scheduleObservation: { boardId: board,
            temperatures: [{ zone: 1, zoneId: zone, dayStart: 360, nightStart: 1080 }] } },
      ].map((status) => ({ ...status, type: "status", board: "recovery-status-board", boardId: board, notices: [] }));
      const send = (payload: object) => app!.inject({
        method: "POST", url: "/internal/parser/events", headers: { "x-ezgreen-parser-secret": parserSecret }, payload,
      });
      for(const status of statuses)
      {
        const response = await send(status);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ accepted: true, persistence: "staged" });
      }
      expect((await send(statuses[0])).json()).toEqual({ accepted: true, persistence: "staged" });
      await vi.waitFor(() => expect(messages).toEqual([{ type: "database_unavailable" }]));
      expect((await journal.entries()).map((entry) => entry.event.id))
        .toEqual([first.id, second.id, ...statuses.map((status) => status.eventId)]);
      expect((await observer.query("SELECT count(*)::int AS count FROM connection_events WHERE device = 'recovery-board'"))
        .rows[0].count).toBe(0);
      expect((await observer.query("SELECT count(*)::int AS count FROM parser_initialization_status WHERE board_id = $1", [board]))
        .rows[0].count).toBe(0);
      expect((await observer.query("SELECT count(*)::int AS count FROM alerts WHERE board_id = $1", [board])).rows[0].count).toBe(0);
      await app.close();
      app = null;

      const reopened = await RecoveryJournal.open(directory, async () => {});
      const replacementPool = createPool({ ...settings, database });
      app = await createServer(replacementPool, secret, replacementPool, null, parserSecret, replacementPool, null, reopened);
      await vi.waitFor(async () => expect(await reopened.entries()).toHaveLength(0));
      expect((await observer.query("SELECT event FROM connection_events WHERE device = 'recovery-board' ORDER BY id"))
        .rows).toEqual([{ event: "connected" }, { event: "disconnected" }]);
      expect((await observer.query("SELECT count(*)::int AS count FROM ingestion_receipts WHERE event_id = ANY($1::uuid[])",
        [[first.id, second.id]])).rows[0].count).toBe(2);
      expect((await observer.query("SELECT state FROM parser_initialization_status WHERE board_id = $1", [board])).rows)
        .toEqual([{ state: "initialized" }]);
      expect((await observer.query("SELECT state FROM parser_daily_schedule_status WHERE board_id = $1", [board])).rows)
        .toEqual([{ state: "updated" }]);
      expect((await observer.query(`SELECT component, temperatures FROM parser_schedule_observations WHERE board_id = $1`, [board])).rows)
        .toEqual([{ component: "dailySchedule", temperatures: [{ zone: 1, zoneId: zone, dayStart: 360, nightStart: 1080 }] }]);
      expect((await observer.query(`SELECT count(*)::int AS count FROM parser_schedule_status_events WHERE board_id = $1`, [board])).rows)
        .toEqual([{ count: 4 }]);
      expect((await observer.query("SELECT kind, closing_reason FROM alerts WHERE board_id = $1 ORDER BY kind", [board])).rows)
        .toEqual([{ kind: "daily_schedule", closing_reason: "daily_schedule_updated" },
          { kind: "initialization", closing_reason: "initialized" }]);
      expect((await observer.query("SELECT count(*)::int AS count FROM parser_notification_receipts WHERE event_id = ANY($1::uuid[])",
        [statuses.map((status) => status.eventId)])).rows[0].count).toBe(4);
    }
    finally
    {
      await app?.close();
      await observer.end();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);

  it("publishes staged readings, statuses, and diagnostics only after replay commits them", async () =>
  {
    const directory = await mkdtemp(join(tmpdir(), "ezgreen-controller-refresh-test-"));
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    const files = await RecoveryJournal.open(directory, async () => {});
    let online = false;
    const offline = Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
    const sink = new ParserEventStore(pool);
    const store = {
      reading: async (record: ReadingRecord, id?: string) => {
        if(!online) throw offline;
        return sink.reading(record, id);
      },
      unparsed: async (...args: Parameters<typeof sink.unparsed>) => {
        if(!online) throw offline;
        return sink.unparsed(...args);
      },
      connection: async (...args: Parameters<typeof sink.connection>) => {
        if(!online) throw offline;
        return sink.connection(...args);
      },
      status: async (...args: Parameters<typeof sink.status>) => {
        if(!online) throw offline;
        return sink.status(...args);
      },
    };
    const processor = new ParserEventProcessor(store, (event, changed) => publishParserEvent(pool, app.topicHub, event, changed));
    const recovery = new ParserEventRecovery(processor, files, (error) => error === offline, vi.fn(), 60000);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('recovery-refresh-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('recovery-refresh-status', 'environment', 'recovery-refresh-status-port', 1000000)`);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["plant", "alert", "diagnostics"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const line = "pm;1;4200;0;123";
      const message = parseMessage(line);
      const event = { id: randomUUID(), type: "reading" as const, record: {
        device: "recovery-refresh-board", key: messageKey(message), kind: message.kind,
        line, message, receivedAt: new Date("2026-01-02T03:04:05.000Z"),
      } };
      const status = { id: randomUUID(), type: "status" as const, record: {
        device: "recovery-refresh-status", component: "dailySchedule" as const, state: "failed" as const,
        message: "Schedule failed", notices: [], at: "2026-01-02T03:04:05.000Z",
      } };
      const connection = { id: randomUUID(), type: "connection" as const, record: {
        device: "recovery-refresh-diagnostics", path: "port", event: "connected" as const,
        at: new Date("2026-01-02T03:04:05.000Z"),
      } };
      const unparsed = { id: randomUUID(), type: "unparsed" as const, record: {
        device: "recovery-refresh-diagnostics", path: "port", line: "bad", reason: "invalid",
        receivedAt: new Date("2026-01-02T03:04:06.000Z"), gapMs: 1, chunkBytes: 3,
      } };
      await recovery.start();
      expect(await recovery.submit(event)).toEqual({ changed: false, persistence: "staged" });
      expect(await recovery.submit(status)).toEqual({ changed: false, persistence: "staged" });
      expect(await recovery.submit(connection)).toEqual({ changed: false, persistence: "staged" });
      expect(await recovery.submit(unparsed)).toEqual({ changed: false, persistence: "staged" });
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [event.record.device]))
        .rows[0].count).toBe(0);
      expect(messages).toEqual([]);
      online = true;
      recovery.retry();
      await vi.waitFor(() => expect(messages).toHaveLength(6));
      expect(messages).toEqual(expect.arrayContaining([
        { type: "refresh", topic: "plant" }, { type: "refresh", topic: "alert" }, { type: "refresh", topic: "diagnostics" },
      ]));
      expect(messages.filter((item) => "topic" in item && item.topic === "diagnostics")).toHaveLength(4);
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [event.record.device]))
        .rows[0].count).toBe(1);
      await vi.waitFor(async () => expect(await files.entries()).toHaveLength(0));
      expect(await recovery.submit({ ...event, id: randomUUID() })).toEqual({ changed: false, persistence: "committed" });
      await vi.waitFor(() => expect(messages).toHaveLength(7));
      expect(messages[6]).toEqual({ type: "refresh", topic: "diagnostics" });
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE device = $1", [event.record.device]))
        .rows[0].count).toBe(1);
    }
    finally
    {
      await recovery.close();
      await app.close();
      await rm(directory, { recursive: true, force: true });
    }
  }, 30000);

  it("creates alerts and refreshes topics for committed Controller-owned board events", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('event-owner-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('event-owner-board', 'plant', 'event-owner-port', 1000000),
               ('event-owner-config', 'environment', 'event-owner-config-port', 1000000)`);
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const socket = new WebSocket(`${address.replace("http:", "ws:")}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert", "plant", "dashboard"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const notifications: ParserNotification[] = [];
      const processor = new EventProcessor(new ControllerEventSink(new ParserControllerClient(address, parserSecret)),
        { send: (event) => notifications.push(event) });
      const write = async (line: string, at: string, configuration = false) => {
        const message = parseMessage(line, configuration ? "environment" : "plant");
        return processor.reading({ device: configuration ? "event-owner-config" : "event-owner-board",
          key: messageKey(message), kind: message.kind,
          line, message, receivedAt: new Date(at) }, randomUUID());
      };
      expect(await write("P007;1", "2026-01-02T03:04:05.000Z")).toBe(true);
      await vi.waitFor(() => expect(messages).toHaveLength(3));
      expect(messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "refresh", topic: "alert" }),
        { type: "refresh", topic: "plant" }, { type: "refresh", topic: "dashboard" },
      ]));
      expect((await pool.query(`SELECT count(*)::int AS count FROM alerts
        WHERE parser_error_source->>'board' = 'event-owner-board' AND closed_at IS NULL`)).rows[0].count).toBe(1);
      expect(await write("dfcfg", "2026-01-02T03:04:06.000Z", true)).toBe(true);
      await vi.waitFor(() => expect(messages).toHaveLength(4));
      expect(await write("cfgok", "2026-01-02T03:04:07.000Z", true)).toBe(true);
      await vi.waitFor(() => expect(messages).toHaveLength(5));
      expect(messages.slice(3)).toEqual([{ type: "refresh", topic: "alert" }, { type: "refresh", topic: "alert" }]);
      expect((await pool.query(`SELECT closing_reason FROM alerts
        WHERE parser_default_configuration_board = 'event-owner-config'`)).rows).toEqual([{ closing_reason: "configuration_applied" }]);
      expect(notifications.filter((event) => event.type === "change" || event.type === "alert")).toEqual([]);
    }
    finally { await app.close(); }
  }, 30000);

  it("persists and groups committed board errors and rejects conflicting notification IDs", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('error-refresh-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('alert-board', 'plant', 'alert-board-port', 1000000) RETURNING id`)).rows[0].id;
      const at = "2026-01-03T00:00:00.000Z";
      const detail = { kind: "error", scope: "plant", code: "P007", description: "Sensor disconnected",
        plant: null, sensorId: 1, pump: null, target: null, targetId: null, detail: null };
      await pool.query(`INSERT INTO device_errors (device, scope, code, description, plant_sensor_id, received_at)
        VALUES ('alert-board', 'plant', 'P007', 'Sensor disconnected', 1, $1),
          ('alert-board', 'plant', 'P007', 'Sensor disconnected', 2, $1),
          ('alert-board', 'plant', 'P007', 'Sensor disconnected', 1, $1)`, [at]);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert", "plant", "dashboard", "environment"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const send = (payload: object) => app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload });
      const event = { eventId: randomUUID(), type: "alert", source: "board", board: "alert-board",
        kind: "error", key: "error:P007", message: detail.description, detail, at };
      expect((await send({ ...event, detail: { ...detail, target: "fan" } })).statusCode).toBe(400);
      expect((await send({ ...event, at: "2026-01-04T00:00:00.000Z" })).statusCode).toBe(409);
      expect((await pool.query("SELECT count(*)::integer AS count FROM parser_notification_receipts WHERE payload->>'board' = 'alert-board'")).rows[0].count).toBe(0);
      expect((await send(event)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(3));
      const alerts = await pool.query("SELECT id, board_id, message FROM alerts WHERE parser_error_source->>'board' = 'alert-board'");
      expect(alerts.rows).toEqual([{ id: expect.any(String), board_id: board, message: "alert-board: Sensor disconnected" }]);
      expect(messages).toEqual(expect.arrayContaining([
        { type: "refresh", topic: "alert", resourceId: alerts.rows[0].id },
        { type: "refresh", topic: "plant" },
        { type: "refresh", topic: "dashboard" },
      ]));
      const readHeaders = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const open = await app.inject({ method: "GET", url: "/internal/alerts/open", headers: readHeaders });
      expect(open.json().alerts).toContainEqual(expect.objectContaining({
        id: alerts.rows[0].id, boardError: { board: "alert-board", scope: "plant", code: "P007",
          plant: null, sensorId: 1, pump: null, target: null, targetId: null, targetIdIsDatabaseId: false },
      }));
      const history = await app.inject({ method: "GET", url: "/internal/history/full", headers: readHeaders });
      const historyRows = history.body.trim().split("\n").map((line) => JSON.parse(line));
      expect(historyRows).toContainEqual(expect.objectContaining({ type: "row", kind: "alert",
        data: expect.objectContaining({ id: alerts.rows[0].id,
          parser_error_source: expect.objectContaining({ code: "P007", plant: null, sensorId: 1,
            targetIdIsDatabaseId: false }) }),
      }));
      expect((await send(event)).statusCode).toBe(200);
      expect((await send({ ...event, detail: { ...detail, sensorId: 2 } })).statusCode).toBe(409);
      const repeat = { ...event, eventId: randomUUID() };
      const other = { ...event, eventId: randomUUID(), detail: { ...detail, sensorId: 2 } };
      const results = await Promise.all([send(repeat), send(other), send({ ...other, eventId: randomUUID() })]);
      expect(results.map((result) => result.statusCode)).toEqual([200, 200, 200]);
      await vi.waitFor(() => expect(messages).toHaveLength(6));
      expect((await pool.query("SELECT count(*)::integer AS count FROM alerts WHERE parser_error_source->>'board' = 'alert-board'")).rows[0].count).toBe(2);
      expect((await pool.query("SELECT count(*)::integer AS count FROM device_errors WHERE device = 'alert-board'")).rows[0].count).toBe(3);
      expect((await pool.query("SELECT count(*)::integer AS count FROM parser_notification_receipts WHERE payload->>'board' = 'alert-board'")).rows[0].count).toBe(4);
      await pool.query("UPDATE alerts SET closed_at = '2026-01-03T00:01:00Z' WHERE id = $1", [alerts.rows[0].id]);
      expect((await send({ ...event, eventId: randomUUID() })).statusCode).toBe(200);
      expect((await pool.query("SELECT count(*)::integer AS count FROM alerts WHERE parser_error_source->>'board' = 'alert-board' AND closed_at IS NULL")).rows[0].count).toBe(1);
      const newAt = "2026-01-03T00:02:00.000Z";
      await pool.query(`INSERT INTO device_errors (device, scope, code, description, plant_sensor_id, received_at)
        VALUES ('alert-board', 'plant', 'P007', 'Sensor disconnected', 1, $1)`, [newAt]);
      expect((await send({ ...event, eventId: randomUUID(), at: newAt })).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(9));
      expect((await pool.query("SELECT count(*)::integer AS count FROM alerts WHERE parser_error_source->>'board' = 'alert-board' AND closed_at IS NULL")).rows[0].count).toBe(2);
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('alert-environment', 'environment', 'alert-environment-port', 1000000)`);
      await pool.query(`INSERT INTO device_errors
        (device, scope, code, description, target_type, target, target_is_database_id, received_at)
        VALUES ('alert-environment', 'environment', 'E004', 'Fan not found', 'fan', 3, true, $1)`, [at]);
      const environment = { ...event, eventId: randomUUID(), board: "alert-environment", key: "error:E004",
        message: "Fan not found", detail: { ...detail, scope: "environment", code: "E004",
          description: "Fan not found", plant: null, sensorId: null, target: "fan", targetId: 3 } };
      expect((await send(environment)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(11));
      expect(messages).toContainEqual({ type: "refresh", topic: "environment" });
    }
    finally { await app.close(); }
  }, 30000);

  it("publishes refreshes only after successful plant renames and alert acknowledgements", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('refresh-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant)
        VALUES ('refresh plant', 'refresh-board', 1) RETURNING id`)).rows[0].id;
      const alert = (await pool.query("INSERT INTO alerts (kind, message) VALUES ('board', 'refresh alert') RETURNING id")).rows[0].id;
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["plant", `plant/${plant}`, "plant/9223372036854775807", "alert"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const publish = vi.spyOn(app.topicHub, "publish");
      const rename = (id: string, name: string) => app.inject({
        method: "PUT", url: `/internal/plants/${id}/name`, headers, payload: { name },
      });
      const acknowledge = (id: string) => app.inject({
        method: "POST", url: `/internal/alerts/${id}/acknowledge`, headers,
      });
      expect((await rename(plant, "")).statusCode).toBe(400);
      expect((await rename("9223372036854775807", "missing")).statusCode).toBe(404);
      expect((await acknowledge("9223372036854775807")).statusCode).toBe(404);
      expect(publish).not.toHaveBeenCalled();
      expect((await rename(plant, "renamed")).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages).toEqual([
        { type: "refresh", topic: "plant", resourceId: plant },
        { type: "refresh", topic: `plant/${plant}`, resourceId: plant },
      ]);
      expect((await pool.query("SELECT name FROM plants WHERE id = $1", [plant])).rows[0].name).toBe("renamed");
      expect((await acknowledge(alert)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(3));
      expect(messages[2]).toEqual({ type: "refresh", topic: "alert", resourceId: alert });
      expect((await pool.query("SELECT acknowledged_by FROM alerts WHERE id = $1", [alert])).rows[0].acknowledged_by).toBe(user);
    }
    finally { await app.close(); }
  }, 30000);

  it("rechecks PostgreSQL roles before sending a subscribed refresh", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('subscription-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["plant/1"] }));
      expect(JSON.parse((await subscribed)[0].toString())).toEqual({ type: "subscribed", topics: ["plant/1"] });
      await pool.query("UPDATE user_roles SET deleted_at = now() WHERE user_id = $1 AND role_id = $2", [user, role]);
      const closed = once(socket, "close");
      await app.topicHub.publish(["plant/1"], "1");
      expect((await closed)[0]).toBe(1008);
    }
    finally { await app.close(); }
  }, 30000);

  it("rechecks ADMIN access to diagnostics without revoking remaining USER subscriptions", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('diagnostics-admin', true, 'F', false), ('diagnostics-user', true, 'F', false) RETURNING id, display_name`);
      const admin = users.rows.find((row) => row.display_name === "diagnostics-admin").id;
      const user = users.rows.find((row) => row.display_name === "diagnostics-user").id;
      const usersRole = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const adminsRole = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const userRole = usersRole.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      const adminRole = adminsRole.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2), ($1, $3), ($4, $2)",
        [admin, userRole, adminRole, user]);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const open = async (id: string) => {
        const socket = new WebSocket(`${address}/internal/subscriptions`,
          { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": id } });
        await once(socket, "open");
        return socket;
      };
      const adminSocket = await open(admin);
      const userSocket = await open(user);
      const exchange = async (socket: WebSocket, topics: string[]) => {
        const received = once(socket, "message");
        socket.send(JSON.stringify({ type: "subscribe", topics }));
        return JSON.parse((await received)[0].toString());
      };
      expect(await exchange(userSocket, ["plant", "diagnostics"])).toEqual({ type: "error", code: "forbidden" });
      expect(await exchange(adminSocket, ["plant", "diagnostics"]))
        .toEqual({ type: "subscribed", topics: ["plant", "diagnostics"] });
      const first = once(adminSocket, "message");
      await app.topicHub.publish(["diagnostics"]);
      expect(JSON.parse((await first)[0].toString())).toEqual({ type: "refresh", topic: "diagnostics" });
      for(const status of [
        { component: "board", board: "board", state: "connecting", path: "port", wasConnected: false },
        { component: "controller", state: "connected" },
      ])
      {
        const received = once(adminSocket, "message");
        const response = await app.inject({
          method: "POST", url: "/internal/parser/events", headers: { "x-ezgreen-parser-secret": parserSecret },
          payload: { ...status, eventId: randomUUID(), type: "status", at: "2026-01-02T03:04:05.000Z" },
        });
        expect(response.statusCode).toBe(200);
        expect(JSON.parse((await received)[0].toString())).toEqual({ type: "refresh", topic: "diagnostics" });
      }
      await pool.query("UPDATE user_roles SET deleted_at = now() WHERE user_id = $1 AND role_id = $2", [admin, adminRole]);
      const revoked = once(adminSocket, "message");
      await app.topicHub.publish(["diagnostics"]);
      expect(JSON.parse((await revoked)[0].toString())).toEqual({ type: "error", code: "forbidden" });
      const normal = once(adminSocket, "message");
      await app.topicHub.publish(["plant"]);
      expect(JSON.parse((await normal)[0].toString())).toEqual({ type: "refresh", topic: "plant" });
      expect(adminSocket.readyState).toBe(WebSocket.OPEN);
    }
    finally { await app.close(); }
  }, 30000);

  it("cancels stalled subscription authorization in PostgreSQL and closes revoked access after recovery", async () =>
  {
    const pool = createPool({ ...settings, database });
    const subscriptionPool = createPool({ ...settings, database }, 1, 300);
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool, null, null, subscriptionPool);
    const lock = await pool.connect();
    let locked = false;
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('timeout-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert"] }));
      await subscribed;
      await lock.query("BEGIN");
      locked = true;
      await lock.query("LOCK TABLE roles IN ACCESS EXCLUSIVE MODE");
      await pool.query("UPDATE user_roles SET deleted_at = now() WHERE user_id = $1 AND role_id = $2", [user, role]);
      const notice = once(socket, "message");
      const started = Date.now();
      await app.topicHub.revalidate();
      expect(Date.now() - started).toBeLessThan(3000);
      expect(JSON.parse((await notice)[0].toString())).toEqual({ type: "error", code: "authorization_unavailable" });
      const backend = await subscriptionPool.query("SELECT pg_backend_pid() AS pid");
      const activity = await pool.query("SELECT state, wait_event_type FROM pg_stat_activity WHERE pid = $1", [backend.rows[0].pid]);
      expect(activity.rows[0]).toEqual({ state: "idle", wait_event_type: "Client" });
      await lock.query("COMMIT");
      locked = false;
      const closed = once(socket, "close");
      await app.topicHub.revalidate();
      expect((await closed)[0]).toBe(1008);
    }
    finally
    {
      if(locked) await lock.query("ROLLBACK");
      lock.release();
      await app.close();
    }
  }, 30000);

  it("provides an ADMIN-only inventory with disabled, missing-board and shared-pump assignments", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('inventory-admin', true, 'F', false), ('inventory-user', true, 'F', false) RETURNING id, display_name`);
      const admin = users.rows.find((row) => row.display_name === "inventory-admin").id;
      const user = users.rows.find((row) => row.display_name === "inventory-user").id;
      for(const [id, code] of [[admin, "ADMIN"], [user, "USER"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate, enabled, deleted_at)
        VALUES ('inventory-board', 'plant', 'inventory-port', 1000000, true, NULL),
          ('inventory-disabled-board', 'plant', 'inventory-disabled-port', 1000000, false, NULL),
          ('inventory-maintenance-board', 'environment', 'inventory-maintenance-port', 1000000, true, NULL),
          ('inventory-removed-board', 'plant', 'inventory-removed-port', 1000000, true, now())
        RETURNING id, name`);
      const boardId = (name: string) => boards.rows.find((row) => row.name === name).id;
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [boardId("inventory-maintenance-board")]);
      await pool.query(`INSERT INTO parser_initialization_status (board_id, state, observed_at)
        VALUES ($1, 'initialized', '2026-01-02T03:04:05Z'), ($2, 'failed', '2026-01-02T03:05:06Z')`,
      [boardId("inventory-board"), boardId("inventory-disabled-board")]);
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('inventory-zone', $1, 1) RETURNING id`, [boardId("inventory-maintenance-board")])).rows[0].id;
      const plants = await pool.query(`INSERT INTO plants (name, device, plant, board_id)
        VALUES ('inventory-plant-one', 'inventory-board', 1, $1), ('inventory-plant-two', 'inventory-board', 2, $1)
        RETURNING id, name`, [boardId("inventory-board")]);
      const plantId = (name: string) => plants.rows.find((row) => row.name === name).id;
      const devices = await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_plant_id, enabled, deleted_at, serial_bus, expander_board, port, relay)
        VALUES ('inventory-sensor', 'moisture_sensor', $1, $4, true, NULL, 1, 2, 3, NULL),
          ('inventory-pump', 'water_pump', $1, NULL, true, NULL, 1, 2, NULL, 4),
          ('inventory-no-board', 'fan', NULL, NULL, true, NULL, NULL, NULL, NULL, NULL),
          ('inventory-disabled', 'fan', $1, NULL, false, NULL, NULL, NULL, NULL, NULL),
          ('inventory-board-disabled', 'fan', $2, NULL, true, NULL, NULL, NULL, NULL, NULL),
          ('inventory-board-removed', 'fan', $3, NULL, true, NULL, NULL, NULL, NULL, NULL),
          ('inventory-device-removed', 'fan', $1, NULL, true, now(), NULL, NULL, NULL, NULL)
        RETURNING id, name`, [boardId("inventory-board"), boardId("inventory-disabled-board"),
        boardId("inventory-removed-board"), plantId("inventory-plant-one")]);
      const pump = devices.rows.find((row) => row.name === "inventory-pump").id;
      await pool.query(`INSERT INTO devices (name, device_type, assigned_plant_id, enabled)
        VALUES ('inventory-detached-sensor', 'moisture_sensor', $1, true)`, [plantId("inventory-plant-two")]);
      await pool.query(`INSERT INTO devices (name, device_type, board_id, assigned_zone_id)
        VALUES ('inventory-maintenance-fan', 'fan', $1, $2)`, [boardId("inventory-maintenance-board"), zone]);
      await pool.query(`INSERT INTO plant_water_pumps (plant_id, pump_device_id)
        VALUES ($1, $3), ($2, $3)`, [plantId("inventory-plant-one"), plantId("inventory-plant-two"), pump]);
      await pool.query(`INSERT INTO plant_water_pumps (plant_id, pump_device_id, deleted_at)
        VALUES ($1, $2, now())`, [plantId("inventory-plant-one"), pump]);
      const url = "/internal/admin/inventory";
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      expect((await app.inject({
        method: "GET", url, headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user, "x-role": "ADMIN" },
      })).statusCode).toBe(403);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin };
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(200);
      const inventory = response.json();
      expect(inventory.parserDiagnosticsState).toBe("not_configured");
      expect(inventory.boards).toContainEqual(expect.objectContaining({
        id: boardId("inventory-board"), name: "inventory-board", portPath: "inventory-port", connectionState: null,
        lastInitializationState: "initialized",
      }));
      const initialization = (name: string) => inventory.boards.find((item) => item.name === name);
      expect(new Date(initialization("inventory-board").lastInitializationAt).toISOString()).toBe("2026-01-02T03:04:05.000Z");
      expect(initialization("inventory-disabled-board").lastInitializationState).toBe("failed");
      expect(new Date(initialization("inventory-disabled-board").lastInitializationAt).toISOString()).toBe("2026-01-02T03:05:06.000Z");
      expect(initialization("inventory-maintenance-board")).toEqual(expect.objectContaining({
        lastInitializationState: null, lastInitializationAt: null,
      }));
      expect(inventory.boards.some((item) => item.name === "inventory-removed-board")).toBe(false);
      const find = (name: string) => inventory.devices.find((item) => item.name === name);
      expect(find("inventory-sensor")).toEqual(expect.objectContaining({
        plantId: plantId("inventory-plant-one"), plantName: "inventory-plant-one",
        noBoard: false, disabled: false, hardwareUnassigned: false, serialBus: 1, expanderBoard: 2, port: 3,
      }));
      expect(find("inventory-detached-sensor")).toEqual(expect.objectContaining({
        plantId: plantId("inventory-plant-two"), noBoard: true, hardwareUnassigned: true,
      }));
      expect(find("inventory-pump").hardwareUnassigned).toBeNull();
      expect(find("inventory-pump").pumpPlants).toEqual([
        expect.objectContaining({ id: plantId("inventory-plant-one") }),
        expect.objectContaining({ id: plantId("inventory-plant-two") }),
      ]);
      expect(find("inventory-no-board")).toEqual(expect.objectContaining({ noBoard: true, disabled: true }));
      expect(find("inventory-disabled")).toEqual(expect.objectContaining({ noBoard: false, disabled: true }));
      expect(find("inventory-board-disabled")).toEqual(expect.objectContaining({ noBoard: false, disabled: true }));
      expect(find("inventory-maintenance-fan")).toEqual(expect.objectContaining({
        noBoard: false, disabled: true, zoneId: zone, zoneName: "inventory-zone",
      }));
      expect(find("inventory-board-removed")).toEqual(expect.objectContaining({ noBoard: true, disabled: true }));
      expect(find("inventory-device-removed")).toBeUndefined();
      const liveBoards: DeviceSnapshot[] = [
        { device: "inventory-board", boardId: boardId("inventory-board"), path: "resolved-port",
          status: "connected", wasConnected: true, maintenanceDisabled: false,
          initialization: "initialized", outputStatus: "warning", readings: [], errors: [] },
        { device: "old-board-name", boardId: boardId("inventory-disabled-board"), path: "inventory-disabled-port",
          status: "connected", wasConnected: true, maintenanceDisabled: false,
          initialization: "initialized", outputStatus: "normal", readings: [], errors: [] },
        { device: "inventory-maintenance-board", path: "inventory-maintenance-port",
          status: "connected", wasConnected: true, maintenanceDisabled: false,
          initialization: "initialized", outputStatus: "normal", readings: [], errors: [] },
      ];
      const parserSecret = "p".repeat(32);
      const snapshot = vi.fn(() => ({ boards: liveBoards, controllerState: null }));
      const parser = createDiagnosticsServer(parserSecret, snapshot);
      parser.listen(0, "127.0.0.1");
      await once(parser, "listening");
      const address = parser.address();
      if(!address || typeof address === "string") throw new Error("Expected parser test server address");
      const livePool = createPool({ ...settings, database });
      const liveApp = await createServer(livePool, secret, livePool,
        { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
      try
      {
        expect((await liveApp.inject({ method: "GET", url,
          headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } })).statusCode).toBe(403);
        expect(snapshot).not.toHaveBeenCalled();
        const getLive = async () => (await liveApp.inject({ method: "GET", url, headers })).json();
        const live = await getLive();
        expect(live.parserDiagnosticsState).toBe("available");
        expect(live.boards.find((item) => item.name === "inventory-board")).toEqual(expect.objectContaining({
          connectionState: "connected", initializationState: "initialized", outputStatus: "warning",
          wasConnected: true, parserMaintenanceDisabled: false,
        }));
        for(const name of ["inventory-disabled-board", "inventory-maintenance-board"])
          expect(live.boards.find((item) => item.name === name)).toEqual(expect.objectContaining({
            connectionState: null, initializationState: null, outputStatus: null,
          }));
        parser.closeAllConnections();
        await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
        const unavailable = await getLive();
        expect(unavailable.parserDiagnosticsState).toBe("unavailable");
        expect(unavailable.boards.find((item) => item.name === "inventory-board").connectionState).toBeNull();
      }
      finally
      {
        await liveApp.close();
        if(parser.listening)
        {
          parser.closeAllConnections();
          await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
        }
      }
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [admin]);
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    finally { await app.close(); }
  }, 30000);

  it("returns sensor last readings and paginated device-specific error history", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('device-history-admin', true, 'F', false), ('device-history-user', true, 'F', false)
        RETURNING id, display_name`);
      const admin = users.rows.find((row) => row.display_name === "device-history-admin").id;
      const user = users.rows.find((row) => row.display_name === "device-history-user").id;
      for(const [id, code] of [[admin, "ADMIN"], [user, "USER"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('device-history-plant-board', 'plant', 'device-history-plant-port', 1000000),
          ('device-history-environment-board', 'environment', 'device-history-environment-port', 1000000)
        RETURNING id, name`);
      const board = (name: string) => boards.rows.find((row) => row.name === name).id;
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant, board_id)
        VALUES ('device-history-plant', 'device-history-plant-board', 1, $1) RETURNING id`,
      [board("device-history-plant-board")])).rows[0].id;
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('device-history-zone', $1, 1) RETURNING id`, [board("device-history-environment-board")])).rows[0].id;
      const devices = await pool.query(`INSERT INTO devices
        (name, device_type, board_id, device_number, assigned_plant_id, assigned_zone_id,
          serial_bus, expander_board, port)
        VALUES ('device-history-moisture', 'moisture_sensor', $1, 1, $2, NULL, 1, 1, 1),
          ('device-history-water-level', 'water_level_sensor', $1, 2, NULL, NULL, 1, 1, 2),
          ('device-history-climate', 'humidity_temperature_sensor', $3, 3, NULL, $4, 1, 1, 3),
          ('device-history-luminosity', 'luminosity_sensor', $3, 4, NULL, $4, 1, 1, 4)
        RETURNING id, name`, [board("device-history-plant-board"), plant,
        board("device-history-environment-board"), zone]);
      const device = (name: string) => devices.rows.find((row) => row.name === name).id;
      await pool.query(`INSERT INTO plant_moisture
        (device, plant, sensor_id, value, moisture_percent, watering_attempt, device_time, received_at, plant_id,
          calibration_dry, calibration_wet)
        VALUES ('device-history-plant-board', 1, $1, 2.5, 65, 3, 100, now(), $2, 3, 1)`,
      [device("device-history-moisture"), plant]);
      await pool.query(`INSERT INTO water_level_readings (board_id, sensor_number, value, device_time)
        VALUES ($1, 2, 80, 200)`, [board("device-history-plant-board")]);
      await pool.query(`INSERT INTO temperature (device, sensor, value, device_time)
        VALUES ('device-history-environment-board', 3, 72, 300)`);
      await pool.query(`INSERT INTO humidity (device, sensor, value, device_time)
        VALUES ('device-history-environment-board', 3, 55, 301)`);
      await pool.query(`INSERT INTO luminosity (device, sensor, value, device_time)
        VALUES ('device-history-environment-board', 4, 900, 400)`);
      await pool.query(`INSERT INTO device_errors
        (device, scope, code, description, plant, plant_sensor_id, received_at)
        SELECT 'device-history-plant-board', 'plant', 'P007', 'moisture error ' || n, 1, $1,
          now() - n * interval '1 minute' FROM generate_series(1, 51) n`, [device("device-history-moisture")]);
      await pool.query(`INSERT INTO device_errors
        (device, scope, code, description, target_type, target, target_is_database_id)
        VALUES ('device-history-environment-board', 'environment', 'E001', 'climate error',
          'humidityTempSensor', $1, true),
          ('device-history-environment-board', 'environment', 'E002', 'luminosity error',
          'luminositySensor', $2, true)`, [device("device-history-climate"), device("device-history-luminosity")]);

      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin };
      const inventory = await app.inject({ method: "GET", url: "/internal/admin/inventory", headers });
      expect(inventory.statusCode).toBe(200);
      const find = (name: string) => inventory.json().devices.find((item: { name: string }) => item.name === name);
      expect(find("device-history-moisture").lastReading).toMatchObject({
        kind: "moisture", value: 2.5, moisturePercent: 65, wateringAttempt: 3, receivedAt: expect.any(String),
      });
      expect(find("device-history-water-level").lastReading).toMatchObject({
        kind: "waterLevel", value: 80, receivedAt: expect.any(String),
      });
      expect(find("device-history-climate").lastReading).toMatchObject({
        kind: "humidity", value: 55, receivedAt: expect.any(String),
      });
      expect(find("device-history-luminosity").lastReading).toMatchObject({
        kind: "luminosity", value: 900, receivedAt: expect.any(String),
      });
      const errorUrl = `/internal/admin/devices/${device("device-history-moisture")}/errors`;
      expect((await app.inject({ method: "GET", url: errorUrl })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: errorUrl,
        headers: { ...headers, "x-ezgreen-user-id": user } })).statusCode).toBe(403);
      const first = await app.inject({ method: "GET", url: errorUrl, headers });
      expect(first.statusCode).toBe(200);
      expect(first.json().items).toHaveLength(50);
      expect(first.json().items[0]).toMatchObject({ description: "moisture error 1", sensorId: device("device-history-moisture") });
      expect(first.json().nextBefore).not.toBeNull();
      const second = await app.inject({ method: "GET", url: `${errorUrl}?before=${first.json().nextBefore}`, headers });
      expect(second.json().items).toHaveLength(1);
      expect(second.json().nextBefore).toBeNull();
      expect((await app.inject({ method: "GET", url: `/internal/admin/devices/${device("device-history-climate")}/errors`, headers }))
        .json().items).toEqual([expect.objectContaining({ description: "climate error", targetId: device("device-history-climate") })]);
      expect((await app.inject({ method: "GET",
        url: `/internal/admin/devices/${device("device-history-climate")}/errors?before=${first.json().nextBefore}`, headers }))
        .statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/admin/devices/0/errors", headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/admin/devices/9223372036854775807/errors", headers })).statusCode).toBe(404);
    }
    finally { await app.close(); }
  }, 30000);

  it("tests eligible sensors using configured numbers and database IDs", async () =>
  {
    const forwarded: { secret: string | undefined; board: string; command: string; boardId: string; plantId?: string }[] = [];
    let response: { status: number; body: object } = {
      status: 200, body: { status: "reply", message: { kind: "plantMoisture", plant: 42, value: 2.25 } },
    };
    const parser = createHttpServer((request, reply) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          board: string; command: string; boardId: string; plantId?: string;
        };
        forwarded.push({ secret: request.headers["x-ezgreen-parser-api-secret"] as string | undefined, ...payload });
        reply.writeHead(response.status, { "content-type": "application/json" });
        reply.end(JSON.stringify(response.body));
      });
    });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('sensor-test-admin', true, 'F', false), ('sensor-test-user', true, 'F', false) RETURNING id, display_name`);
      const adminUser = users.rows.find((row) => row.display_name === "sensor-test-admin").id;
      const regularUser = users.rows.find((row) => row.display_name === "sensor-test-user").id;
      for(const [id, code] of [[adminUser, "ADMIN"], [regularUser, "USER"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('sensor-test-board', 'plant', 'sensor-test-port', 1000000),
          ('sensor-test-other-board', 'plant', 'sensor-test-other-port', 1000000) RETURNING id, name`);
      const board = boards.rows.find((row) => row.name === "sensor-test-board").id;
      const otherBoard = boards.rows.find((row) => row.name === "sensor-test-other-board").id;
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant, board_id)
        VALUES ('sensor-test-plant', 'sensor-test-board', 42, $1) RETURNING id`, [board])).rows[0].id;
      const devices = await pool.query(`INSERT INTO devices (name, device_type, board_id, assigned_plant_id)
        VALUES ('sensor-test-assigned', 'moisture_sensor', $1, $2),
          ('sensor-test-unassigned', 'moisture_sensor', $1, NULL),
          ('sensor-test-water', 'water_level_sensor', $1, NULL),
          ('sensor-test-deferred', 'water_pump', $1, NULL),
          ('sensor-test-no-board', 'moisture_sensor', NULL, NULL) RETURNING id, name`, [board, plant]);
      const id = (name: string) => devices.rows.find((row) => row.name === name).id;
      const sensor = id("sensor-test-assigned");
      const unassigned = id("sensor-test-unassigned");
      const water = id("sensor-test-water");
      await pool.query("UPDATE devices SET serial_bus = 1, expander_board = 2, port = 3 WHERE id = ANY($1::bigint[])", [[sensor, unassigned]]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": adminUser };
      const send = (deviceId: string, extra: object = {}) => app.inject({
        method: "POST", url: `/internal/admin/devices/${deviceId}/test`, headers, ...extra,
      });
      expect((await app.inject({ method: "POST", url: `/internal/admin/devices/${sensor}/test` })).statusCode).toBe(401);
      expect((await send(sensor, { headers: { ...headers, "x-ezgreen-user-id": regularUser } })).statusCode).toBe(403);
      expect((await send("0")).statusCode).toBe(400);
      expect((await send(sensor, { payload: { command: "sp;99" } })).statusCode).toBe(400);
      expect((await send("9223372036854775807")).statusCode).toBe(404);
      expect((await send(id("sensor-test-deferred"))).json().error.code).toBe("unsupported-device");
      expect((await send(id("sensor-test-no-board"))).json().error.code).toBe("no-board");
      await pool.query("UPDATE devices SET enabled = false WHERE id = $1", [sensor]);
      expect((await send(sensor)).json().error.code).toBe("disabled");
      await pool.query("UPDATE devices SET enabled = true WHERE id = $1", [sensor]);
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [board]);
      expect((await send(sensor)).json().error.code).toBe("board-disabled");
      await pool.query("UPDATE boards SET maintenance_disabled = false WHERE id = $1", [board]);
      await pool.query("UPDATE boards SET enabled = false WHERE id = $1", [board]);
      expect((await send(sensor)).json().error.code).toBe("board-disabled");
      await pool.query("UPDATE boards SET enabled = true, deleted_at = now() WHERE id = $1", [board]);
      expect((await send(sensor)).json().error.code).toBe("no-board");
      await pool.query("UPDATE boards SET deleted_at = NULL WHERE id = $1", [board]);
      await pool.query("UPDATE plants SET deleted_at = now() WHERE id = $1", [plant]);
      await pool.query("UPDATE plants SET deleted_at = NULL WHERE id = $1", [plant]);
      await pool.query("UPDATE devices SET deleted_at = now() WHERE id = $1", [sensor]);
      expect((await send(sensor)).statusCode).toBe(404);
      await pool.query("UPDATE devices SET deleted_at = NULL WHERE id = $1", [sensor]);
      for(const field of ["serial_bus", "expander_board", "port"])
      {
        await pool.query(`UPDATE devices SET ${field} = NULL WHERE id = $1`, [sensor]);
        expect((await send(sensor)).json().error.code).toBe("invalid-assignment");
        await pool.query("UPDATE devices SET serial_bus = 1, expander_board = 2, port = 3 WHERE id = $1", [sensor]);
      }
      expect(forwarded).toEqual([]);
      expect((await send(sensor)).json()).toEqual(response.body);
      expect(forwarded).toEqual([{ secret: parserSecret, board: "sensor-test-board",
        command: `cs;m;1;2;3;${sensor}`, boardId: board }]);
      expect((await send(unassigned)).statusCode).toBe(200);
      expect(forwarded.at(-1)).toEqual({ secret: parserSecret, board: "sensor-test-board",
        command: `cs;m;1;2;3;${unassigned}`, boardId: board });
      expect((await send(water)).json().error.code).toBe("invalid-assignment");
      await pool.query("UPDATE devices SET serial_bus = 4, expander_board = 5, port = 6 WHERE id = $1", [water]);
      expect((await send(water, { payload: { measurement: "temperature" } })).statusCode).toBe(400);
      await pool.query("UPDATE boards SET board_type = 'window' WHERE id = $1", [board]);
      expect((await send(water)).json().error.code).toBe("invalid-assignment");
      await pool.query("UPDATE boards SET board_type = 'plant' WHERE id = $1", [board]);
      response = { status: 200, body: { status: "reply", message: { kind: "sensorTest", sensor: Number(water), value: 7.25 } } };
      expect((await send(water)).json()).toEqual(response.body);
      expect(forwarded.at(-1)).toEqual({ secret: parserSecret, board: "sensor-test-board",
        command: `cs;w;4;5;6;${water}`, boardId: board });
      for(const result of [
        { status: 422, body: { status: "boardError", message: { kind: "error", code: "P007" } } },
        { status: 504, body: { status: "timeout" } },
        { status: 409, body: { status: "disconnected" } },
      ])
      {
        response = result;
        const actual = await send(sensor);
        expect(actual.statusCode).toBe(result.status);
        expect(actual.json()).toEqual(result.body);
      }
      response = { status: 409, body: { error: { code: "unavailable" } } };
      const unavailable = await send(sensor);
      expect(unavailable.statusCode).toBe(409);
      expect(unavailable.json().error.code).toBe("board-unavailable");

      const envBoard = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('sensor-test-environment', 'environment', 'sensor-test-environment-port', 1000000) RETURNING id`)).rows[0].id;
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('sensor-test-zone', $1, 1) RETURNING id`, [envBoard])).rows[0].id;
      const envSensors = await pool.query(`INSERT INTO devices (name, device_type, board_id, assigned_zone_id, device_number)
        VALUES ('sensor-test-climate', 'humidity_temperature_sensor', $1, $2, 314159),
          ('sensor-test-light', 'luminosity_sensor', $1, $2, 271828),
          ('sensor-test-no-zone', 'luminosity_sensor', $1, NULL, 3) RETURNING id, name`, [envBoard, zone]);
      const climate = envSensors.rows.find((row) => row.name === "sensor-test-climate").id;
      const light = envSensors.rows.find((row) => row.name === "sensor-test-light").id;
      const noZone = envSensors.rows.find((row) => row.name === "sensor-test-no-zone").id;
      await pool.query("UPDATE devices SET serial_bus = 1, expander_board = 2, port = 3 WHERE id = ANY($1::bigint[])",
        [[climate, light]]);
      expect((await send(climate)).statusCode).toBe(400);
      expect((await send(climate, { payload: { measurement: "luminosity" } })).statusCode).toBe(400);
      expect((await send(light, { payload: { measurement: "temperature" } })).statusCode).toBe(400);
      expect((await send(climate, { payload: { measurement: ["temperature"] } })).statusCode).toBe(400);
      expect((await send(sensor, { payload: { measurement: "temperature" } })).statusCode).toBe(400);
      expect((await send(noZone, { payload: { measurement: "luminosity" } })).json().error.code).toBe("unassigned");
      await pool.query("UPDATE zones SET board_id = $1 WHERE id = $2", [otherBoard, zone]);
      expect((await send(climate, { payload: { measurement: "temperature" } })).json().error.code).toBe("invalid-assignment");
      await pool.query("UPDATE zones SET board_id = $1, deleted_at = now() WHERE id = $2", [envBoard, zone]);
      expect((await send(climate, { payload: { measurement: "temperature" } })).json().error.code).toBe("unassigned");
      await pool.query("UPDATE zones SET deleted_at = NULL WHERE id = $1", [zone]);
      await pool.query("UPDATE devices SET device_number = NULL WHERE id = $1", [climate]);
      expect((await send(climate, { payload: { measurement: "temperature" } })).json().error.code).toBe("board-unavailable");
      await pool.query("UPDATE devices SET device_number = 314159 WHERE id = $1", [climate]);
      await pool.query("UPDATE devices SET port = NULL WHERE id = $1", [climate]);
      expect((await send(climate, { payload: { measurement: "temperature" } })).json().error.code).toBe("invalid-assignment");
      await pool.query("UPDATE devices SET port = 3 WHERE id = $1", [climate]);
      const unsafe = "9007199254740992";
      await pool.query(`INSERT INTO devices (id, name, device_type, board_id, assigned_zone_id, device_number)
        VALUES ($1, 'sensor-test-unsafe-id', 'luminosity_sensor', $2, $3, 10)`, [unsafe, envBoard, zone]);
      expect((await send(unsafe, { payload: { measurement: "luminosity" } })).json().error.code).toBe("invalid-assignment");
      const before = forwarded.length;
      for(const [deviceId, measurement, command, kind] of [
        [climate, "temperature", `st;${climate}`, "temperature"],
        [climate, "humidity", `sh;${climate}`, "humidity"],
        [light, "luminosity", `sl;${light}`, "light"],
      ])
      {
        response = { status: 200, body: { status: "reply", message: { kind, sensor: Number(deviceId) } } };
        expect((await send(deviceId, { payload: { measurement } })).json()).toEqual(response.body);
        expect(forwarded.at(-1)).toEqual({ secret: parserSecret, board: "sensor-test-environment", command, boardId: envBoard });
      }
      expect(forwarded).toHaveLength(before + 3);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
    }
  }, 30000);

  it("manages board and device configuration, tests unassigned sensors, and calibrates by database ID", async () =>
  {
    const forwarded: { path: string; command?: string; boardId?: string }[] = [];
    const parser = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
          command?: string; boardId?: string;
        };
        forwarded.push({ path: request.url ?? "", ...body });
        const result = request.url === "/internal/test"
          ? { status: "reply", message: { kind: "sensorTest", sensorType: "moisture", value: 2.25 } }
          : request.url === "/internal/resync" ? { status: "accepted" } : { status: "written" };
        response.writeHead(request.url === "/internal/resync" ? 202 : 200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      });
    });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const boardName = `managed-board-${randomUUID()}`;
    const cache = new BoardConfigurationCache(pool, null, () => {});
    try
    {
      const admin = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ($1, true, 'F', false) RETURNING id`, [`managed-admin-${randomUUID()}`])).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [admin, role]);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ($1, 'plant', $2, 1000000) RETURNING id`, [boardName, `/dev/${randomUUID()}`])).rows[0].id;
      await cache.warm();
      const app = await createServer(pool, secret, pool,
        { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
      try
      {
        const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin };
        const device = (name: string, type: "moisture_sensor" | "water_level_sensor" | "water_pump", port: number, relay?: number) => ({
          name, type, boardId: board, serialBus: 1, expanderBoard: 2,
          port: type === "water_pump" ? null : port, relay: type === "water_pump" ? relay : null,
        });
        const created = await app.inject({ method: "POST", url: "/internal/admin/devices", headers,
          payload: device("managed moisture", "moisture_sensor", 3) });
        expect(created.statusCode).toBe(201);
        const sensorId = created.json().id as string;
        expect((await app.inject({ method: "POST", url: "/internal/admin/devices", headers,
          payload: device("port conflict", "water_level_sensor", 3) })).statusCode).toBe(409);
        const tested = await app.inject({ method: "POST", url: `/internal/admin/devices/${sensorId}/test`, headers });
        expect(tested.statusCode).toBe(200);
        expect(forwarded.find((item) => item.path === "/internal/test"))
          .toMatchObject({ command: `cs;m;1;2;3;${sensorId}`, boardId: board });
        const calibrated = await app.inject({ method: "POST", url: `/internal/admin/devices/${sensorId}/calibrate`,
          headers, payload: { calibrationLow: 0.5, calibrationHigh: 3.5 } });
        expect(calibrated.statusCode).toBe(200);
        expect((await pool.query("SELECT calibration_low, calibration_high FROM devices WHERE id = $1", [sensorId])).rows)
          .toEqual([{ calibration_low: 0.5, calibration_high: 3.5 }]);

        const pump = await app.inject({ method: "POST", url: "/internal/admin/devices", headers,
          payload: device("managed pump", "water_pump", 0, 4) });
        expect(pump.statusCode).toBe(201);
        const pumpId = pump.json().id as string;
        expect((await app.inject({ method: "POST", url: `/internal/admin/devices/${pumpId}/disable`, headers })).statusCode).toBe(200);
        expect(forwarded).toContainEqual(expect.objectContaining({ path: "/internal/command", command: `rd;W;${pumpId}` }));
        expect((await app.inject({ method: "POST", url: `/internal/admin/devices/${pumpId}/enable`, headers })).statusCode).toBe(200);
        expect((await app.inject({ method: "DELETE", url: `/internal/admin/devices/${pumpId}`, headers })).statusCode).toBe(200);
        expect((await pool.query("SELECT enabled, deleted_at FROM devices WHERE id = $1", [pumpId])).rows)
          .toEqual([{ enabled: false, deleted_at: expect.any(Date) }]);

        const editedName = `${boardName}-edited`;
        expect((await app.inject({ method: "PUT", url: `/internal/admin/boards/${board}`, headers,
          payload: { name: editedName, type: "environment", portPath: `/dev/${randomUUID()}`, baudRate: 115200 } }))
          .statusCode).toBe(409);
        const boardEdit = await app.inject({ method: "PUT", url: `/internal/admin/boards/${board}`, headers,
          payload: { name: editedName, type: "plant", portPath: `/dev/${randomUUID()}`, baudRate: 115200 } });
        expect(boardEdit.statusCode).toBe(200);
        expect(boardEdit.json()).toMatchObject({ name: editedName, baudRate: 115200, status: "updated" });
        expect((await loadBoardRegistry(pool)).find((item) => item.id === board))
          .toMatchObject({ name: editedName, type: "plant", baudRate: 115200 });
      }
      finally { await app.close(); }
    }
    finally
    {
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
    }
  }, 30000);

  it("tests moisture by database ID without requiring a current plant identity", async () =>
  {
    const simulator = new Simulator([{ name: "plant-identity-test", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('plant-identity-test', 'plant', 'plant-identity-port', 1000000) RETURNING id`)).rows[0].id;
    const plant: string = (await pool.query(`INSERT INTO plants (name, device, plant, board_id)
      VALUES ('plant-identity-plant', 'plant-identity-test', 1, $1) RETURNING id`, [board])).rows[0].id;
    const sensor: string = (await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, port)
      VALUES ('plant-identity-sensor', 'moisture_sensor', $1, $2, 1, 2, 3) RETURNING id`, [board, plant])).rows[0].id;
    let initializedPlant = "9223372036854775807";
    let baudRate = 1000000;
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfigs: async () => [{ name: "plant-identity-test", boardId: board, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate }],
      loadConfiguration: async () => ({ boardId: board, boardType: "plant",
        commands: [`ap;${Number(sensor)};1;2;3;1;2;40;70\n`, `pe;${Number(sensor)};0\n`],
        notices: [], zoneIdentities: [], moistureIdentities: [{ plant: Number(sensor), plantId: initializedPlant }],
        plannedDay: "2026-01-02", staleSchedule: false }),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { test: (name, command, boardId, plantId) => collector.test(name, command, boardId, plantId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-identity-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const test = () => app.inject({ method: "POST", url: `/internal/admin/devices/${sensor}/test`, headers });
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect((await test()).statusCode).toBe(200);
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`cs;m;1;2;3;${Number(sensor)}`);
      initializedPlant = plant;
      baudRate = 115200;
      await collector.sync();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      const result = await test();
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ status: "reply", message: { kind: "sensorTest", sensor: Number(sensor) } });
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`cs;m;1;2;3;${Number(sensor)}`);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("persists and guards direct watering changes against the initialized configuration", async () =>
  {
    const simulator = new Simulator([{ name: "plant-watering-board", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('plant-watering-board', 'plant', 'plant-watering-port', 1000000) RETURNING id`)).rows[0].id;
    const plant: string = (await pool.query(`INSERT INTO plants
      (name, device, plant, board_id, moisture_low, moisture_high, pot_size, plant_type)
      VALUES ('plant-watering', 'plant-watering-board', 1, $1, 40, 70, 3, 4) RETURNING id`, [board])).rows[0].id;
    const devices = await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, port, relay, calibration_low, calibration_high)
      VALUES ('watering-sensor', 'moisture_sensor', $1, $2, 1, 2, 3, NULL, 1, 3),
             ('watering-valve', 'valve', $1, $2, 1, 2, NULL, 5, NULL, NULL),
             ('watering-pump', 'water_pump', $1, NULL, 1, 2, NULL, 6, NULL, NULL)
      RETURNING id, name`, [board, plant]);
    const id = (name: string): string => devices.rows.find((row) => row.name === name).id;
    await pool.query("INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1, $2)", [plant, id("watering-pump")]);
    const cache = new BoardConfigurationCache(pool, null, () => {}, true);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "plant-watering-board", boardId: board, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    let loseWateringResponse = false;
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { watering: async (name, boardId, sensor, plantId, enabled, fingerprint) => {
        await collector.setWatering(name, boardId, sensor, plantId, enabled, fingerprint);
        if(loseWateringResponse) throw new Error("Simulated lost watering response");
      } });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const parserSettings = { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret };
    const app = await createServer(pool, secret, pool, parserSettings, null, pool, cache);
    const gatePool = createPool({ ...settings, database });
    const gated = await createServer(gatePool, secret, gatePool, parserSettings, null, gatePool,
      new BoardConfigurationCache(gatePool, null, () => {}));
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('watering-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const set = (enabled: unknown) => app.inject({ method: "PUT", url: `/internal/plants/${plant}/watering`, headers, payload: { enabled } });
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect((await set("true")).statusCode).toBe(400);
      expect((await gated.inject({ method: "PUT", url: `/internal/plants/${plant}/watering`, headers, payload: { enabled: true } })).statusCode).toBe(409);
      await pool.query("UPDATE devices SET enabled = false WHERE id = $1", [id("watering-valve")]);
      expect((await set(true)).statusCode).toBe(409);
      expect((await pool.query("SELECT watering_enabled FROM plants WHERE id = $1", [plant])).rows[0].watering_enabled).toBe(false);
      await pool.query("UPDATE devices SET enabled = true WHERE id = $1", [id("watering-valve")]);
      expect((await set(true)).json()).toEqual({ status: "written", persisted: true, enabled: true });
      expect((await pool.query("SELECT watering_sync_pending FROM plants WHERE id = $1", [plant])).rows[0].watering_sync_pending).toBe(false);
      expect((await set(false)).json()).toEqual({ status: "written", persisted: true, enabled: false });
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`pe;${id("watering-sensor")};0`));
      await pool.query("UPDATE devices SET relay = 7 WHERE id = $1", [id("watering-valve")]);
      const before = simulator.boards[0].commandHistory().commands.length;
      const mismatch = await set(true);
      expect(mismatch.statusCode).toBe(502);
      expect(mismatch.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      expect((await pool.query("SELECT watering_sync_pending FROM plants WHERE id = $1", [plant])).rows[0].watering_sync_pending).toBe(true);
      expect((await cache.get(board)).commands).not.toContain(`pe;${id("watering-sensor")};1\n`);
      simulator.boards[0].disconnect();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("disconnected"));
      await collector.sync();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect(simulator.boards[0].commandHistory().commands.slice(before).map((entry) => entry.line))
        .not.toContain(`pe;${id("watering-sensor")};1`);
      expect((await set(false)).json()).toEqual({ status: "written", persisted: true, enabled: false });
      await vi.waitFor(async () => {
        expect((await collector.test("plant-watering-board", `sp;${id("watering-sensor")}`, board, plant)).status).toBe("reply");
      });
      loseWateringResponse = true;
      const uncertain = await set(true);
      expect(uncertain.statusCode).toBe(502);
      expect(uncertain.json()).toMatchObject({ status: "partial_failure", persisted: true });
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line)
        .toBe(`pe;${id("watering-sensor")};1`));
      expect((await pool.query("SELECT watering_sync_pending FROM plants WHERE id = $1", [plant])).rows[0].watering_sync_pending).toBe(true);
      const afterUncertain = simulator.boards[0].commandHistory().commands.length;
      simulator.boards[0].disconnect();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("disconnected"));
      await collector.sync();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect(simulator.boards[0].commandHistory().commands.slice(afterUncertain).map((entry) => entry.line))
        .not.toContain(`pe;${id("watering-sensor")};1`);
    }
    finally
    {
      await gated.close();
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("saves plant ranges, reconciles alerts, and guards writes to the initialized plant", async () =>
  {
    const simulator = new Simulator([{ name: "plant-range-board", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('plant-range-board', 'plant', 'plant-range-port', 1000000) RETURNING id`)).rows[0].id;
    const plant: string = (await pool.query(`INSERT INTO plants (name, device, plant, board_id, moisture_low, moisture_high)
      VALUES ('plant-range', 'plant-range-board', 1, $1, 40, 70) RETURNING id`, [board])).rows[0].id;
    const unassigned: string = (await pool.query(`INSERT INTO plants (name, device, plant)
      VALUES ('plant-range-unassigned', 'plant-range-unassigned', 1) RETURNING id`)).rows[0].id;
    const sensorId: string = (await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, port, calibration_low, calibration_high)
      VALUES ('plant-range-sensor', 'moisture_sensor', $1, $2, 1, 2, 3, 1, 3) RETURNING id`, [board, plant])).rows[0].id;
    await pool.query(`INSERT INTO plant_moisture
      (device, plant, sensor_id, value, watering_attempt, device_time, received_at, plant_id, calibration_dry, calibration_wet, moisture_percent)
      VALUES ('plant-range-board', 1, $2, 2, 0, 1, now(), $1, 1, 3, 50)`, [plant, sensorId]);
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "plant-range-board", boardId: board, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { command: (name, line, boardId, zoneId, plantId) => collector.command(name, line, boardId, zoneId, plantId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-range-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const set = (id: string, payload: object) => app.inject({
        method: "PUT", url: `/internal/plants/${id}/moisture-range`, headers, payload,
      });
      const publish = vi.spyOn(app.topicHub, "publish");
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      for(const payload of [{ low: -1, high: 40 }, { low: 0, high: 101 }, { low: 1, high: 1 },
        { low: 1, high: 1 + Number.EPSILON }, { low: 1, high: 50, extra: true }])
        expect((await set(plant, payload)).statusCode).toBe(400);
      expect((await set("9223372036854775807", { low: 10, high: 20 })).statusCode).toBe(404);
      expect((await set(unassigned, { low: 10, high: 20 })).json())
        .toEqual({ status: "unconfigured", persisted: true, range: { low: 10, high: 20 } });

      expect((await set(plant, { low: 60, high: 80 })).json())
        .toEqual({ status: "written", persisted: true, range: { low: 60, high: 80 } });
      expect(publish).toHaveBeenCalledWith(["plant", `plant/${plant}`], plant);
      expect(publish).toHaveBeenCalledWith(["dashboard", "alert"]);
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line)
        .toBe(`up;${Number(sensorId)};p;1;2;3;1;3;60;80`));
      expect((await pool.query(`SELECT reading_value, range_low, range_high FROM alerts
        WHERE moisture_range_plant_id = $1 AND closed_at IS NULL`, [plant])).rows)
        .toEqual([{ reading_value: 50, range_low: 60, range_high: 80 }]);
      expect((await set(plant, { low: 65, high: 85 })).statusCode).toBe(200);
      expect((await pool.query(`SELECT range_low, range_high FROM alerts
        WHERE moisture_range_plant_id = $1 AND closed_at IS NULL`, [plant])).rows)
        .toEqual([{ range_low: 65, range_high: 85 }]);
      expect((await set(plant, { low: 20, high: 70 })).statusCode).toBe(200);
      expect((await pool.query(`SELECT closing_reason FROM alerts WHERE moisture_range_plant_id = $1`, [plant])).rows)
        .toEqual([{ closing_reason: "in_range" }]);
      await pool.query(`UPDATE devices SET port = 4 WHERE name = 'plant-range-sensor'`);
      const before = simulator.boards[0].commandHistory().commands.length;
      const mismatch = await set(plant, { low: 25, high: 70 });
      expect(mismatch.statusCode).toBe(502);
      expect(mismatch.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      await pool.query(`UPDATE devices SET port = 3 WHERE name = 'plant-range-sensor'`);
      await pool.query(`ALTER TABLE plants ADD CONSTRAINT range_test_reject
        CHECK (name <> 'plant-range' OR moisture_low <> 29) NOT VALID`);
      try
      {
        const rejected = await set(plant, { low: 29, high: 70 });
        expect(rejected.statusCode).toBe(503);
        expect(rejected.json()).toMatchObject({ status: "partial_failure", persisted: null });
        expect((await pool.query("SELECT moisture_low FROM plants WHERE id = $1", [plant])).rows[0].moisture_low).toBe(25);
        expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      }
      finally { await pool.query("ALTER TABLE plants DROP CONSTRAINT range_test_reject"); }
      await collector.stop();
      const failed = await set(plant, { low: 30, high: 70 });
      expect(failed.statusCode).toBe(502);
      expect(failed.json()).toMatchObject({ status: "partial_failure", persisted: true, error: { code: "parser" } });
      expect((await cache.get(board)).commands).toContain(`ap;${Number(sensorId)};1;2;3;1;3;30;70\n`);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("creates plants with exclusive calibrated sensors and optional watering equipment", async () =>
  {
    const simulator = new Simulator([{ name: "plant-create-board", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('plant-create-board', 'plant', 'plant-create-port', 1000000) RETURNING id`)).rows[0].id;
    const devices = await pool.query(`INSERT INTO devices
      (name, device_type, board_id, serial_bus, expander_board, port, relay, calibration_low, calibration_high)
      VALUES ('create-sensor-1', 'moisture_sensor', $1, 1, 2, 1, NULL, 1.25, 3.75),
        ('create-sensor-2', 'moisture_sensor', $1, 1, 2, 2, NULL, 1, 3),
        ('create-duplicate', 'moisture_sensor', $1, 1, 2, 2, NULL, 1, 3),
        ('create-sensor-3', 'moisture_sensor', $1, 1, 2, 3, NULL, 1, 3),
        ('create-valve', 'valve', $1, 1, 3, NULL, 1, NULL, NULL),
        ('create-pump', 'water_pump', $1, 1, 3, NULL, 2, NULL, NULL)
      RETURNING id, name`, [board]);
    const id = (name: string): string => devices.rows.find((row) => row.name === name).id;
    const cache = new BoardConfigurationCache(pool, null, () => {}, true);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "plant-create-board", boardId: board, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { addPlant: (name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup) =>
        collector.addPlant(name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-create-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const role = (await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL")).rows[0]?.id ??
        (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const create = (payload: object) => app.inject({ method: "POST", url: "/internal/plants", headers, payload });
      const base = { name: "created plant", sensorId: id("create-sensor-1"), low: 40, high: 70 };
      const publish = vi.spyOn(app.topicHub, "publish");
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect((await app.inject({ method: "POST", url: "/internal/plants", payload: base })).statusCode).toBe(401);
      for(const payload of [{ ...base, name: " " }, { ...base, low: 70 }, { ...base, sensorId: "0" },
        { ...base, potSize: -1 }, { ...base, wateringEnabled: true }])
        expect((await create(payload)).statusCode).toBe(400);
      const results = await Promise.all([create(base), create({ ...base, name: "competing plant" })]);
      expect(results.map((result) => result.statusCode).sort()).toEqual([201, 409]);
      const created = results.find((result) => result.statusCode === 201)?.json();
      const createdName = results[0].statusCode === 201 ? "created plant" : "competing plant";
      expect(created).toMatchObject({ status: "created", persisted: true, sensorId: base.sensorId,
        parser: "confirmed", wateringEnabled: false });
      expect((await pool.query(`SELECT p.name, p.watering_enabled, d.assigned_plant_id
        FROM plants p JOIN devices d ON d.id = $2 WHERE p.id = $1`, [created.id, base.sensorId])).rows)
        .toEqual([{ name: createdName, watering_enabled: false, assigned_plant_id: created.id }]);
      expect(simulator.boards[0].commandHistory().commands.slice(-2).map((entry) => entry.line))
        .toEqual([`ap;${base.sensorId};1;2;1;1.25;3.75;40;70`, `pe;${base.sensorId};0`]);
      expect(publish).toHaveBeenCalledWith(["plant", `plant/${created.id}`, "dashboard"], created.id);
      const withEquipment = { ...base, name: "equipment plant", sensorId: id("create-sensor-2"),
        valveId: id("create-valve"), pumpId: id("create-pump"), potSize: 2, plantType: 3 };
      expect((await create(withEquipment)).statusCode).toBe(409);
      await pool.query("UPDATE devices SET port = 9 WHERE id = $1", [id("create-duplicate")]);
      const equipment = await create(withEquipment);
      expect(equipment.statusCode).toBe(201);
      expect(equipment.json()).toMatchObject({ status: "created", persisted: true, parser: "confirmed",
        wateringEnabled: false });
      const equipmentPlant = equipment.json().id;
      expect(simulator.boards[0].commandHistory().commands.slice(-4).map((entry) => entry.line))
        .toEqual([`ap;${id("create-sensor-2")};1;2;2;1;3;40;70`, `pe;${id("create-sensor-2")};0`,
          `up;${id("create-sensor-2")};w;${id("create-pump")}`,
          `pv;${id("create-sensor-2")};2;3;3;1;${id("create-valve")}`]);
      expect((await pool.query(`SELECT p.pot_size, p.plant_type, p.watering_enabled, v.assigned_plant_id,
        pw.pump_device_id FROM plants p JOIN devices v ON v.id = $2
        JOIN plant_water_pumps pw ON pw.plant_id = p.id WHERE p.id = $1`, [equipmentPlant, id("create-valve")])).rows)
        .toEqual([{ pot_size: 2, plant_type: 3, watering_enabled: false, assigned_plant_id: equipmentPlant,
          pump_device_id: id("create-pump") }]);
      await pool.query(`ALTER TABLE plants ADD CONSTRAINT create_plant_test_reject
        CHECK (name <> 'will-fail') NOT VALID`);
      try
      {
        const before = simulator.boards[0].commandHistory().commands.length;
        const rejected = await create({ ...base, name: "will-fail", sensorId: id("create-sensor-3") });
        expect(rejected.statusCode).toBe(503);
        expect(rejected.json()).toMatchObject({ status: "partial_failure", persisted: null });
        expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [id("create-sensor-3")])).rows)
          .toEqual([{ assigned_plant_id: null }]);
        expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      }
      finally { await pool.query("ALTER TABLE plants DROP CONSTRAINT create_plant_test_reject"); }
      await collector.stop();
      const disconnected = await create({ ...base, name: "offline plant", sensorId: id("create-sensor-3") });
      expect(disconnected.statusCode).toBe(502);
      expect(disconnected.json()).toMatchObject({ status: "partial_failure", persisted: true, wateringEnabled: false });
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [id("create-sensor-3")])).rows)
        .toEqual([{ assigned_plant_id: disconnected.json().id }]);
    }
    finally
    {
      await app.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("changes plant sensors across boards without changing captured history", async () =>
  {
    const simulator = new Simulator([
      { name: "sensor-change-old", type: "plant", port: 0 },
      { name: "sensor-change-new", type: "plant", port: 0 },
    ], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('sensor-change-old', 'plant', 'sensor-change-old-port', 1000000),
        ('sensor-change-new', 'plant', 'sensor-change-new-port', 1000000) RETURNING id, name`);
    const oldBoard: string = boards.rows.find((row) => row.name === "sensor-change-old").id;
    const newBoard: string = boards.rows.find((row) => row.name === "sensor-change-new").id;
    const plants = await pool.query(`INSERT INTO plants
      (name, device, plant, board_id, moisture_low, moisture_high, watering_enabled)
      VALUES ('change-plant', 'sensor-change-old', 1, $1, 40, 70, false),
        ('change-other', 'sensor-change-new', 1, $2, 40, 70, false),
        ('change-sensorless', 'sensor-change-old', 2, $1, 30, 60, true) RETURNING id, name`, [oldBoard, newBoard]);
    const plant = (name: string): string => plants.rows.find((row) => row.name === name).id;
    const sensors = await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, port, calibration_low, calibration_high)
      VALUES ('change-old-sensor', 'moisture_sensor', $1, $3, 1, 2, 1, 1, 3),
        ('change-other-sensor', 'moisture_sensor', $2, $4, 1, 2, 2, 1, 3),
        ('change-new-sensor', 'moisture_sensor', $2, NULL, 1, 2, 3, 1, 3),
        ('change-duplicate', 'moisture_sensor', $2, NULL, 1, 2, 3, 1, 3),
        ('change-sensorless-sensor', 'moisture_sensor', $2, NULL, 1, 2, 4, 1, 3)
      RETURNING id, name`, [oldBoard, newBoard, plant("change-plant"), plant("change-other")]);
    const sensor = (name: string): string => sensors.rows.find((row) => row.name === name).id;
    const equipment = await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, relay)
      VALUES ('change-valve', 'valve', $1, $2, 1, 3, 1),
        ('change-pump', 'water_pump', $1, NULL, 1, 3, 2) RETURNING id, name`,
      [newBoard, plant("change-plant")]);
    const equipmentId = (name: string): string => equipment.rows.find((row) => row.name === name).id;
    await pool.query("UPDATE plants SET pot_size = 2, plant_type = 3 WHERE id = $1", [plant("change-plant")]);
    await pool.query("INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1, $2)",
      [plant("change-plant"), equipmentId("change-pump")]);
    await pool.query(`INSERT INTO plant_moisture (device, plant, sensor_id, value, watering_attempt, device_time, plant_id)
      VALUES ('sensor-change-old', 1, $1, 2, 0, 1, $2)`, [sensor("change-old-sensor"), plant("change-plant")]);
    const cache = new BoardConfigurationCache(pool, null, () => {}, true);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [
        { name: "sensor-change-old", boardId: oldBoard, boardType: "plant",
          port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 },
        { name: "sensor-change-new", boardId: newBoard, boardType: "plant",
          port: `sim://127.0.0.1:${simulator.boards[1].port}`, baudRate: 1000000 },
      ],
      loadConfiguration: async (id) => cache.get(id),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      {
        removePlant: (name, boardId, number, plantId) => collector.removePlant(name, boardId, number, plantId),
        addPlant: (name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup) =>
          collector.addPlant(name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup),
      });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('sensor-change-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const role = (await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL")).rows[0]?.id ??
        (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const change = (plantId: string, sensorId: string) => app.inject({
        method: "PUT", url: `/internal/plants/${plantId}/sensor`, headers, payload: { sensorId },
      });
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot().map((board) => board.initialization))
        .toEqual(["initialized", "initialized"]));
      expect((await app.inject({ method: "PUT", url: `/internal/plants/${plant("change-plant")}/sensor`,
        payload: { sensorId: sensor("change-new-sensor") } })).statusCode).toBe(401);
      expect((await change(plant("change-plant"), "0")).statusCode).toBe(400);
      expect((await change(plant("change-plant"), sensor("change-old-sensor"))).json())
        .toMatchObject({ status: "unchanged", persisted: true });
      expect((await change(plant("change-plant"), sensor("change-other-sensor"))).statusCode).toBe(409);
      expect((await change(plant("change-plant"), sensor("change-new-sensor"))).statusCode).toBe(409);
      await pool.query("UPDATE devices SET port = 9 WHERE id = $1", [sensor("change-duplicate")]);
      const changed = await change(plant("change-plant"), sensor("change-new-sensor"));
      expect(changed.statusCode).toBe(200);
      expect(changed.json()).toMatchObject({ status: "confirmed", persisted: true,
        previousSensor: "confirmed", sensor: "confirmed" });
      expect((await pool.query(`SELECT id, assigned_plant_id FROM devices WHERE id = ANY($1::bigint[]) ORDER BY id`,
        [[sensor("change-old-sensor"), sensor("change-new-sensor")]])).rows).toEqual([
        { id: sensor("change-old-sensor"), assigned_plant_id: null },
        { id: sensor("change-new-sensor"), assigned_plant_id: plant("change-plant") },
      ]);
      expect((await pool.query("SELECT board_id, device, plant FROM plants WHERE id = $1", [plant("change-plant")])).rows)
        .toEqual([{ board_id: newBoard, device: "sensor-change-new", plant: 2 }]);
      expect((await pool.query("SELECT plant_id, sensor_id FROM plant_moisture WHERE plant_id = $1", [plant("change-plant")])).rows)
        .toEqual([{ plant_id: plant("change-plant"), sensor_id: sensor("change-old-sensor") }]);
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`rd;p;${sensor("change-old-sensor")}`);
      expect(simulator.boards[1].commandHistory().commands.slice(-4).map((entry) => entry.line))
        .toEqual([`ap;${sensor("change-new-sensor")};1;2;3;1;3;40;70`, `pe;${sensor("change-new-sensor")};0`,
          `up;${sensor("change-new-sensor")};w;${equipmentId("change-pump")}`,
          `pv;${sensor("change-new-sensor")};2;3;3;1;${equipmentId("change-valve")}`]);
      const added = await change(plant("change-sensorless"), sensor("change-sensorless-sensor"));
      expect(added.statusCode).toBe(502);
      expect(added.json()).toMatchObject({ status: "partial_failure", persisted: true,
        previousSensor: "unconfigured", sensor: "confirmed", wateringSyncPending: true });
      expect((await pool.query("SELECT watering_enabled, watering_sync_pending FROM plants WHERE id = $1",
        [plant("change-sensorless")])).rows).toEqual([{ watering_enabled: true, watering_sync_pending: true }]);
      const sameBoard = await change(plant("change-plant"), sensor("change-duplicate"));
      expect(sameBoard.statusCode).toBe(200);
      expect(simulator.boards[1].commandHistory().commands.slice(-5).map((entry) => entry.line))
        .toEqual([`rd;p;${sensor("change-new-sensor")}`,
          `ap;${sensor("change-duplicate")};1;2;9;1;3;40;70`, `pe;${sensor("change-duplicate")};0`,
          `up;${sensor("change-duplicate")};w;${equipmentId("change-pump")}`,
          `pv;${sensor("change-duplicate")};2;3;3;1;${equipmentId("change-valve")}`]);
      await collector.stop();
      const offline = await change(plant("change-plant"), sensor("change-old-sensor"));
      expect(offline.statusCode).toBe(502);
      expect(offline.json()).toMatchObject({ status: "partial_failure", persisted: true,
        previousSensor: "unconfirmed", sensor: "unconfirmed" });
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [sensor("change-old-sensor")])).rows)
        .toEqual([{ assigned_plant_id: plant("change-plant") }]);
    }
    finally
    {
      await app.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("releases a plant sensor while preserving the plant and reporting board failures", async () =>
  {
    const simulator = new Simulator([{ name: "plant-sensor-board", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('plant-sensor-board', 'plant', 'plant-sensor-port', 1000000),
        ('plant-sensor-other', 'plant', 'plant-sensor-other-port', 1000000) RETURNING id, name`);
    const board: string = boards.rows.find((row) => row.name === "plant-sensor-board").id;
    const otherBoard: string = boards.rows.find((row) => row.name === "plant-sensor-other").id;
    const plants = await pool.query(`INSERT INTO plants (name, device, plant, board_id, moisture_low, moisture_high, watering_enabled)
      VALUES ('sensor-first', 'plant-sensor-board', 1, $1, 40, 70, true),
        ('sensor-second', 'plant-sensor-board', 2, $1, 30, 60, false) RETURNING id, name`, [board]);
    const first: string = plants.rows.find((row) => row.name === "sensor-first").id;
    const second: string = plants.rows.find((row) => row.name === "sensor-second").id;
    const sensors = await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, port, calibration_low, calibration_high)
      VALUES ('sensor-first', 'moisture_sensor', $1, $2, 1, 2, 3, 1, 3),
        ('sensor-second', 'moisture_sensor', $1, $3, 1, 2, 4, 1, 3) RETURNING id, name`, [board, first, second]);
    const firstSensor: string = sensors.rows.find((row) => row.name === "sensor-first").id;
    const secondSensor: string = sensors.rows.find((row) => row.name === "sensor-second").id;
    await pool.query(`INSERT INTO plant_moisture
      (device, plant, sensor_id, value, watering_attempt, device_time, plant_id)
      VALUES ('plant-sensor-board', 1, $1, 2, 0, 1, $2)`, [firstSensor, first]);
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "plant-sensor-board", boardId: board, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { removePlant: (name, boardId, number, plantId) => collector.removePlant(name, boardId, number, plantId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('sensor-removal-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const role = (await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL")).rows[0]?.id ??
        (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const remove = (id: string) => app.inject({ method: "DELETE", url: `/internal/plants/${id}/sensor`, headers });
      const publish = vi.spyOn(app.topicHub, "publish");
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect((await app.inject({ method: "DELETE", url: `/internal/plants/${first}/sensor` })).statusCode).toBe(401);
      expect((await remove("0")).statusCode).toBe(400);
      expect((await remove("9223372036854775807")).statusCode).toBe(404);
      await pool.query("UPDATE devices SET board_id = $2 WHERE id = $1", [firstSensor, otherBoard]);
      expect((await remove(first)).statusCode).toBe(409);
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [firstSensor])).rows)
        .toEqual([{ assigned_plant_id: first }]);
      await pool.query("UPDATE devices SET board_id = $2 WHERE id = $1", [firstSensor, board]);
      await pool.query(`ALTER TABLE devices ADD CONSTRAINT sensor_removal_test_reject
        CHECK (name <> 'sensor-first' OR assigned_plant_id IS NOT NULL) NOT VALID`);
      try
      {
        const before = simulator.boards[0].commandHistory().commands.length;
        const rejected = await remove(first);
        expect(rejected.statusCode).toBe(503);
        expect(rejected.json()).toMatchObject({ status: "partial_failure", persisted: null });
        expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [firstSensor])).rows)
          .toEqual([{ assigned_plant_id: first }]);
        expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      }
      finally { await pool.query("ALTER TABLE devices DROP CONSTRAINT sensor_removal_test_reject"); }
      const removed = await remove(first);
      expect(removed.json()).toEqual({ id: first, status: "confirmed", persisted: true, sensorId: null });
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`rd;p;${firstSensor}`);
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [firstSensor])).rows)
        .toEqual([{ assigned_plant_id: null }]);
      expect((await pool.query(`SELECT deleted_at, moisture_low, moisture_high, watering_enabled, watering_sync_pending
        FROM plants WHERE id = $1`, [first])).rows)
        .toEqual([{ deleted_at: null, moisture_low: 40, moisture_high: 70, watering_enabled: true, watering_sync_pending: true }]);
      expect((await pool.query("SELECT plant_id, sensor_id FROM plant_moisture WHERE plant_id = $1", [first])).rows)
        .toEqual([{ plant_id: first, sensor_id: firstSensor }]);
      expect((await cache.get(board)).moistureIdentities).not.toContainEqual({ plant: Number(firstSensor), plantId: first });
      expect(publish).toHaveBeenCalledWith(["plant", `plant/${first}`, "dashboard"], first);
      expect((await remove(first)).json()).toMatchObject({ status: "unconfigured", persisted: true });
      await collector.stop();
      const failed = await remove(second);
      expect(failed.statusCode).toBe(502);
      expect(failed.json()).toMatchObject({ status: "partial_failure", persisted: true, sensorId: null });
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [secondSensor])).rows)
        .toEqual([{ assigned_plant_id: null }]);
    }
    finally
    {
      await app.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("soft-deletes a plant, releases its sensor, and waits for board removal", async () =>
  {
    const simulator = new Simulator([{ name: "plant-remove-board", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('plant-remove-board', 'plant', 'plant-remove-port', 1000000) RETURNING id`)).rows[0].id;
    const plant: string = (await pool.query(`INSERT INTO plants (name, device, plant, board_id, moisture_low, moisture_high)
      VALUES ('plant-remove', 'plant-remove-board', 1, $1, 40, 70) RETURNING id`, [board])).rows[0].id;
    const sensor: string = (await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, port, calibration_low, calibration_high)
      VALUES ('plant-remove-sensor', 'moisture_sensor', $1, $2, 1, 2, 3, 1, 3) RETURNING id`, [board, plant])).rows[0].id;
    await pool.query(`INSERT INTO plant_moisture
      (device, plant, sensor_id, value, watering_attempt, device_time, plant_id)
      VALUES ('plant-remove-board', 1, $1, 42, 0, 123, $2)`, [sensor, plant]);
    const alert: string = (await pool.query(`INSERT INTO alerts (kind, category, message, plant_id)
      VALUES ('alarm', 'plants', 'Plant is out of range', $1) RETURNING id`, [plant])).rows[0].id;
    await pool.query(`INSERT INTO alarms (name, measurement, plant_id, low_value, high_value, enabled)
      VALUES ('plant-remove-alarm', 'moisture', $1, 20, 80, true)`, [plant]);
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "plant-remove-board", boardId: board, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      {
        removePlant: (name, boardId, number, plantId) => collector.removePlant(name, boardId, number, plantId),
        addPlant: (name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup) =>
          collector.addPlant(name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup),
      });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-remove-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const role = (await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL")).rows[0]?.id ??
        (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const publish = vi.spyOn(app.topicHub, "publish");
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      const injected = await fetch(`http://127.0.0.1:${simulator.port}/boards/plant-remove-board/action`, {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "send", line: `P007;${Number(sensor)}` }),
      });
      expect(injected.status).toBe(200);
      await vi.waitFor(() => expect(collector.snapshot()[0]?.errors).toHaveLength(1));
      const response = await app.inject({ method: "DELETE", url: `/internal/plants/${plant}`, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ id: plant, status: "deleted", persisted: true, parser: "confirmed" });
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`rd;p;${Number(sensor)}`);
      expect(collector.snapshot()[0]?.errors).toEqual([]);
      await expect(collector.removePlant("plant-remove-board", board, 1, plant))
        .rejects.toMatchObject({ code: "unavailable" });
      expect((await pool.query("SELECT deleted_at IS NOT NULL AS deleted FROM plants WHERE id = $1", [plant])).rows)
        .toEqual([{ deleted: true }]);
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [sensor])).rows)
        .toEqual([{ assigned_plant_id: null }]);
      expect((await pool.query("SELECT plant_id, value FROM plant_moisture WHERE sensor_id = $1", [sensor])).rows)
        .toEqual([{ plant_id: plant, value: 42 }]);
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE id = $1", [alert])).rows)
        .toEqual([{ closing_reason: "plant_deleted" }]);
      await expect(checkReadingAlarms(pool, { measurement: "moisture", resource: "plant", id: plant })).resolves.toBe(false);
      expect(publish).toHaveBeenCalledWith(["plant", "dashboard", "alert"]);
      expect(publish).toHaveBeenCalledWith([`plant/${plant}`], plant);
      expect((await app.inject({ method: "DELETE", url: `/internal/plants/${plant}`, headers })).statusCode).toBe(404);
      const restore = (payload: unknown) => app.inject({
        method: "POST", url: `/internal/plants/${plant}/restore`, headers, payload,
      });
      expect((await app.inject({
        method: "POST", url: `/internal/plants/${plant}/restore`, payload: { sensorId: null },
      })).statusCode).toBe(401);
      expect((await restore({})).statusCode).toBe(400);
      expect((await restore({ sensorId: "0" })).statusCode).toBe(400);
      const replacement: string = (await pool.query(`INSERT INTO plants (name, device, plant, board_id)
        VALUES ('plant-remove-replacement', 'plant-remove-board', 1, $1) RETURNING id`, [board])).rows[0].id;
      const commandsBeforeRestore = simulator.boards[0].commandHistory().commands.length;
      const restored = await restore({ sensorId: null });
      expect(restored.statusCode).toBe(200);
      expect(restored.json()).toEqual({ id: plant, status: "restored", persisted: true, sensorId: null });
      expect((await pool.query(`SELECT deleted_at, moisture_low, moisture_high FROM plants WHERE id = $1`, [plant])).rows)
        .toEqual([{ deleted_at: null, moisture_low: 40, moisture_high: 70 }]);
      expect((await pool.query("SELECT plant FROM plants WHERE id = $1", [plant])).rows).toEqual([{ plant: 2 }]);
      expect((await pool.query("SELECT plant_id, value FROM plant_moisture WHERE sensor_id = $1", [sensor])).rows)
        .toEqual([{ plant_id: plant, value: 42 }]);
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [sensor])).rows)
        .toEqual([{ assigned_plant_id: null }]);
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(commandsBeforeRestore);
      expect((await restore({ sensorId: null })).statusCode).toBe(404);
      expect((await app.inject({ method: "DELETE", url: `/internal/plants/${plant}`, headers })).statusCode).toBe(200);
      await pool.query("UPDATE plants SET deleted_at = NULL WHERE id = $1", [replacement]);
      await pool.query("UPDATE devices SET assigned_plant_id = $1 WHERE id = $2", [replacement, sensor]);
      expect((await restore({ sensorId: sensor })).statusCode).toBe(409);
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [sensor])).rows)
        .toEqual([{ assigned_plant_id: replacement }]);
      await pool.query("UPDATE devices SET assigned_plant_id = NULL WHERE id = $1", [sensor]);
      const selected = await restore({ sensorId: sensor });
      expect(selected.statusCode).toBe(200);
      expect(selected.json()).toMatchObject({ status: "restored", persisted: true, sensorId: sensor, parser: "confirmed" });
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [sensor])).rows)
        .toEqual([{ assigned_plant_id: plant }]);
      expect((await pool.query("SELECT plant FROM plants WHERE id = $1", [plant])).rows).toEqual([{ plant: 2 }]);
      expect(simulator.boards[0].commandHistory().commands.slice(-2).map((entry) => entry.line))
        .toEqual([`ap;${sensor};1;2;3;1;3;40;70`, `pe;${sensor};0`]);
      expect((await app.inject({ method: "DELETE", url: `/internal/plants/${plant}`, headers })).statusCode).toBe(200);
      await collector.stop();
      const failedRestore = await restore({ sensorId: sensor });
      expect(failedRestore.statusCode).toBe(502);
      expect(failedRestore.json()).toMatchObject({ status: "partial_failure", persisted: true, sensorId: sensor });
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [sensor])).rows)
        .toEqual([{ assigned_plant_id: plant }]);
    }
    finally
    {
      await app.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("restores only one plant when two requests select a sensor on another board", async () =>
  {
    const simulator = new Simulator([{ name: "restore-target-board", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('restore-original-board', 'plant', 'restore-original-port', 1000000),
        ('restore-target-board', 'plant', 'restore-target-port', 1000000) RETURNING id, name`);
    const original: string = boards.rows.find((row) => row.name === "restore-original-board").id;
    const target: string = boards.rows.find((row) => row.name === "restore-target-board").id;
    const plants = await pool.query(`INSERT INTO plants
      (name, device, plant, board_id, moisture_low, moisture_high, watering_enabled, deleted_at)
      VALUES ('restore-first', 'restore-original-board', 1, $1, 40, 70, true, now()),
        ('restore-second', 'restore-original-board', 2, $1, 40, 70, true, now()) RETURNING id`, [original]);
    const sensor: string = (await pool.query(`INSERT INTO devices
      (name, device_type, board_id, serial_bus, expander_board, port, calibration_low, calibration_high)
      VALUES ('restore-target-sensor', 'moisture_sensor', $1, 1, 2, 3, 1, 3) RETURNING id`, [target])).rows[0].id;
    const equipment = await pool.query(`INSERT INTO devices
      (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, relay)
      VALUES ('restore-pump', 'water_pump', $1, NULL, 1, 3, 1),
        ('restore-valve-first', 'valve', $1, $2, 1, 3, 2),
        ('restore-valve-second', 'valve', $1, $3, 1, 3, 3) RETURNING id, name`,
      [target, plants.rows[0].id, plants.rows[1].id]);
    const equipmentId = (name: string): string => equipment.rows.find((row) => row.name === name).id;
    await pool.query("UPDATE plants SET pot_size = 2, plant_type = 3 WHERE id = ANY($1::bigint[])",
      [plants.rows.map((plant) => plant.id)]);
    await pool.query(`INSERT INTO plant_water_pumps (plant_id, pump_device_id)
      SELECT id, $2::bigint FROM plants WHERE id = ANY($1::bigint[])`,
      [plants.rows.map((plant) => plant.id), equipmentId("restore-pump")]);
    await pool.query(`INSERT INTO plant_moisture (device, plant, sensor_id, value, watering_attempt, device_time, plant_id)
      VALUES ('restore-original-board', 1, $1, 2, 0, 1, $2)`, [sensor, plants.rows[0].id]);
    const cache = new BoardConfigurationCache(pool, null, () => {}, true);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "restore-target-board", boardId: target, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(target),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { addPlant: (name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup) =>
        collector.addPlant(name, boardId, number, plantId, bus, expander, port, dry, wet, low, high, setup) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('sensor-restore-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const role = (await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL")).rows[0]?.id ??
        (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      await pool.query("UPDATE devices SET calibration_high = calibration_low WHERE id = $1", [sensor]);
      expect((await app.inject({ method: "POST", url: `/internal/plants/${plants.rows[0].id}/restore`,
        headers, payload: { sensorId: sensor } })).statusCode).toBe(409);
      await pool.query("UPDATE devices SET calibration_high = 3 WHERE id = $1", [sensor]);
      const results = await Promise.all(plants.rows.map((plant) => app.inject({
        method: "POST", url: `/internal/plants/${plant.id}/restore`, headers, payload: { sensorId: sensor },
      })));
      expect(results.map((result) => result.statusCode).sort()).toEqual([409, 502]);
      const restored = results.find((result) => result.statusCode === 502);
      expect(restored?.json()).toMatchObject({ status: "partial_failure", persisted: true, parser: "confirmed", wateringSyncPending: true });
      const winner = restored?.json().id;
      expect(winner).toBeDefined();
      expect((await pool.query(`SELECT p.id, p.device, p.board_id, p.watering_enabled, p.watering_sync_pending
        FROM plants p WHERE p.id = $1 AND p.deleted_at IS NULL`, [winner])).rows).toEqual([{
        id: winner, device: "restore-target-board", board_id: target, watering_enabled: true, watering_sync_pending: true,
      }]);
      expect((await pool.query("SELECT assigned_plant_id FROM devices WHERE id = $1", [sensor])).rows)
        .toEqual([{ assigned_plant_id: winner }]);
      expect((await pool.query("SELECT plant_id FROM plant_moisture WHERE device = 'restore-original-board'")).rows)
        .toEqual([{ plant_id: plants.rows[0].id }]);
      const winnerValve = winner === plants.rows[0].id ? "restore-valve-first" : "restore-valve-second";
      const winnerRelay = winner === plants.rows[0].id ? 2 : 3;
      expect(simulator.boards[0].commandHistory().commands.slice(-4).map((entry) => entry.line))
        .toEqual([`ap;${sensor};1;2;3;1;3;40;70`, `pe;${sensor};0`,
          `up;${sensor};w;${equipmentId("restore-pump")}`, `pv;${sensor};2;3;3;${winnerRelay};${equipmentId(winnerValve)}`]);
      const loser: string = plants.rows.find((plant) => plant.id !== winner).id;
      const secondSensor: string = (await pool.query(`INSERT INTO devices
        (name, device_type, board_id, serial_bus, expander_board, port, calibration_low, calibration_high)
        VALUES ('restore-second-sensor', 'moisture_sensor', $1, 1, 2, 4, 1, 3) RETURNING id`, [target])).rows[0].id;
      await pool.query("UPDATE devices SET enabled = false WHERE assigned_plant_id = $1 AND device_type = 'valve'", [loser]);
      await pool.query("UPDATE plants SET watering_enabled = false WHERE id = $1", [loser]);
      const withValve = await app.inject({ method: "POST", url: `/internal/plants/${loser}/restore`,
        headers, payload: { sensorId: secondSensor } });
      expect(withValve.statusCode).toBe(502);
      expect(withValve.json()).toMatchObject({ status: "partial_failure", persisted: true,
        parser: "confirmed", wateringSyncPending: false });
    }
    finally
    {
      await app.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("tests environmental sensors through the real parser and simulator", async () =>
  {
    const simulator = new Simulator([{ name: "device-test-environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    let parserBoardId = "";
    let sensorIds: { climate: string; light: string; zone: string } | null = null;
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfigs: async () => [{ name: "device-test-environment", boardId: parserBoardId, boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => {
        if(!sensorIds) throw new Error("Missing test sensor IDs");
        return { boardId: parserBoardId, boardType: "environment", notices: [], zoneIdentities: [], moistureIdentities: [],
          commands: [`az;${sensorIds.zone}\n`, `ah;${sensorIds.climate};d;${sensorIds.zone};1;1;1\n`,
            `al;${sensorIds.light};${sensorIds.zone};1;1;2;4;4\n`],
          plannedDay: "2026-01-02", staleSchedule: false };
      },
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { test: (board, command, boardId) => collector.test(board, command, boardId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('sensor-parser-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('device-test-environment', 'environment', 'device-test-environment-port', 1000000) RETURNING id`)).rows[0].id;
      parserBoardId = board;
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('device-test-zone', $1, 1) RETURNING id`, [board])).rows[0].id;
      const devices = await pool.query(`INSERT INTO devices (name, device_type, board_id, assigned_zone_id, device_number)
        VALUES ('device-test-climate', 'humidity_temperature_sensor', $1, $2, 71),
          ('device-test-light', 'luminosity_sensor', $1, $2, 72),
          ('device-test-missing', 'humidity_temperature_sensor', $1, $2, 73) RETURNING id, name`, [board, zone]);
      const id = (name: string) => devices.rows.find((row) => row.name === name).id;
      sensorIds = { climate: id("device-test-climate"), light: id("device-test-light"), zone };
      await pool.query("UPDATE devices SET serial_bus = 1, expander_board = 1, port = 1 WHERE id = ANY($1::bigint[])",
        [devices.rows.map((row) => row.id)]);
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      for(const [name, measurement, kind, value, prefix] of [
        ["device-test-climate", "temperature", "temperature", 72, "st"],
        ["device-test-climate", "humidity", "humidity", 55, "sh"],
        ["device-test-light", "luminosity", "light", 500, "sl"],
      ] as const)
      {
        const deviceId = id(name);
        const result = await app.inject({
          method: "POST", url: `/internal/admin/devices/${deviceId}/test`, headers, payload: { measurement },
        });
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({ status: "reply", message: { kind, sensor: Number(deviceId), value } });
        expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`${prefix};${deviceId}`);
      }
      const missing = await app.inject({
        method: "POST", url: `/internal/admin/devices/${id("device-test-missing")}/test`,
        headers, payload: { measurement: "temperature" },
      });
      expect(missing.statusCode).toBe(422);
      expect(missing.json()).toMatchObject({
        status: "boardError", message: { code: "E013", targetId: Number(id("device-test-missing")) },
      });
      parserBoardId = "9223372036854775807";
      await collector.sync();
      await vi.waitFor(() => expect(collector.snapshot()[0]).toMatchObject({
        boardId: parserBoardId, initialization: "initialized",
      }));
      const before = simulator.boards[0].commandHistory().commands.length;
      const mismatch = await app.inject({
        method: "POST", url: `/internal/admin/devices/${id("device-test-climate")}/test`,
        headers, payload: { measurement: "temperature" },
      });
      expect(mismatch.statusCode).toBe(409);
      expect(mismatch.json().error.code).toBe("board-unavailable");
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("reads window automatic flags from the matching initialized board", async () =>
  {
    const simulator = new Simulator([{ name: "window-state-test", type: "window", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('window-state-test', 'window', 'window-state-test-port', 1000000) RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO window_boards (board_id, return_to_automatic) VALUES ($1, false)", [board]);
    let parserBoardId = board;
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfigs: async () => [{ name: "window-state-test", boardId: parserBoardId, boardType: "window",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => ({ boardId: parserBoardId, boardType: "window",
        notices: [], zoneIdentities: [], moistureIdentities: [],
        commands: ["am;f;o;1\n", "am;s;c;1\n"], plannedDay: "2026-01-02", staleSchedule: false }),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { test: (name, command, boardId) => collector.test(name, command, boardId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('window-state-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('window-state-environment', 'environment', 'window-state-environment-port', 1000000)`);
      const publish = vi.spyOn(app.topicHub, "publish");
      try
      {
        await publishParserEvent(pool, app.topicHub, { id: randomUUID(), type: "connection",
          record: { device: "window-state-test", path: "window-state-test-port", event: "disconnected", at: new Date() } }, true);
        expect(publish).toHaveBeenCalledWith(["environment"]);
        publish.mockClear();
        await publishParserEvent(pool, app.topicHub, { id: randomUUID(), type: "connection",
          record: { device: "window-state-environment", path: "window-state-environment-port",
            event: "connected", at: new Date() } }, true);
        expect(publish).toHaveBeenCalledWith(["environment"]);
        publish.mockClear();
        await publishParserEvent(pool, app.topicHub, { id: randomUUID(), type: "connection",
          record: { device: "window-state-test", path: "window-state-test-port", event: "connected", at: new Date() } }, false);
        expect(publish).not.toHaveBeenCalledWith(["environment"]);
        publish.mockClear();
        await publishParserEvent(pool, app.topicHub, { id: randomUUID(), type: "status",
          record: { device: "window-state-test", component: "initialization", state: "initialized",
            message: null, notices: [], at: new Date().toISOString() } }, false);
        expect(publish).toHaveBeenCalledWith(["environment"]);
      }
      finally { publish.mockRestore(); }
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const read = (id: string, payload?: object) => app.inject({
        method: "POST", url: `/internal/windows/${id}/read-automatic`, headers, ...(payload ? { payload } : {}),
      });
      expect((await app.inject({ method: "POST", url: `/internal/windows/${board}/read-automatic` })).statusCode).toBe(401);
      expect((await read("0")).statusCode).toBe(400);
      expect((await read(board, { extra: true })).statusCode).toBe(400);
      expect((await read("9223372036854775807")).statusCode).toBe(404);
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      const readConfig = async () => (await app.inject({ method: "GET", url: "/internal/environment/config", headers })).json();
      const liveConfig = await readConfig();
      expect(liveConfig.diagnosticsState).toBe("available");
      expect(liveConfig.windows.find((item: { boardId: string }) => item.boardId === board)).toMatchObject({
        connectionState: "connected", initializationState: "initialized", parserMaintenanceDisabled: false,
        lastReported: { live: null },
      });
      const offlineFetch = vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("Parser unavailable"));
      try
      {
        const unavailable = await readConfig();
        expect(unavailable.diagnosticsState).toBe("unavailable");
        expect(unavailable.windows.find((item: { boardId: string }) => item.boardId === board))
          .toMatchObject({ connectionState: null, initializationState: null });
      }
      finally { offlineFetch.mockRestore(); }
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [board]);
      expect((await read(board)).statusCode).toBe(409);
      await pool.query("UPDATE boards SET maintenance_disabled = false WHERE id = $1", [board]);
      const result = await read(board);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ status: "reply", message: { kind: "windowAutomatic",
        frontOpen: true, frontClose: false, sideOpen: false, sideClose: true, topOpen: false, topClose: false } });
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe("sa");
      const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response(
        JSON.stringify({ status: "reply", message: { kind: "windowAutomatic", frontOpen: true } }),
        { status: 200, headers: { "content-type": "application/json" } },
      ));
      try { expect((await read(board)).statusCode).toBe(503); }
      finally { fetchMock.mockRestore(); }
      parserBoardId = "9223372036854775807";
      await collector.sync();
      await vi.waitFor(() => expect(collector.snapshot()[0]).toMatchObject({
        boardId: parserBoardId, initialization: "initialized",
      }));
      expect((await readConfig()).windows.find((item: { boardId: string }) => item.boardId === board))
        .toMatchObject({ connectionState: null, initializationState: null, parserMaintenanceDisabled: null });
      const before = simulator.boards[0].commandHistory().commands.length;
      expect((await read(board)).statusCode).toBe(409);
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("claims a schedule transition once without overwriting later manual changes", async () =>
  {
    const pool = createPool({ ...settings, database });
    try
    {
      const environment = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('claim-environment', 'environment', 'claim-environment-port', 1000000) RETURNING id`)).rows[0].id;
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('claim-zone', $1, 3) RETURNING id`, [environment])).rows[0].id;
      const zoneProtocolId = Number(zone);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('claim-window', 'window', 'claim-window-port', 1000000) RETURNING id`)).rows[0].id;
      const now = new Date();
      const dayStart = (now.getUTCHours() * 60 + now.getUTCMinutes() + 1438) % 1440;
      const temperature = { zone: zoneProtocolId, zoneId: zone, dayStart, nightStart: (dayStart + 720) % 1440 };
      const observedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const transition = latestTemperatureTransition(temperature, observedAt, now);
      if(!transition) throw new Error("Missing test transition");
      const earlier = new Date(transition.getTime() - 60000);
      const later = new Date(transition.getTime() + 30000);
      const generation = randomUUID();
      const event = randomUUID();
      await pool.query("INSERT INTO parser_notification_receipts (event_id, payload) VALUES ($1, '{}')", [event]);
      await pool.query(`INSERT INTO parser_schedule_observations
        (event_id, board_id, component, observed_at, temperatures, generation, current_temperatures)
        VALUES ($1, $2, 'initialization', $3, $4, $5, $4)`,
      [event, environment, observedAt, JSON.stringify([temperature]), generation]);
      await pool.query(`INSERT INTO window_boards (board_id, zone_id, return_to_automatic, updated_at)
        VALUES ($1, $2, true, $3)`, [board, zone, earlier]);
      await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, updated_at)
        VALUES ($1, 'front', false, false, $2), ($1, 'side', false, false, $3),
          ($1, 'top', true, true, $2)`, [board, earlier, later]);
      const schedule = { board: "claim-environment", boardId: environment, generation, observedAt, temperatures: [temperature] };
      expect(await claimWindowAutomaticTransitions(pool, board, schedule, temperature, transition)).toEqual(["front"]);
      expect(await claimWindowAutomaticTransitions(pool, board, schedule, temperature, transition)).toEqual([]);
      expect((await pool.query(`SELECT position, automatic_open, automatic_close FROM window_settings
        WHERE board_id = $1 ORDER BY position`, [board])).rows).toEqual([
        { position: "front", automatic_open: true, automatic_close: true },
        { position: "side", automatic_open: false, automatic_close: false },
        { position: "top", automatic_open: true, automatic_close: true },
      ]);
      expect((await pool.query(`SELECT position, status, previous_automatic_open, previous_automatic_close
        FROM window_automatic_transitions WHERE board_id = $1`, [board])).rows).toEqual([
        { position: "front", status: "pending", previous_automatic_open: false, previous_automatic_close: false },
      ]);
      expect(await rejectWindowAutomaticGuard(pool, board, "front", transition)).toBe("guard_rejected");
      expect(await claimWindowAutomaticTransitions(pool, board, schedule, temperature, transition)).toEqual(["front"]);
      expect(await finishWindowAutomaticTransition(pool, board, "front", transition, "deferred")).toBe(true);
      expect(await reserveDeferredWindowTransition(pool, board, "front", transition)).toBe("retrying");
      expect(await finishWindowAutomaticTransition(pool, board, "front", transition, "deferred")).toBe(true);
      expect(await reserveDeferredWindowTransition(pool, board, "front", transition)).toBe("retrying");
      expect(await finishWindowAutomaticTransition(pool, board, "front", transition, "confirmed")).toBe(true);
      expect((await pool.query(`SELECT closing_reason FROM alerts WHERE board_id = $1`, [board])).rows)
        .toEqual([{ closing_reason: "confirmed" }]);
      await pool.query(`UPDATE window_automatic_transitions SET status = 'pending'
        WHERE board_id = $1 AND position = 'front'`, [board]);
      await pool.query(`UPDATE window_settings SET automatic_open = false, automatic_close = false,
        updated_at = clock_timestamp() + interval '1 second' WHERE board_id = $1 AND position = 'front'`, [board]);
      expect(await rejectWindowAutomaticGuard(pool, board, "front", transition)).toBe("superseded");
      expect(await claimWindowAutomaticTransitions(pool, board, schedule, temperature, transition)).toEqual([]);
      expect((await pool.query(`SELECT automatic_open, automatic_close FROM window_settings
        WHERE board_id = $1 AND position = 'front'`, [board])).rows)
        .toEqual([{ automatic_open: false, automatic_close: false }]);
      await pool.query(`UPDATE window_automatic_transitions SET status = 'pending'
        WHERE board_id = $1 AND position = 'front'`, [board]);
      expect(await finishWindowAutomaticTransition(pool, board, "front", transition, "unconfirmed")).toBe(true);
      expect(await finishWindowAutomaticTransition(pool, board, "front", transition, "unconfirmed")).toBe(false);
      expect((await pool.query(`SELECT kind, category FROM alerts WHERE board_id = $1 AND closed_at IS NULL`, [board])).rows)
        .toEqual([{ kind: "window_automatic", category: "windows" }]);
      await pool.query(`UPDATE window_automatic_transitions SET status = 'pending'
        WHERE board_id = $1 AND position = 'front'`, [board]);
      expect(await recoverUncertainWindowTransitions(pool)).toBe(1);
      expect(await recoverUncertainWindowTransitions(pool)).toBe(0);
      expect((await pool.query(`SELECT status FROM window_automatic_transitions WHERE board_id = $1`, [board])).rows)
        .toEqual([{ status: "unconfirmed" }]);
    }
    finally
    {
      await pool.query(`UPDATE boards SET deleted_at = now()
        WHERE name IN ('claim-environment', 'claim-window')`);
      await pool.end();
    }
  });

  it("retries only known pre-write failures and confirms a deferred window transition", async () =>
  {
    const pool = createPool({ ...settings, database });
    const topics = new TopicHub(pool, () => {});
    const errors: unknown[] = [];
    const cache = new BoardConfigurationCache(pool, null, (_board, error) => { errors.push(error); });
    const secret = "parser-secret-for-window-scheduler".padEnd(32, "p");
    const snapshot: ParserSnapshot = { controllerState: "connected", boards: [] };
    const windowMode = vi.fn()
      .mockRejectedValueOnce(new ParserApiRequestError("schedule-guard-rejected", "Schedule changed"))
      .mockRejectedValueOnce(new ParserApiRequestError("unavailable", "Window disconnected"))
      .mockResolvedValue({ status: "confirmed", message: { kind: "windowAutomatic", frontOpen: true, frontClose: true,
        sideOpen: false, sideClose: false, topOpen: false, topClose: false } });
    const parser = createDiagnosticsServer(secret, () => snapshot, { windowMode });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const monitor = new WindowAutomaticMonitor(pool, cache, topics,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret }, (error) => { errors.push(error); });
    try
    {
      const environment = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('monitor-environment', 'environment', 'monitor-environment-port', 1000000) RETURNING id`)).rows[0].id;
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('monitor-zone', $1, 3) RETURNING id`, [environment])).rows[0].id;
      const zoneProtocolId = Number(zone);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('monitor-window', 'window', 'monitor-window-port', 1000000) RETURNING id`)).rows[0].id;
      const now = new Date();
      const dayStart = (now.getUTCHours() * 60 + now.getUTCMinutes() + 1438) % 1440;
      const temperature = { zone: zoneProtocolId, zoneId: zone, dayStart, nightStart: (dayStart + 720) % 1440 };
      const observedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const transition = latestTemperatureTransition(temperature, observedAt, now);
      if(!transition) throw new Error("Missing test transition");
      const earlier = new Date(transition.getTime() - 60000);
      const generation = randomUUID();
      const event = randomUUID();
      await pool.query("INSERT INTO parser_notification_receipts (event_id, payload) VALUES ($1, '{}')", [event]);
      await pool.query(`INSERT INTO parser_schedule_observations
        (event_id, board_id, component, observed_at, temperatures, generation, current_temperatures)
        VALUES ($1, $2, 'initialization', $3, $4, $5, $4)`,
      [event, environment, observedAt, JSON.stringify([temperature]), generation]);
      await pool.query(`INSERT INTO window_boards (board_id, zone_id, return_to_automatic, updated_at)
        VALUES ($1, $2, true, $3)`, [board, zone, earlier]);
      await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close,
        open_temperature, close_temperature, updated_at) VALUES ($1, 'front', false, false, 80, 70, $2)`, [board, earlier]);
      snapshot.boards.push(
        { device: "monitor-environment", boardId: environment, path: "environment", status: "connected",
          initialization: "initialized", scheduleGeneration: generation, wasConnected: true,
          maintenanceDisabled: false, readings: [], errors: [] },
        { device: "monitor-window", boardId: board, path: "window", status: "connected",
          initialization: "initialized", wasConnected: true, maintenanceDisabled: false, readings: [], errors: [] },
      );
      await monitor.runOnce();
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [board])).rows)
        .toEqual([{ status: "guard_rejected" }]);
      expect((await pool.query("SELECT automatic_open FROM window_settings WHERE board_id = $1", [board])).rows)
        .toEqual([{ automatic_open: false }]);
      await monitor.runOnce();
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [board])).rows)
        .toEqual([{ status: "deferred" }]);
      await monitor.runOnce();
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [board])).rows)
        .toEqual([{ status: "confirmed" }]);
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE board_id = $1", [board])).rows)
        .toEqual([{ closing_reason: "confirmed" }]);
      expect(windowMode).toHaveBeenCalledTimes(3);
      expect(windowMode).toHaveBeenLastCalledWith("monitor-window", board, "f", true,
        { board: "monitor-environment", boardId: environment, generation });
      await monitor.runOnce();
      expect(windowMode).toHaveBeenCalledTimes(3);
      expect(errors).toHaveLength(0);
      const clock = vi.spyOn(Date, "now").mockReturnValue(now.getTime());
      try
      {
        snapshot.boards[0].scheduleGeneration = null;
        await monitor.runOnce();
        expect((await pool.query(`SELECT id FROM alerts WHERE window_schedule_board_id = $1 AND closed_at IS NULL`, [board])).rows)
          .toEqual([]);
        clock.mockReturnValue(now.getTime() + 30000);
        await monitor.runOnce();
        expect((await pool.query(`SELECT category FROM alerts WHERE window_schedule_board_id = $1 AND closed_at IS NULL`, [board])).rows)
          .toEqual([{ category: "windows" }]);
      }
      finally { clock.mockRestore(); }
      snapshot.boards[0].scheduleGeneration = generation;
      await monitor.runOnce();
      expect((await pool.query(`SELECT closing_reason FROM alerts WHERE window_schedule_board_id = $1`, [board])).rows)
        .toEqual([{ closing_reason: "schedule_available" }]);
      const addWindow = async (name: string): Promise<string> => {
        const id = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
          VALUES ($1, 'window', $2, 1000000) RETURNING id`, [name, `${name}-port`])).rows[0].id;
        await pool.query(`INSERT INTO window_boards (board_id, zone_id, return_to_automatic, updated_at)
          VALUES ($1, $2, true, $3)`, [id, zone, earlier]);
        await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close,
          open_temperature, close_temperature, updated_at) VALUES ($1, 'front', false, false, 80, 70, $2)`, [id, earlier]);
        snapshot.boards.push({ device: name, boardId: id, path: name, status: "connected",
          initialization: "initialized", wasConnected: true, maintenanceDisabled: false, readings: [], errors: [] });
        return id;
      };
      const uncertain = await addWindow("monitor-uncertain");
      windowMode.mockResolvedValueOnce({ status: "unconfirmed", written: 1, writeUncertain: true, reason: "operation_failed" });
      await monitor.runOnce();
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [uncertain])).rows)
        .toEqual([{ status: "unconfirmed" }]);
      await monitor.runOnce();
      expect(windowMode).toHaveBeenCalledTimes(4);
      const laterManual = await addWindow("monitor-manual");
      windowMode.mockRejectedValueOnce(new ParserApiRequestError("unavailable", "Window disconnected"));
      await monitor.runOnce();
      await pool.query(`UPDATE window_settings SET automatic_open = false, automatic_close = false,
        updated_at = clock_timestamp() + interval '1 second' WHERE board_id = $1`, [laterManual]);
      const manualBoard = snapshot.boards.find((item) => item.boardId === laterManual);
      if(!manualBoard) throw new Error("Missing test window board");
      manualBoard.status = "disconnected";
      await monitor.runOnce();
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [laterManual])).rows)
        .toEqual([{ status: "superseded" }]);
      expect((await pool.query("SELECT automatic_open FROM window_settings WHERE board_id = $1", [laterManual])).rows)
        .toEqual([{ automatic_open: false }]);
      expect(windowMode).toHaveBeenCalledTimes(5);
      const interrupted = await addWindow("monitor-interrupted");
      const live = { board: "monitor-environment", boardId: environment, generation, observedAt, temperatures: [temperature] };
      expect(await claimWindowAutomaticTransitions(pool, interrupted, live, temperature, transition)).toEqual(["front"]);
      expect(await recoverUncertainWindowTransitions(pool, [interrupted])).toBe(0);
      await monitor.runOnce();
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [interrupted])).rows)
        .toEqual([{ status: "unconfirmed" }]);
      expect(windowMode).toHaveBeenCalledTimes(5);
      const rollbackUnknown = await addWindow("monitor-rollback-unknown");
      windowMode.mockRejectedValueOnce(new ParserApiRequestError("schedule-guard-rejected", "Schedule changed"));
      const originalQuery = pool.query.bind(pool);
      let faultInjected = false;
      const querySpy = vi.spyOn(pool, "query").mockImplementation((...args) => {
        const result = originalQuery(...args);
        if(!faultInjected && typeof args[0] === "string" &&
          args[0].includes("UPDATE window_settings ws SET automatic_open = a.previous_automatic_open"))
        {
          faultInjected = true;
          return result.then(() => { throw new Error("Rollback response lost"); });
        }
        return result;
      });
      try { await monitor.runOnce(); }
      finally { querySpy.mockRestore(); }
      expect(faultInjected).toBe(true);
      expect((await cache.get(rollbackUnknown)).commands).toContain("am;f;o;0\n");
      await pool.query("UPDATE window_boards SET return_to_automatic = false, updated_at = now() WHERE board_id = $1",
        [rollbackUnknown]);
      const slow = await addWindow("monitor-slow");
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      windowMode.mockImplementationOnce(async () => {
        await gate;
        return { status: "confirmed", message: { kind: "windowAutomatic", frontOpen: true, frontClose: true,
          sideOpen: false, sideClose: false, topOpen: false, topClose: false } };
      });
      try
      {
        await monitor.runOnce(false);
        await vi.waitFor(() => expect(windowMode).toHaveBeenCalledTimes(7));
        const fast = await addWindow("monitor-fast");
        await monitor.runOnce();
        expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [slow])).rows)
          .toEqual([{ status: "pending" }]);
        expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [fast])).rows)
          .toEqual([{ status: "confirmed" }]);
        expect(windowMode).toHaveBeenCalledTimes(8);
      }
      finally { release(); }
      await vi.waitFor(async () => expect((await pool.query(
        "SELECT status FROM window_automatic_transitions WHERE board_id = $1", [slow])).rows).toEqual([{ status: "confirmed" }]));
    }
    finally
    {
      await monitor.close();
      topics.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await pool.query(`UPDATE boards SET deleted_at = now()
        WHERE name IN ('monitor-environment', 'monitor-window', 'monitor-uncertain', 'monitor-manual', 'monitor-interrupted',
          'monitor-rollback-unknown', 'monitor-slow', 'monitor-fast')`);
      await pool.end();
    }
  });

  it("catches up a due transition after a simulated window board reconnects", async () =>
  {
    const pool = createPool({ ...settings, database });
    const topics = new TopicHub(pool, () => {});
    const simulator = new Simulator([
      { name: "scheduler-sim-environment", type: "environment", port: 0 },
      { name: "scheduler-sim-window", type: "window", port: 0 },
    ], 0, 100000);
    await simulator.start();
    const secret = "scheduler-simulator-parser-secret".padEnd(32, "p");
    const errors: unknown[] = [];
    let collector: Collector | undefined;
    let parser: ReturnType<typeof createDiagnosticsServer> | undefined;
    let monitor: WindowAutomaticMonitor | undefined;
    try
    {
      const environment = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('scheduler-sim-environment', 'environment', 'scheduler-sim-environment-port', 1000000) RETURNING id`)).rows[0].id;
      const zone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('scheduler-sim-zone', $1, 3) RETURNING id`, [environment])).rows[0].id;
      const zoneProtocolId = Number(zone);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('scheduler-sim-window', 'window', 'scheduler-sim-window-port', 1000000) RETURNING id`)).rows[0].id;
      const now = new Date();
      const dayStart = (now.getUTCHours() * 60 + now.getUTCMinutes() + 1438) % 1440;
      const temperature = { zone: zoneProtocolId, zoneId: zone, dayStart, nightStart: (dayStart + 720) % 1440 };
      const observedAt = new Date(now.getTime() - 24 * 60 * 60 * 1000);
      const transition = latestTemperatureTransition(temperature, observedAt, now);
      if(!transition) throw new Error("Missing simulator transition");
      const earlier = new Date(transition.getTime() - 60000);
      await pool.query(`INSERT INTO window_boards (board_id, zone_id, return_to_automatic, updated_at)
        VALUES ($1, $2, true, $3)`, [board, zone, earlier]);
      await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close,
        open_temperature, close_temperature, updated_at) VALUES ($1, 'front', false, false, 80, 70, $2)`, [board, earlier]);
      const plannedDay = utcDay(now);
      const command = `Tt;${zoneProtocolId};${Math.floor(dayStart / 60)};${dayStart % 60};${Math.floor(temperature.nightStart / 60)};${temperature.nightStart % 60}\n`;
      collector = new Collector({
        simulatorEnabled: true, discoveryIntervalMs: 100000,
        configs: [
          { name: "scheduler-sim-environment", boardId: environment, boardType: "environment",
            port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 },
          { name: "scheduler-sim-window", boardId: board, boardType: "window",
            port: `sim://127.0.0.1:${simulator.boards[1].port}`, baudRate: 1000000 },
        ],
        loadConfiguration: async (id, type) => ({
          boardId: id, boardType: type, plannedDay, staleSchedule: false, notices: [], moistureIdentities: [],
          zoneIdentities: type === "environment" ? [{ zone: zoneProtocolId, zoneId: zone }] : [],
          commands: type === "environment" ? [`az;${zoneProtocolId}\n`, command] :
            [`sz;${zoneProtocolId}\n`, "st;f;80;70\n", "am;f;o;0\n", "am;f;c;0\n"],
        }),
      });
      await collector.start();
      await vi.waitFor(() => expect(collector?.snapshot().map((item) => item.initialization))
        .toEqual(["initialized", "initialized"]));
      const generation = collector.snapshot()[0].scheduleGeneration;
      if(!generation) throw new Error("Missing simulator schedule generation");
      const event = randomUUID();
      await pool.query("INSERT INTO parser_notification_receipts (event_id, payload) VALUES ($1, '{}')", [event]);
      await pool.query(`INSERT INTO parser_schedule_observations
        (event_id, board_id, component, observed_at, temperatures, generation, current_temperatures)
        VALUES ($1, $2, 'initialization', $3, $4, $5, $4)`,
      [event, environment, observedAt, JSON.stringify([temperature]), generation]);
      const activeCollector = collector;
      parser = createDiagnosticsServer(secret, () => ({ boards: activeCollector.snapshot(), controllerState: "connected" }),
        { windowMode: (name, id, position, automatic, guard) => activeCollector.windowMode(name, id, position, automatic, guard) });
      parser.listen(0, "127.0.0.1");
      await once(parser, "listening");
      const address = parser.address();
      if(!address || typeof address === "string") throw new Error("Expected TCP address");
      const cache = new BoardConfigurationCache(pool, null, (_board, error) => { errors.push(error); });
      monitor = new WindowAutomaticMonitor(pool, cache, topics,
        { url: new URL(`http://127.0.0.1:${address.port}`), secret }, (error) => { errors.push(error); });
      const beforeDisconnect = simulator.boards[1].commandHistory().commands.length;
      simulator.boards[1].disconnect();
      await vi.waitFor(() => expect(collector?.snapshot().find((item) => item.boardId === board)?.status).toBe("disconnected"));
      await monitor.runOnce();
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [board])).rows)
        .toEqual([{ status: "deferred" }]);
      expect(simulator.boards[1].commandHistory().commands).toHaveLength(beforeDisconnect);
      await collector.sync();
      await vi.waitFor(() => expect(collector?.snapshot().find((item) => item.boardId === board))
        .toMatchObject({ status: "connected", initialization: "initialized" }));
      const beforeRetry = simulator.boards[1].commandHistory().commands.length;
      await monitor.runOnce();
      expect(simulator.boards[1].commandHistory().commands.slice(beforeRetry).map((entry) => entry.line))
        .toEqual(["am;f;o;1", "am;f;c;1", "sa"]);
      expect((await pool.query("SELECT status FROM window_automatic_transitions WHERE board_id = $1", [board])).rows)
        .toEqual([{ status: "confirmed" }]);
      expect(errors).toEqual([]);
    }
    finally
    {
      await monitor?.close();
      if(parser)
      {
        parser.closeAllConnections();
        await new Promise<void>((resolve, reject) => parser?.close((error) => error ? reject(error) : resolve()));
      }
      await collector?.stop();
      await simulator.stop();
      topics.close();
      await pool.query(`UPDATE boards SET deleted_at = now()
        WHERE name IN ('scheduler-sim-environment', 'scheduler-sim-window')`);
      await pool.end();
    }
  }, 30000);

  it("saves window mode before applying and confirming it on the initialized board", async () =>
  {
    const simulator = new Simulator([{ name: "window-mode-test", type: "window", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const environment: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('window-mode-environment', 'environment', 'window-mode-environment-port', 1000000) RETURNING id`)).rows[0].id;
    const zone: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
      VALUES ('window-mode-zone', $1, 1) RETURNING id`, [environment])).rows[0].id;
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('window-mode-test', 'window', 'window-mode-test-port', 1000000) RETURNING id`)).rows[0].id;
    await pool.query("INSERT INTO window_boards (board_id, zone_id, return_to_automatic) VALUES ($1, $2, false)", [board, zone]);
    await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature)
      VALUES ($1, 'front', true, true, 80, 70), ($1, 'side', true, true, 80, 70), ($1, 'top', true, true, 80, 70)`, [board]);
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "window-mode-test", boardId: board, boardType: "window",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    const windowMode = vi.fn(async (name: string, boardId: string, position: "f" | "s" | "t", automatic: boolean) => {
      expect((await pool.query(`SELECT automatic_open, automatic_close FROM window_settings
        WHERE board_id = $1 AND position = 'front'`, [board])).rows[0])
        .toEqual({ automatic_open: automatic, automatic_close: automatic });
      return collector.windowMode(name, boardId, position, automatic);
    });
    const windowMove = vi.fn((name: string, boardId: string, position: "f" | "s" | "t", action: "o" | "c" | "s") =>
      collector.windowMove(name, boardId, position, action));
    const command = vi.fn(async (name: string, line: string, boardId?: string) => {
      expect((await pool.query(`SELECT open_temperature, close_temperature FROM window_settings
        WHERE board_id = $1 AND position = 'front'`, [board])).rows[0])
        .toEqual({ open_temperature: 82.1, close_temperature: 71.1 });
      await collector.command(name, line, boardId);
    });
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { windowMode, windowMove, command });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('window-mode-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const setMode = (payload: object) => app.inject({ method: "POST",
        url: `/internal/windows/${board}/mode`, headers, payload });
      const move = (payload: object) => app.inject({ method: "POST",
        url: `/internal/windows/${board}/move`, headers, payload });
      const temperatures = (payload: object) => app.inject({ method: "POST",
        url: `/internal/windows/${board}/temperatures`, headers, payload });
      const allModes = (payload: object) => app.inject({ method: "POST",
        url: "/internal/windows/mode-all", headers, payload });
      const returnAutomatic = (payload: object) => app.inject({ method: "POST",
        url: `/internal/windows/${board}/return-to-automatic`, headers, payload });
      expect((await app.inject({ method: "POST", url: `/internal/windows/${board}/mode`,
        payload: { position: "front", automatic: false } })).statusCode).toBe(401);
      expect((await app.inject({ method: "POST", url: `/internal/windows/${board}/return-to-automatic`,
        payload: { enabled: true } })).statusCode).toBe(401);
      expect((await setMode({ position: "front", automatic: "false" })).statusCode).toBe(400);
      expect((await setMode({ position: "unknown", automatic: false })).statusCode).toBe(400);
      expect((await move({ position: "front", action: "invalid" })).statusCode).toBe(400);
      expect((await allModes({ automatic: true, extra: true })).statusCode).toBe(400);
      expect((await returnAutomatic({ enabled: 1 })).statusCode).toBe(400);
      expect((await app.inject({ method: "POST", url: "/internal/windows/9223372036854775807/return-to-automatic",
        headers, payload: { enabled: true } })).statusCode).toBe(404);
      expect((await returnAutomatic({ enabled: true })).json())
        .toEqual({ status: "saved", enabled: true, scheduling: "unavailable" });
      expect((await pool.query("SELECT return_to_automatic FROM window_boards WHERE board_id = $1", [board])).rows[0])
        .toEqual({ return_to_automatic: true });
      expect((await returnAutomatic({ enabled: false })).json())
        .toEqual({ status: "saved", enabled: false, scheduling: "unavailable" });
      const runningPool = createPool({ ...settings, database });
      const runningCache = new BoardConfigurationCache(runningPool, null, () => {});
      const runningApp = await createServer(runningPool, secret, runningPool,
        { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, runningPool, runningCache, null, null, true);
      try
      {
        expect((await runningApp.inject({ method: "POST", url: `/internal/windows/${board}/return-to-automatic`,
          headers, payload: { enabled: false } })).json())
          .toEqual({ status: "saved", enabled: false, scheduling: "running" });
      }
      finally { await runningApp.close(); }
      expect(windowMode).not.toHaveBeenCalled();
      expect((await temperatures({ position: "front", openTemperature: 70, closeTemperature: 70 })).statusCode).toBe(400);
      expect((await temperatures({ position: "front", openTemperature: 70.0000001, closeTemperature: 70 })).statusCode).toBe(400);
      expect((await temperatures({ position: "front", openTemperature: 1e100, closeTemperature: 70 })).statusCode).toBe(400);
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      const tempResult = await temperatures({ position: "front", openTemperature: 82.1, closeTemperature: 71.1 });
      expect(tempResult.statusCode).toBe(200);
      expect(tempResult.json()).toEqual({ status: "written", persisted: true });
      expect(command).toHaveBeenCalledWith("window-mode-test", "st;f;82.1;71.1", board);
      expect((await cache.get(board)).commands).toContain("st;f;82.1;71.1\n");
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line)
        .toBe("st;f;82.1;71.1"));
      command.mockRejectedValueOnce(new Error("serial unavailable"));
      const temperatureFailure = await temperatures({ position: "front", openTemperature: 83, closeTemperature: 72 });
      expect(temperatureFailure.statusCode).toBe(502);
      expect(temperatureFailure.json()).toMatchObject({ status: "partial_failure", persisted: true, error: { code: "parser" } });
      expect((await cache.get(board)).commands).toContain("st;f;83;72\n");
      const before = simulator.boards[0].commandHistory().commands.length;
      const result = await setMode({ position: "front", automatic: false });
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ status: "confirmed", persisted: true,
        message: { frontOpen: false, frontClose: false } });
      expect(simulator.boards[0].commandHistory().commands.slice(before).map((entry) => entry.line))
        .toEqual(["am;f;o;0", "am;f;c;0", "sa"]);
      expect((await cache.get(board)).commands).toEqual(expect.arrayContaining(["am;f;o;0\n", "am;f;c;0\n"]));
      for(const [action, command] of [["open", "o"], ["close", "c"], ["stop", "s"]] as const)
      {
        const beforeMove = simulator.boards[0].commandHistory().commands.length;
        const moved = await move({ position: "front", action });
        expect(moved.statusCode).toBe(200);
        expect(moved.json()).toMatchObject({ status: "accepted", persisted: true,
          message: { frontOpen: false, frontClose: false } });
        expect(simulator.boards[0].commandHistory().commands.slice(beforeMove).map((entry) => entry.line))
          .toEqual(["am;f;o;0", "am;f;c;0", "sa", `cw;f;${command}`]);
      }
      const allConfirmed = await allModes({ automatic: true });
      expect(allConfirmed.statusCode).toBe(200);
      expect(allConfirmed.json()).toMatchObject({ status: "confirmed", results: [
        { boardId: board, position: "front", statusCode: 200, result: { status: "confirmed", persisted: true } },
        { boardId: board, position: "side", statusCode: 200, result: { status: "confirmed", persisted: true } },
        { boardId: board, position: "top", statusCode: 200, result: { status: "confirmed", persisted: true } },
      ] });
      const disabledBoard: string = (await pool.query(`INSERT INTO boards
        (name, board_type, port_path, baud_rate, maintenance_disabled)
        VALUES ('window-mode-disabled', 'window', 'window-mode-disabled-port', 1000000, true) RETURNING id`)).rows[0].id;
      await pool.query("INSERT INTO window_boards (board_id, zone_id, return_to_automatic) VALUES ($1, $2, false)",
        [disabledBoard, zone]);
      await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature)
        VALUES ($1, 'front', true, true, 80, 70)`, [disabledBoard]);
      windowMode.mockResolvedValueOnce({ status: "unconfirmed", written: 2, writeUncertain: false, reason: "mismatch" });
      const allPartial = await allModes({ automatic: false });
      expect(allPartial.statusCode).toBe(207);
      expect(allPartial.json()).toMatchObject({ status: "partial_failure", results: [
        { boardId: board, position: "front", statusCode: 502, result: { status: "partial_failure", persisted: true } },
        { boardId: board, position: "side", statusCode: 200, result: { status: "confirmed", persisted: true } },
        { boardId: board, position: "top", statusCode: 200, result: { status: "confirmed", persisted: true } },
        { boardId: disabledBoard, position: "front", statusCode: 409, result: { error: { code: "board-unavailable" } } },
      ] });
      expect((await pool.query(`SELECT position, automatic_open, automatic_close FROM window_settings
        WHERE board_id = $1 ORDER BY position`, [board])).rows)
        .toEqual(["front", "side", "top"].map((position) => ({ position, automatic_open: false, automatic_close: false })));
      expect((await pool.query("SELECT automatic_open, automatic_close FROM window_settings WHERE board_id = $1", [disabledBoard])).rows)
        .toEqual([{ automatic_open: true, automatic_close: true }]);
      windowMove.mockResolvedValueOnce({ status: "unconfirmed", phase: "mode",
        mode: { status: "unconfirmed", written: 2, writeUncertain: false, reason: "mismatch" } });
      const failedMove = await move({ position: "front", action: "open" });
      expect(failedMove.statusCode).toBe(502);
      expect(failedMove.json()).toMatchObject({ status: "partial_failure", persisted: true,
        confirmation: { status: "unconfirmed", phase: "mode", mode: { reason: "mismatch" } } });
      windowMove.mockResolvedValueOnce({ status: "unconfirmed", phase: "movement", writeUncertain: false });
      const uncertainMove = await move({ position: "front", action: "close" });
      expect(uncertainMove.statusCode).toBe(502);
      expect(uncertainMove.json()).toMatchObject({ status: "partial_failure", persisted: true,
        confirmation: { status: "unconfirmed", phase: "movement", writeUncertain: false },
        error: { message: expect.stringContaining("do not retry automatically") } });
      windowMode.mockResolvedValueOnce({ status: "unconfirmed", written: 1, writeUncertain: true, reason: "operation_failed" });
      const unconfirmed = await setMode({ position: "front", automatic: true });
      expect(unconfirmed.statusCode).toBe(502);
      expect(unconfirmed.json()).toMatchObject({ status: "partial_failure", persisted: true,
        confirmation: { status: "unconfirmed", written: 1, writeUncertain: true, reason: "operation_failed" } });
      windowMode.mockClear();
      await pool.query("UPDATE window_settings SET open_temperature = NULL WHERE board_id = $1 AND position = 'top'", [board]);
      const refreshFailed = await setMode({ position: "front", automatic: false });
      expect(refreshFailed.statusCode).toBe(502);
      expect(refreshFailed.json()).toMatchObject({ status: "partial_failure", persisted: true,
        error: { code: "configuration" } });
      expect(windowMode).not.toHaveBeenCalled();
      await expect(cache.get(board)).rejects.toThrow("Missing open or close temperature");
      await pool.query("UPDATE window_settings SET open_temperature = 80 WHERE board_id = $1 AND position = 'top'", [board]);
      await collector.stop();
      const disconnected = await setMode({ position: "front", automatic: true });
      expect(disconnected.statusCode).toBe(502);
      expect(disconnected.json()).toMatchObject({ status: "partial_failure", persisted: true, error: { code: "parser" } });
      expect((await pool.query("SELECT automatic_open, automatic_close FROM window_settings WHERE board_id = $1 AND position = 'front'",
        [board])).rows[0]).toEqual({ automatic_open: true, automatic_close: true });
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("manages zones and registered equipment through committed board configurations", async () =>
  {
    const simulator = new Simulator([
      { name: "zone-management", type: "environment", port: 0 },
      { name: "zone-window", type: "window", port: 0 },
    ], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('zone-management', 'environment', 'zone-management-port', 1000000) RETURNING id`)).rows[0].id;
    const devices = await pool.query(`INSERT INTO devices
      (name, device_type, board_id, serial_bus, expander_board, port, relay, sensor_model)
      VALUES ('zone-fan', 'fan', $1, 1, 2, NULL, 1, NULL),
        ('zone-temperature', 'humidity_temperature_sensor', $1, 1, 2, 3, NULL, 'dht22'),
        ('zone-light', 'light', $1, 1, 2, NULL, 2, NULL),
        ('zone-conflict', 'fan', $1, 1, 2, NULL, 2, NULL) RETURNING id, name`, [board]);
    const device = (name: string): string => devices.rows.find((row) => row.name === name).id;
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "zone-management", boardId: board, boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    let windowCollector: Collector | undefined;
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { resync: (name, boardId) => collector.reinitialize(name, boardId),
        command: (name, command, boardId, zoneId) => {
          if(name === "zone-management") return collector.command(name, command, boardId, zoneId);
          if(!windowCollector) throw new Error("Window collector is unavailable");
          return windowCollector.command(name, command, boardId, zoneId);
        } });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('zone-management-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const role = (await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL")).rows[0]?.id ??
        (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const payload = {
        name: "Zone", boardId: board, deviceIds: [device("zone-fan"), device("zone-temperature")],
        settings: [
          { target: "cooling", dayOn: 85, dayOff: 80, nightOn: 80, nightOff: 75 },
          { target: "heating", dayOn: 60, dayOff: 65, nightOn: 55, nightOff: 60, stage2Differential: 5, stage2DelaySeconds: 30 },
          { target: "humidity", day: 50, night: 60 }, { target: "lightThreshold", value: 100 },
          { target: "lightInterval", milliseconds: 30000 }, { target: "climateInterval", milliseconds: 30000 },
        ],
        schedules: ["temperature", "humidity", "light"].map((type) =>
          ({ type, mode: "manual", dayStart: "07:00", nightStart: "20:00" })),
      };
      const create = (body: object) => app.inject({ method: "POST", url: "/internal/zones", headers, payload: body });
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect((await app.inject({ method: "POST", url: "/internal/zones", payload })).statusCode).toBe(401);
      expect((await create({ ...payload, settings: payload.settings.slice(1) })).statusCode).toBe(400);
      expect((await create({ ...payload, deviceIds: [device("zone-light")] })).statusCode).toBe(409);
      const heater: string = (await pool.query(`INSERT INTO devices
        (name, device_type, board_id, serial_bus, expander_board, relay,
          heater_stage_count, stage2_serial_bus, stage2_expander_board, stage2_relay)
        VALUES ('zone-two-stage', 'heater', $1, 1, 2, 4, 2, 1, 2, 5) RETURNING id`, [board])).rows[0].id;
      await pool.query(`INSERT INTO devices (name, device_type, board_id, serial_bus, expander_board, relay)
        VALUES ('zone-heater-conflict', 'fan', $1, 1, 2, 5)`, [board]);
      expect((await create({ ...payload, deviceIds: [heater] })).statusCode).toBe(409);
      expect((await create({ ...payload, deviceIds: [], schedules: payload.schedules.map((schedule) =>
        ({ type: schedule.type, mode: "automatic" })) })).statusCode).toBe(409);
      expect((await pool.query("SELECT id FROM zones WHERE name = 'Zone'")).rowCount).toBe(0);
      await pool.query("ALTER TABLE zones ADD CONSTRAINT zone_management_test_reject CHECK (name <> 'will-fail') NOT VALID");
      try
      {
        const before = simulator.boards[0].commandHistory().commands.length;
        const rejected = await create({ ...payload, name: "will-fail" });
        expect(rejected.statusCode).toBe(503);
        expect(rejected.json()).toMatchObject({ status: "partial_failure", persisted: null });
        expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
        expect((await pool.query("SELECT assigned_zone_id FROM devices WHERE id = $1", [device("zone-fan")])).rows)
          .toEqual([{ assigned_zone_id: null }]);
      }
      finally { await pool.query("ALTER TABLE zones DROP CONSTRAINT zone_management_test_reject"); }
      const created = await create(payload);
      expect(created.statusCode).toBe(201);
      const zone: string = created.json().id;
      expect(created.json()).toMatchObject({ status: "accepted", persisted: true, parser: "reinitializing" });
      await vi.waitFor(() => {
        expect(collector.snapshot()[0]?.initialization).toBe("initialized");
        const commands = simulator.boards[0].commandHistory().commands.map((item) => item.line);
        expect(commands).toContain(`az;${zone}`);
        expect(commands).toContain(`aF;${device("zone-fan")};${zone};1;2;1`);
        expect(commands).toContain(`ah;${device("zone-temperature")};d;${zone};1;2;3`);
        expect(commands).toContain(`ec;${zone};0`);
      }, { timeout: 10000 });
      expect((await pool.query("SELECT assigned_zone_id FROM devices WHERE id = $1", [device("zone-fan")])).rows)
        .toEqual([{ assigned_zone_id: zone }]);
      const automatic = await app.inject({ method: "POST", url: `/internal/zones/${zone}/automatic`,
        headers, payload: { target: "cooling", enabled: true } });
      expect(automatic.json()).toMatchObject({ status: "written", persisted: true });
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`ec;${zone};1`));
      await pool.query("UPDATE devices SET relay = 3 WHERE id = $1", [device("zone-conflict")]);
      const assign = await app.inject({ method: "PUT", url: `/internal/zones/${zone}/devices/${device("zone-light")}`, headers });
      expect(assign.statusCode).toBe(202);
      await vi.waitFor(() => {
        expect(collector.snapshot()[0]?.initialization).toBe("initialized");
        expect(simulator.boards[0].commandHistory().commands.map((item) => item.line))
          .toContain(`aL;${device("zone-light")};${zone};1;2;2`);
      }, { timeout: 10000 });
      const beforeRelease = simulator.boards[0].commandHistory().commands.length;
      const release = await app.inject({ method: "DELETE", url: `/internal/zones/${zone}/devices/${device("zone-fan")}`, headers });
      expect(release.statusCode).toBe(202);
      await vi.waitFor(() => {
        expect(collector.snapshot()[0]?.initialization).toBe("initialized");
        const commands = simulator.boards[0].commandHistory().commands.slice(beforeRelease).map((item) => item.line);
        expect(commands).toContain("dn");
        expect(commands).not.toContain(`aF;${device("zone-fan")};${zone};1;2;1`);
      }, { timeout: 10000 });
      expect((await pool.query("SELECT assigned_zone_id FROM devices WHERE id = $1", [device("zone-fan")])).rows)
        .toEqual([{ assigned_zone_id: null }]);
      const alert: string = (await pool.query(`INSERT INTO alerts (kind, message, zone_id)
        VALUES ('zone-test', 'zone-test', $1) RETURNING id`, [zone])).rows[0].id;
      const replacementResult = await create({ ...payload, name: "replacement", deviceIds: [] });
      expect(replacementResult.statusCode).toBe(201);
      const replacement: string = replacementResult.json().id;
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"), { timeout: 10000 });
      const windowBoard: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('zone-window', 'window', 'zone-window-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query("INSERT INTO window_boards (board_id, zone_id, return_to_automatic) VALUES ($1, $2, false)",
        [windowBoard, zone]);
      await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature)
        VALUES ($1, 'front', false, false, 80, 70)`, [windowBoard]);
      windowCollector = new Collector({
        simulatorEnabled: true, discoveryIntervalMs: 100000,
        configs: [{ name: "zone-window", boardId: windowBoard, boardType: "window",
          port: `sim://127.0.0.1:${simulator.boards[1].port}`, baudRate: 1000000 }],
        loadConfiguration: async () => cache.get(windowBoard),
      });
      await windowCollector.start();
      await vi.waitFor(() => expect(windowCollector?.snapshot()[0]?.initialization).toBe("initialized"));
      expect((await app.inject({ method: "DELETE", url: `/internal/zones/${zone}`, headers })).statusCode).toBe(409);
      const windowChange = await app.inject({ method: "PUT", url: `/internal/windows/boards/${windowBoard}/zone`,
        headers, payload: { zoneId: replacement } });
      expect(windowChange.json()).toMatchObject({ status: "written", persisted: true, zoneId: replacement });
      await vi.waitFor(() => expect(simulator.boards[1].commandHistory().commands.at(-1)?.line).toBe(`sz;${replacement}`));
      expect((await app.inject({ method: "PUT", url: `/internal/windows/boards/${windowBoard}/zone`,
        headers, payload: { zoneId: "999999999" } })).statusCode).toBe(409);
      const beforeDelete = simulator.boards[0].commandHistory().commands.length;
      const removed = await app.inject({ method: "DELETE", url: `/internal/zones/${zone}`, headers });
      expect(removed.statusCode).toBe(202);
      await vi.waitFor(() => {
        expect(collector.snapshot()[0]?.initialization).toBe("initialized");
        const commands = simulator.boards[0].commandHistory().commands.slice(beforeDelete).map((item) => item.line);
        expect(commands).toContain("dn");
        expect(commands).not.toContain(`az;${zone}`);
      }, { timeout: 10000 });
      expect((await pool.query("SELECT deleted_at IS NOT NULL AS deleted FROM zones WHERE id = $1", [zone])).rows)
        .toEqual([{ deleted: true }]);
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE id = $1", [alert])).rows)
        .toEqual([{ closing_reason: "zone_removed" }]);
      expect((await pool.query("SELECT assigned_zone_id FROM devices WHERE id = $1", [device("zone-light")])).rows)
        .toEqual([{ assigned_zone_id: null }]);
      const competing = await Promise.all([
        create({ ...payload, name: "competing-one", deviceIds: [device("zone-conflict")] }),
        create({ ...payload, name: "competing-two", deviceIds: [device("zone-conflict")] }),
      ]);
      expect(competing.map((result) => result.statusCode).sort()).toEqual([201, 409]);
      const remaining: string = competing.find((result) => result.statusCode === 201)?.json().id;
      expect(remaining).toBeDefined();
      await windowCollector.stop();
      const offlineWindow = await app.inject({ method: "PUT", url: `/internal/windows/boards/${windowBoard}/zone`,
        headers, payload: { zoneId: remaining } });
      expect(offlineWindow.json()).toMatchObject({ status: "partial_failure", persisted: true, zoneId: remaining });
      await collector.stop();
      await pool.query("UPDATE window_boards SET zone_id = $2 WHERE board_id = $1", [windowBoard, replacement]);
      const offline = await app.inject({ method: "DELETE", url: `/internal/zones/${remaining}`, headers });
      expect(offline.statusCode).toBe(502);
      expect(offline.json()).toMatchObject({ status: "partial_failure", persisted: true });
      const detached: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('detached-zone', NULL, 1) RETURNING id`)).rows[0].id;
      const detachedDevice: string = (await pool.query(`INSERT INTO devices (name, device_type, assigned_zone_id)
        VALUES ('detached-fan', 'fan', $1) RETURNING id`, [detached])).rows[0].id;
      const detachedRemoval = await app.inject({ method: "DELETE", url: `/internal/zones/${detached}`, headers });
      expect(detachedRemoval.json()).toMatchObject({ status: "unconfigured", persisted: true });
      expect((await pool.query("SELECT assigned_zone_id FROM devices WHERE id = $1", [detachedDevice])).rows)
        .toEqual([{ assigned_zone_id: null }]);
    }
    finally
    {
      await app.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await windowCollector?.stop();
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("sends manual zone controls only to the matching active board", async () =>
  {
    const simulator = new Simulator([{ name: "zone-control-board", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('zone-control-board', 'environment', 'zone-control-port', 1000000) RETURNING id`)).rows[0].id;
    let configuredZone = "";
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "zone-control-board", boardId: board, boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => ({ boardId: board, boardType: "environment", notices: [],
        zoneIdentities: [{ zone: Number(configuredZone), zoneId: configuredZone }], moistureIdentities: [],
        commands: [`az;${Number(configuredZone)}\n`], plannedDay: "2026-01-02", staleSchedule: false }),
    });
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { command: (name, command, boardId, zoneId) => collector.command(name, command, boardId, zoneId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('zone-control-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const zone: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('zone-control-zone', $1, 7) RETURNING id`, [board])).rows[0].id;
      configuredZone = zone;
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const send = (payload: object, id = zone) => app.inject({
        method: "POST", url: `/internal/zones/${id}/control`, headers, payload,
      });
      expect((await app.inject({ method: "POST", url: `/internal/zones/${zone}/control`,
        payload: { target: "cooling", enabled: true } })).statusCode).toBe(401);
      const initialCount = simulator.boards[0].commandHistory().commands.length;
      for(const invalid of [{ target: "cooling", enabled: 1 }, { target: "heating", stage: 3 },
        { target: "humidity", enabled: false, extra: true }, { target: "lighting", enabled: true }])
        expect((await send(invalid)).statusCode).toBe(400);
      expect((await send({ target: "heating", stage: 1 }, "0")).statusCode).toBe(400);
      expect((await send({ target: "heating", stage: 1 }, "9223372036854775807")).statusCode).toBe(404);
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await send({ target: "heating", stage: 1 })).statusCode).toBe(403);
      await pool.query("UPDATE app_users SET enabled = true WHERE id = $1", [user]);
      const unavailable = vi.spyOn(pool, "query").mockRejectedValue(Object.assign(new Error("offline"), { code: "ECONNREFUSED" }));
      expect((await send({ target: "heating", stage: 1 })).statusCode).toBe(503);
      unavailable.mockRestore();
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(initialCount);
      const zoneProtocolId = Number(zone);
      for(const [payload, line] of [
        [{ target: "cooling", enabled: true }, `cC;${zoneProtocolId};1`],
        [{ target: "cooling", enabled: false }, `cC;${zoneProtocolId};0`],
        [{ target: "heating", stage: 2 }, `cH;${zoneProtocolId};2`],
        [{ target: "heating", stage: 1 }, `cH;${zoneProtocolId};1`],
        [{ target: "heating", stage: 0 }, `cH;${zoneProtocolId};0`],
        [{ target: "humidity", enabled: true }, `cM;${zoneProtocolId};1`],
      ] as const)
      {
        expect((await send(payload)).json()).toEqual({ status: "written" });
        await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(line));
      }
      const count = simulator.boards[0].commandHistory().commands.length;
      await pool.query("UPDATE zones SET deleted_at = now() WHERE id = $1", [zone]);
      const replacementZone: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('zone-control-replacement', $1, 7) RETURNING id`, [board])).rows[0].id;
      expect((await send({ target: "cooling", enabled: true }, replacementZone)).statusCode).toBe(409);
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(count);
      await pool.query("UPDATE zones SET deleted_at = now() WHERE id = $1", [replacementZone]);
      await pool.query("UPDATE zones SET deleted_at = NULL WHERE id = $1", [zone]);
      await pool.query("UPDATE boards SET maintenance_disabled = true WHERE id = $1", [board]);
      expect((await send({ target: "cooling", enabled: true })).statusCode).toBe(409);
      await pool.query("UPDATE boards SET maintenance_disabled = false, deleted_at = now() WHERE id = $1", [board]);
      const replacement: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('zone-control-board', 'environment', 'zone-control-new-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query("UPDATE zones SET board_id = $1 WHERE id = $2", [replacement, zone]);
      expect((await send({ target: "cooling", enabled: true })).statusCode).toBe(409);
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(count);
      await pool.query("UPDATE boards SET deleted_at = now() WHERE id = $1", [replacement]);
      await pool.query("UPDATE boards SET deleted_at = NULL WHERE id = $1", [board]);
      await pool.query("UPDATE zones SET board_id = $1 WHERE id = $2", [board, zone]);
      const defaultConfiguration = new Promise<void>((resolve) => {
        const observed = (record: ReadingRecord) => {
          if(record.kind !== "defaultConfiguration") return;
          collector.off("reading", observed);
          resolve();
        };
        collector.on("reading", observed);
      });
      simulator.boards[0].send("dfcfg");
      await defaultConfiguration;
      expect((await send({ target: "cooling", enabled: true })).statusCode).toBe(409);
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(count);
      await collector.stop();
      expect((await send({ target: "cooling", enabled: true })).statusCode).toBe(409);
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(count);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("persists zone automatic settings before guarded simulator writes", async () =>
  {
    const simulator = new Simulator([{ name: "zone-auto-board", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('zone-auto-board', 'environment', 'zone-auto-port', 1000000) RETURNING id`)).rows[0].id;
    const zone: string = (await pool.query(`INSERT INTO zones
      (name, board_id, zone_number, day_cool_on, day_cool_off, night_cool_on, night_cool_off,
       day_heat_on, day_heat_off, night_heat_on, night_heat_off, stage2_temperature_differential,
       stage2_delay_seconds, day_humidity_target, night_humidity_target, light_threshold, light_interval_ms,
       climate_interval_ms, automatic_cooling, automatic_heating, automatic_humidity, automatic_lighting)
      VALUES ('zone-auto', $1, 7, 85, 80, 80, 75, 65, 70, 60, 65, 2, 60, 50, 60, 100, 1000, 1000,
        false, false, false, false) RETURNING id`, [board])).rows[0].id;
    const zoneProtocolId = Number(zone);
    await pool.query(`INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start)
      VALUES ($1, 'temperature', 'manual', '06:00', '18:00'), ($1, 'humidity', 'manual', '06:00', '18:00'),
        ($1, 'light', 'manual', '06:00', '18:00')`, [zone]);
    const sensorId: string = (await pool.query(`INSERT INTO devices
      (name, device_type, board_id, device_number, assigned_zone_id, sensor_model, serial_bus, expander_board, port)
      VALUES ('zone-auto-humidity', 'humidity_temperature_sensor', $1, 2, $2, 'dht22', 1, 1, 2) RETURNING id`, [board, zone])).rows[0].id;
    const sensorProtocolId = Number(sensorId);
    const today = utcDay(new Date());
    const timeZone = "UTC";
    const sunTimes = await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
      VALUES ($1::date, 41.654321, -72.654321, $2, '+00:00', 'normal',
        ($1::date::timestamp + interval '6 hours 15 minutes') AT TIME ZONE $2,
        ($1::date::timestamp + interval '18 hours 25 minutes') AT TIME ZONE $2, '{}')
      RETURNING sunrise, sunset`, [today, timeZone]);
    const cache = new BoardConfigurationCache(pool, { lat: 41.654321, lng: -72.654321 }, () => {});
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "zone-auto-board", boardId: board, boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => cache.get(board),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { command: (name, line, boardId, zoneId) => collector.command(name, line, boardId, zoneId),
        schedule: (name, boardId, zoneId, line, day) => collector.setZoneSchedule(name, boardId, zoneId, line, day),
        clearError: (name, boardId, line, plantId, zoneNumber, zoneId) =>
          collector.clearBoardError(name, boardId, line, plantId, zoneNumber, zoneId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const notificationSecret = "n".repeat(32);
    const parserUrl = new URL(`http://127.0.0.1:${address.port}`);
    const app = await createServer(pool, secret, pool,
      { url: parserUrl, secret: parserSecret }, notificationSecret, pool, cache);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('zone-auto-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const set = (id: string, payload: object) => app.inject({
        method: "POST", url: `/internal/zones/${id}/automatic`, headers, payload,
      });
      const settings = (id: string, payload: object) => app.inject({
        method: "PUT", url: `/internal/zones/${id}/settings`, headers, payload,
      });
      const schedule = (id: string, payload: object) => app.inject({
        method: "PUT", url: `/internal/zones/${id}/schedule`, headers, payload,
      });
      const clearBoardError = (id: string) => app.inject({
        method: "POST", url: `/internal/device-errors/${id}/clear`, headers,
      });
      const scheduleStatuses = vi.fn();
      const statusRecords: ReturnType<EventProcessor["dailyScheduleStatus"]>[] = [];
      const processor = new EventProcessor(null, { send: async (event) => {
        const response = await app.inject({ method: "POST", url: "/internal/parser/events",
          headers: { "x-ezgreen-parser-secret": notificationSecret }, payload: event });
        if(response.statusCode !== 200) throw new Error(`Parser status rejected: ${response.statusCode}`);
      } });
      collector.on("dailyScheduleStatus", (event) => {
        scheduleStatuses(event);
        statusRecords.push(processor.dailyScheduleStatus(event));
      });
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      for(const invalid of [{ target: "lighting", enabled: 1 }, { target: "fan", enabled: true },
        { target: "heating", enabled: true, extra: true }])
        expect((await set(zone, invalid)).statusCode).toBe(400);
      expect((await set("9223372036854775807", { target: "heating", enabled: true })).statusCode).toBe(404);
      const unassigned: string = (await pool.query(`INSERT INTO zones (name, zone_number)
        VALUES ('zone-auto-unassigned', 9) RETURNING id`)).rows[0].id;
      expect((await set(unassigned, { target: "lighting", enabled: true })).json())
        .toEqual({ status: "unconfigured", persisted: true, target: "lighting", enabled: true });
      expect((await schedule(unassigned, { type: "light", mode: "manual" })).statusCode).toBe(400);
      expect((await schedule(unassigned, { type: "light", mode: "manual", dayStart: "07:00", nightStart: "20:00" })).json())
        .toEqual({ status: "unconfigured", persisted: true, type: "light", mode: "manual" });
      for(const [target, line, column] of [
        ["cooling", `ec;${zoneProtocolId};1`, "automatic_cooling"], ["heating", `eh;${zoneProtocolId};1`, "automatic_heating"],
        ["humidity", `eH;${zoneProtocolId};1`, "automatic_humidity"], ["lighting", `eL;${zoneProtocolId};1`, "automatic_lighting"],
      ] as const)
      {
        expect((await set(zone, { target, enabled: true })).json())
          .toEqual({ status: "written", persisted: true, target, enabled: true });
        await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(line));
        expect((await pool.query(`SELECT ${column} AS value FROM zones WHERE id = $1`, [zone])).rows[0].value).toBe(true);
        expect((await cache.get(board)).commands).toContain(`${line}\n`);
      }
      const invalid = await settings(zone, { target: "cooling", dayOn: 80, dayOff: 80, nightOn: 75, nightOff: 70 });
      expect(invalid.statusCode).toBe(400);
      for(const [payload, line] of [
        [{ target: "cooling", dayOn: 86, dayOff: 81, nightOn: 79, nightOff: 74 }, `sC;${zoneProtocolId};86;81;79;74`],
        [{ target: "heating", dayOn: 61, dayOff: 67, nightOn: 57, nightOff: 63,
          stage2Differential: 3, stage2DelaySeconds: 90 }, `sH;${zoneProtocolId};61;67;57;63;3;90`],
        [{ target: "humidity", day: 45, night: 55 }, `sM;${zoneProtocolId};45;55`],
        [{ target: "lightThreshold", value: 250 }, `sD;${zoneProtocolId};250`],
        [{ target: "lightInterval", milliseconds: 2000 }, `zl;${zoneProtocolId};2000`],
        [{ target: "climateInterval", milliseconds: 3000 }, `zt;${zoneProtocolId};3000`],
      ] as const)
      {
        expect((await settings(zone, payload)).json())
          .toEqual({ status: "written", persisted: true, target: payload.target });
        await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(line));
        expect((await cache.get(board)).commands).toContain(`${line}\n`);
      }
      expect((await pool.query(`SELECT day_cool_on, night_heat_off, stage2_delay_seconds, day_humidity_target,
        light_threshold, light_interval_ms::int, climate_interval_ms::int FROM zones WHERE id = $1`, [zone])).rows)
        .toEqual([{ day_cool_on: 86, night_heat_off: 63, stage2_delay_seconds: 90, day_humidity_target: 45,
          light_threshold: 250, light_interval_ms: 2000, climate_interval_ms: 3000 }]);
      for(const invalidSchedule of [
        { type: "humidity", mode: "manual", dayStart: "7:00", nightStart: "20:00" },
        { type: "humidity", mode: "manual", dayStart: "07:00" },
        { type: "other", mode: "manual", dayStart: "07:00", nightStart: "20:00" },
        { type: "humidity", mode: "manual", dayStart: "24:00", nightStart: "20:00" },
      ]) expect((await schedule(zone, invalidSchedule)).statusCode).toBe(400);
      const generation = collector.snapshot()[0].scheduleGeneration;
      expect((await schedule(zone, { type: "temperature", mode: "manual",
        dayStart: "07:30", nightStart: "19:15" })).json())
        .toEqual({ status: "confirmed", persisted: true, type: "temperature", mode: "manual" });
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`Tt;${zoneProtocolId};7;30;19;15`);
      const nextGeneration = collector.snapshot()[0].scheduleGeneration;
      expect(nextGeneration).toEqual(expect.any(String));
      expect(nextGeneration).not.toBe(generation);
      expect(scheduleStatuses).toHaveBeenLastCalledWith(expect.objectContaining({ state: "updated",
        scheduleObservation: expect.objectContaining({ generation: nextGeneration, temperatures: [
          { zone: zoneProtocolId, zoneId: zone, dayStart: 450, nightStart: 1155 },
        ] }) }));
      const liveBoard = (await readParserDiagnostics(parserUrl, parserSecret)).boards[0];
      expect(await liveTemperatureSchedule(pool, liveBoard)).toBeNull();
      expect(await processor.status(statusRecords[statusRecords.length - 1])).toBe(true);
      expect(await liveTemperatureSchedule(pool, liveBoard)).toMatchObject({ generation: nextGeneration,
        temperatures: [{ zone: zoneProtocolId, zoneId: zone, dayStart: 450, nightStart: 1155 }] });
      expect((await schedule(zone, { type: "light", mode: "manual",
        dayStart: "06:45", nightStart: "21:15" })).statusCode).toBe(200);
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`sL;${zoneProtocolId};6;45;21;15`);
      expect((await schedule(zone, { type: "humidity", mode: "manual",
        dayStart: "07:10", nightStart: "20:15" })).statusCode).toBe(200);
      expect((await schedule(zone, { type: "humidity", mode: "automatic" })).statusCode).toBe(200);
      const { sunrise, sunset } = sunTimes.rows[0] as { sunrise: Date; sunset: Date };
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line)
        .toBe(`Ht;${zoneProtocolId};${sunrise.getUTCHours()};${sunrise.getUTCMinutes()};${sunset.getUTCHours()};${sunset.getUTCMinutes()}`);
      expect((await pool.query(`SELECT mode, manual_day_start::text AS day, manual_night_start::text AS night
        FROM zone_schedules WHERE zone_id = $1 AND schedule_type = 'humidity'`, [zone])).rows)
        .toEqual([{ mode: "automatic", day: "07:10:00", night: "20:15:00" }]);
      expect((await schedule(zone, { type: "humidity", mode: "manual" })).statusCode).toBe(200);
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`Ht;${zoneProtocolId};7;10;20;15`);
      const errorSource = { board: "zone-auto-board", scope: "environment", code: "E024",
        plant: null, sensorId: null, pump: null, target: "humidityTempSensor", targetId: sensorProtocolId,
        targetIdIsDatabaseId: true };
      const deviceError: string = (await pool.query(`INSERT INTO device_errors
        (device, scope, code, description, target_type, target, target_is_database_id)
        VALUES ('zone-auto-board', 'environment', 'E024', 'Unable to read humidity/temperature sensor',
          'humidityTempSensor', $1, true) RETURNING id`, [sensorId])).rows[0].id;
      const boardAlert: string = (await pool.query(`INSERT INTO alerts
        (kind, category, message, board_id, parser_error_source)
        VALUES ('board', 'reading_errors', 'sensor read failed', $1, $2::jsonb) RETURNING id`,
      [board, JSON.stringify(errorSource)])).rows[0].id;
      const clearedError = await clearBoardError(deviceError);
      expect(clearedError.statusCode).toBe(200);
      expect(clearedError.json()).toMatchObject({ id: deviceError, status: "cleared", clearedAt: expect.any(String) });
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe(`ce;h;${sensorProtocolId}`);
      expect((await pool.query("SELECT cleared_at IS NOT NULL AS cleared FROM device_errors WHERE id = $1", [deviceError])).rows)
        .toEqual([{ cleared: true }]);
      expect((await pool.query("SELECT closed_at IS NOT NULL AS closed, closing_reason FROM alerts WHERE id = $1",
        [boardAlert])).rows).toEqual([{ closed: true, closing_reason: "board_error_cleared" }]);
      expect((await clearBoardError(deviceError)).json()).toMatchObject({ id: deviceError, status: "already_cleared" });
      const unsupportedError: string = (await pool.query(`INSERT INTO device_errors (device, scope, code, description)
        VALUES ('zone-auto-board', 'environment', 'E022', 'Heating temperature invalid') RETURNING id`)).rows[0].id;
      expect((await clearBoardError(unsupportedError)).statusCode).toBe(409);
      await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ($1::date - 1, 41.654321, -72.654321, $2, '+00:00', 'normal',
          (($1::date - 1)::timestamp + interval '6 hours') AT TIME ZONE $2,
          (($1::date - 1)::timestamp + interval '18 hours') AT TIME ZONE $2, '{}')`, [today, timeZone]);
      await pool.query(`UPDATE sun_times SET sun_status = 'polar_night', sunrise = NULL, sunset = NULL
        WHERE day = $1::date AND lat = 41.654321 AND lng = -72.654321`, [today]);
      const beforeNoSun = simulator.boards[0].commandHistory().commands.length;
      const noSun = await schedule(zone, { type: "humidity", mode: "automatic" });
      expect(noSun.statusCode).toBe(502);
      expect(noSun.json()).toMatchObject({ status: "partial_failure", persisted: true, error: { code: "configuration" } });
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(beforeNoSun);
      await pool.query(`UPDATE sun_times SET sun_status = 'normal',
        sunrise = ($1::date::timestamp + interval '6 hours 15 minutes') AT TIME ZONE $2,
        sunset = ($1::date::timestamp + interval '18 hours 25 minutes') AT TIME ZONE $2
        WHERE day = $1::date AND lat = 41.654321 AND lng = -72.654321`, [today, timeZone]);
      expect((await schedule(zone, { type: "humidity", mode: "manual" })).statusCode).toBe(200);
      const before = simulator.boards[0].commandHistory().commands.length;
      await pool.query("UPDATE zones SET deleted_at = now() WHERE id = $1", [zone]);
      const replacement: string = (await pool.query(`INSERT INTO zones
        (name, board_id, zone_number, day_cool_on, day_cool_off, night_cool_on, night_cool_off,
         day_heat_on, day_heat_off, night_heat_on, night_heat_off, stage2_temperature_differential,
         stage2_delay_seconds, day_humidity_target, night_humidity_target, light_threshold, light_interval_ms,
         climate_interval_ms, automatic_cooling, automatic_heating, automatic_humidity, automatic_lighting)
        SELECT 'zone-auto-replacement', board_id, zone_number, day_cool_on, day_cool_off, night_cool_on, night_cool_off,
         day_heat_on, day_heat_off, night_heat_on, night_heat_off, stage2_temperature_differential,
         stage2_delay_seconds, day_humidity_target, night_humidity_target, light_threshold, light_interval_ms,
         climate_interval_ms, automatic_cooling, automatic_heating, automatic_humidity, automatic_lighting
        FROM zones WHERE id = $1 RETURNING id`, [zone])).rows[0].id;
      await pool.query(`INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start)
        SELECT $2, schedule_type, mode, manual_day_start, manual_night_start FROM zone_schedules WHERE zone_id = $1`,
      [zone, replacement]);
      const mismatch = await set(replacement, { target: "cooling", enabled: false });
      expect(mismatch.statusCode).toBe(502);
      expect(mismatch.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      const scheduleMismatch = await schedule(replacement, { type: "temperature", mode: "manual",
        dayStart: "08:00", nightStart: "20:00" });
      expect(scheduleMismatch.statusCode).toBe(502);
      expect(scheduleMismatch.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      await pool.query("UPDATE zones SET deleted_at = now() WHERE id = $1", [replacement]);
      await pool.query("UPDATE zones SET deleted_at = NULL WHERE id = $1", [zone]);
      await pool.query("UPDATE zones SET day_cool_on = NULL WHERE id = $1", [zone]);
      const incomplete = await set(zone, { target: "heating", enabled: false });
      expect(incomplete.statusCode).toBe(502);
      expect(incomplete.json()).toMatchObject({ status: "partial_failure", persisted: true, error: { code: "configuration" } });
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      await pool.query("UPDATE zones SET day_cool_on = 86 WHERE id = $1", [zone]);
      await collector.stop();
      const failed = await set(zone, { target: "cooling", enabled: false });
      expect(failed.statusCode).toBe(502);
      expect(failed.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect((await cache.get(board)).commands).toContain(`ec;${zoneProtocolId};0\n`);
      const failedSetting = await settings(zone, { target: "humidity", day: 46, night: 56 });
      expect(failedSetting.statusCode).toBe(502);
      expect(failedSetting.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect((await cache.get(board)).commands).toContain(`sM;${zoneProtocolId};46;56\n`);
      const failedSchedule = await schedule(zone, { type: "temperature", mode: "manual",
        dayStart: "08:30", nightStart: "21:30" });
      expect(failedSchedule.statusCode).toBe(502);
      expect(failedSchedule.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect((await cache.get(board)).commands).toContain(`Tt;${zoneProtocolId};8;30;21;30\n`);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("removes a board atomically, retaining sensor assignments and confirming parser disconnection", async () =>
  {
    const simulator = new Simulator([{ name: "board-remove-test", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('board-remove-test', 'plant', 'board-remove-port', 1000000) RETURNING id`)).rows[0].id;
    const collector = new Collector({ simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board-remove-test", boardId: board, boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }] });
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { maintenance: (name, disabled, boardId) => collector.maintenance(name, disabled, boardId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('board-remove-admin', true, 'F', false), ('board-remove-user', true, 'F', false) RETURNING id, display_name`);
      for(const row of users.rows)
      {
        const code = row.display_name === "board-remove-admin" ? "ADMIN" : "USER";
        const roles = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [row.id, role]);
      }
      const admin = users.rows.find((row) => row.display_name === "board-remove-admin").id;
      const user = users.rows.find((row) => row.display_name === "board-remove-user").id;
      const plant: string = (await pool.query(`INSERT INTO plants (name, device, plant, board_id)
        VALUES ('board-remove-plant', 'board-remove-test', 1, $1) RETURNING id`, [board])).rows[0].id;
      const sensor: string = (await pool.query(`INSERT INTO devices
        (name, device_type, board_id, serial_bus, expander_board, port, calibration_low, calibration_high, assigned_plant_id)
        VALUES ('board-remove-sensor', 'moisture_sensor', $1, 1, 2, 3, 1, 3, $2) RETURNING id`, [board, plant])).rows[0].id;
      const fan: string = (await pool.query(`INSERT INTO devices (name, device_type, board_id, serial_bus, expander_board, relay)
        VALUES ('board-remove-fan', 'fan', $1, 1, 2, 4) RETURNING id`, [board])).rows[0].id;
      await pool.query(`INSERT INTO plant_moisture (device, plant, plant_id, value, watering_attempt, device_time)
        VALUES ('board-remove-test', 1, $1, 2, 0, 1)`, [plant]);
      await pool.query(`INSERT INTO alerts (kind, message, board_id, parser_disconnection_board)
        VALUES ('disconnection', 'old disconnect', $1, 'board-remove-test')`, [board]);
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("connected"));
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin };
      const remove = (id: string, requestHeaders = headers) =>
        app.inject({ method: "DELETE", url: `/internal/admin/boards/${id}`, headers: requestHeaders });
      expect((await app.inject({ method: "DELETE", url: `/internal/admin/boards/${board}` })).statusCode).toBe(401);
      expect((await remove(board, { ...headers, "x-ezgreen-user-id": user })).statusCode).toBe(403);
      expect((await remove("0")).statusCode).toBe(400);
      const maintenance = (disabled: boolean) => app.inject({ method: "POST", url: "/internal/admin/parser/maintenance",
        headers, payload: { board: "board-remove-test", disabled } });
      let releaseLock!: () => void;
      let lockEntered!: () => void;
      const entered = new Promise<void>((resolve) => { lockEntered = resolve; });
      const gate = new Promise<void>((resolve) => { releaseLock = resolve; });
      const held = cache.withBoardLock(board, async () => { lockEntered(); await gate; });
      await entered;
      const queries = vi.spyOn(pool, "query");
      const queuedMaintenance = maintenance(true);
      try
      {
        await vi.waitFor(() => expect(queries.mock.calls.some(([sql]) =>
          typeof sql === "string" && sql.startsWith("SELECT id FROM boards WHERE name"))).toBe(true));
        expect((await pool.query("SELECT maintenance_disabled FROM boards WHERE id = $1", [board])).rows[0])
          .toEqual({ maintenance_disabled: false });
      }
      finally { releaseLock(); }
      await held;
      expect((await queuedMaintenance).statusCode).toBe(200);
      queries.mockRestore();
      expect((await pool.query(`SELECT board_id, serial_bus, expander_board, port, calibration_low, calibration_high,
        assigned_plant_id FROM devices WHERE id = $1`, [sensor])).rows).toEqual([{
        board_id: board, serial_bus: 1, expander_board: 2, port: 3,
        calibration_low: 1, calibration_high: 3, assigned_plant_id: plant,
      }]);
      await expect(loadPlantConfiguration(pool, board)).rejects.toThrow("unavailable");
      expect((await maintenance(false)).statusCode).toBe(200);
      await pool.query(`ALTER TABLE devices ADD CONSTRAINT board_remove_test_reject
        CHECK (id <> ${sensor}::bigint OR board_id IS NOT NULL) NOT VALID`);
      try
      {
        expect((await remove(board)).statusCode).toBe(503);
        expect((await pool.query("SELECT deleted_at FROM boards WHERE id = $1", [board])).rows[0].deleted_at).toBeNull();
        expect(collector.snapshot()[0].status).toBe("connected");
      }
      finally { await pool.query("ALTER TABLE devices DROP CONSTRAINT board_remove_test_reject"); }
      let releaseRemoval!: () => void;
      let removalLockEntered!: () => void;
      const removalEntered = new Promise<void>((resolve) => { removalLockEntered = resolve; });
      const removalGate = new Promise<void>((resolve) => { releaseRemoval = resolve; });
      const holdingRemoval = cache.withBoardLock(board, async () => { removalLockEntered(); await removalGate; });
      await removalEntered;
      const locks = vi.spyOn(cache, "withBoardLock");
      const queuedRemoval = remove(board);
      try
      {
        await vi.waitFor(() => expect(locks).toHaveBeenCalled());
        expect((await pool.query("SELECT deleted_at FROM boards WHERE id = $1", [board])).rows[0].deleted_at).toBeNull();
      }
      finally { releaseRemoval(); }
      await holdingRemoval;
      const result = await queuedRemoval;
      locks.mockRestore();
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ id: board, deleted: true, parser: "disabled" });
      expect(collector.snapshot()[0]).toMatchObject({ status: "disconnected", maintenanceDisabled: true });
      expect((await pool.query(`SELECT board_id, serial_bus, expander_board, port, calibration_low, calibration_high,
        assigned_plant_id, enabled FROM devices WHERE id = $1`, [sensor])).rows).toEqual([{
        board_id: null, serial_bus: null, expander_board: null, port: null,
        calibration_low: 1, calibration_high: 3, assigned_plant_id: plant, enabled: true,
      }]);
      expect((await pool.query("SELECT board_id, serial_bus, expander_board, relay FROM devices WHERE id = $1", [fan])).rows)
        .toEqual([{ board_id: null, serial_bus: 1, expander_board: 2, relay: 4 }]);
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE board_id = $1", [board])).rows)
        .toEqual([{ closing_reason: "board_removed" }]);
      expect((await loadBoardRegistry(pool)).some((item) => item.id === board)).toBe(false);
      await expect(loadPlantConfiguration(pool, board)).rejects.toThrow("unavailable");
      expect((await pool.query("SELECT count(*)::int AS count FROM plant_moisture WHERE plant_id = $1", [plant])).rows[0].count).toBe(1);
      const inventory = await app.inject({ method: "GET", url: "/internal/admin/inventory", headers });
      expect(inventory.json().devices.find((item: { id: string }) => item.id === sensor))
        .toMatchObject({ noBoard: true, hardwareUnassigned: true, plantId: plant });
      const plants = await app.inject({ method: "GET", url: "/internal/plants/config", headers });
      expect(plants.json().items.find((item: { id: string }) => item.id === plant))
        .toMatchObject({ boardDisabled: true, sensor: { hardwareUnassigned: true } });
      expect((await remove(board)).statusCode).toBe(404);
      await collector.setMaintenance("board-remove-test", false);
      const replacement: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('board-remove-test', 'plant', 'board-remove-replacement', 1000000) RETURNING id`)).rows[0].id;
      expect((await loadPlantConfiguration(pool, replacement)).moistureIdentities).toEqual([]);
      const maintenanceMismatch = await maintenance(true);
      expect(maintenanceMismatch.statusCode).toBe(502);
      expect(maintenanceMismatch.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect(collector.snapshot()[0]).toMatchObject({ status: "connected", maintenanceDisabled: false });
      expect((await pool.query("SELECT maintenance_disabled FROM boards WHERE id = $1", [replacement])).rows[0])
        .toEqual({ maintenance_disabled: true });
      const mismatch = await remove(replacement);
      expect(mismatch.statusCode).toBe(502);
      expect(mismatch.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect(collector.snapshot()[0]).toMatchObject({ status: "connected", maintenanceDisabled: false });
      const environment: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('board-remove-environment', 'environment', 'board-remove-environment-port', 1000000) RETURNING id`)).rows[0].id;
      const zone: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('board-remove-zone', $1, 1) RETURNING id`, [environment])).rows[0].id;
      const temperature: string = (await pool.query(`INSERT INTO devices
        (name, device_type, board_id, serial_bus, expander_board, port, assigned_zone_id)
        VALUES ('board-remove-temperature', 'humidity_temperature_sensor', $1, 1, 2, 3, $2) RETURNING id`,
      [environment, zone])).rows[0].id;
      expect((await remove(environment)).statusCode).toBe(502);
      expect((await pool.query(`SELECT board_id, serial_bus, expander_board, port, assigned_zone_id FROM devices WHERE id = $1`,
        [temperature])).rows).toEqual([{ board_id: null, serial_bus: null, expander_board: null, port: null, assigned_zone_id: zone }]);
      const config = await app.inject({ method: "GET", url: "/internal/environment/config", headers });
      expect(config.json().zones.find((item: { id: string }) => item.id === zone))
        .toMatchObject({ disabled: true, sensors: [expect.objectContaining({ id: temperature, hardwareUnassigned: true })] });
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("persists board settings before writing to the matching initialized board", async () =>
  {
    const simulator = new Simulator([
      { name: "settings-plant", type: "plant", port: 0 },
      { name: "settings-environment", type: "environment", port: 0 },
    ], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
      VALUES ('settings-plant', 'plant', 'settings-plant-port', 1000000),
        ('settings-environment', 'environment', 'settings-environment-port', 1000000),
        ('settings-window', 'window', 'settings-window-port', 1000000) RETURNING id, name`);
    const board = (name: string): string => boards.rows.find((row) => row.name === name).id;
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [
        { name: "settings-plant", boardId: board("settings-plant"), boardType: "plant",
          port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 },
        { name: "settings-environment", boardId: board("settings-environment"), boardType: "environment",
          port: `sim://127.0.0.1:${simulator.boards[1].port}`, baudRate: 1000000 },
      ],
      loadConfiguration: async (id) => cache.get(id),
    });
    const parserSecret = "p".repeat(32);
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: collector.snapshot(), controllerState: null }),
      { command: (name, command, boardId, zoneId) => collector.command(name, command, boardId, zoneId) });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('settings-admin', true, 'F', false), ('settings-user', true, 'F', false) RETURNING id, display_name`);
      for(const row of users.rows)
      {
        const code = row.display_name === "settings-admin" ? "ADMIN" : "USER";
        const role = (await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code])).rows[0]?.id ??
          (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [row.id, role]);
      }
      const admin = users.rows.find((row) => row.display_name === "settings-admin").id;
      const user = users.rows.find((row) => row.display_name === "settings-user").id;
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin };
      const update = (id: string, payload: object, requestHeaders = headers) =>
        app.inject({ method: "PUT", url: `/internal/admin/boards/${id}/settings`, headers: requestHeaders, payload });
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot().map((item) => item.initialization))
        .toEqual(["initialized", "initialized"]));
      const interval = { target: "plantInterval", seconds: 60 };
      expect((await update(board("settings-plant"), interval, { ...headers, "x-ezgreen-user-id": user })).statusCode).toBe(403);
      expect((await update(board("settings-plant"), { ...interval, seconds: -1 })).statusCode).toBe(400);
      expect((await update(board("settings-environment"), interval)).statusCode).toBe(400);
      expect((await update(board("settings-window"), { target: "relayExpanders", serialBus: 1, expanderBoard: 2, count: 3 }))
        .statusCode).toBe(400);
      expect((await update(board("settings-plant"), interval)).json()).toMatchObject({ status: "written", persisted: true });
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe("pt;60"));
      expect((await pool.query("SELECT plant_read_interval_seconds FROM boards WHERE id = $1", [board("settings-plant")])).rows)
        .toEqual([{ plant_read_interval_seconds: 60 }]);
      const expander = { target: "relayExpanders", serialBus: 1, expanderBoard: 2, count: 3 };
      expect((await update(board("settings-environment"), expander)).json()).toMatchObject({ status: "written", persisted: true });
      await vi.waitFor(() => expect(simulator.boards[1].commandHistory().commands.at(-1)?.line).toBe("re;1;2;3"));
      expect((await pool.query(`SELECT serial_bus, expander_board, relay_count FROM board_relay_expanders WHERE board_id = $1`,
        [board("settings-environment")])).rows).toEqual([{ serial_bus: 1, expander_board: 2, relay_count: 3 }]);
      const inventory = (await app.inject({ method: "GET", url: "/internal/admin/inventory", headers })).json();
      expect(inventory.boards.find((item: { id: string }) => item.id === board("settings-plant")))
        .toMatchObject({ plantReadIntervalSeconds: 60 });
      expect(inventory.boards.find((item: { id: string }) => item.id === board("settings-environment")))
        .toMatchObject({ relayExpanders: [{ serialBus: 1, expanderBoard: 2, count: 3 }] });
      await pool.query(`ALTER TABLE boards ADD CONSTRAINT settings_test_reject
        CHECK (plant_read_interval_seconds IS DISTINCT FROM 77) NOT VALID`);
      try
      {
        const before = simulator.boards[0].commandHistory().commands.length;
        const rejected = await update(board("settings-plant"), { ...interval, seconds: 77 });
        expect(rejected.statusCode).toBe(503);
        expect(rejected.json()).toMatchObject({ status: "partial_failure", persisted: null });
        expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
        expect((await pool.query("SELECT plant_read_interval_seconds FROM boards WHERE id = $1", [board("settings-plant")])).rows)
          .toEqual([{ plant_read_interval_seconds: 60 }]);
      }
      finally { await pool.query("ALTER TABLE boards DROP CONSTRAINT settings_test_reject"); }
      await collector.stop();
      const offline = await update(board("settings-plant"), { ...interval, seconds: 90 });
      expect(offline.statusCode).toBe(502);
      expect(offline.json()).toMatchObject({ status: "partial_failure", persisted: true });
      expect((await pool.query("SELECT plant_read_interval_seconds FROM boards WHERE id = $1", [board("settings-plant")])).rows)
        .toEqual([{ plant_read_interval_seconds: 90 }]);
    }
    finally
    {
      await app.close();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      await collector.stop();
      await simulator.stop();
    }
  }, 30000);

  it("registers an authorized board and initializes it through normal parser discovery", async () =>
  {
    const simulator = new Simulator([{ name: "registration-test", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const cache = new BoardConfigurationCache(pool, null, () => {});
    await cache.warm();
    const app = await createServer(pool, secret, pool, null, parserSecret, pool, cache);
    let collector: Collector | undefined;
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('registration-admin', true, 'F', false), ('registration-user', true, 'F', false) RETURNING id, display_name`);
      for(const row of users.rows)
      {
        const code = row.display_name === "registration-admin" ? "ADMIN" : "USER";
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [row.id, role]);
      }
      const admin = users.rows.find((row) => row.display_name === "registration-admin").id;
      const user = users.rows.find((row) => row.display_name === "registration-user").id;
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin };
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      const controller = new ParserControllerClient(address, parserSecret);
      collector = new Collector({
        simulatorEnabled: true, discoveryIntervalMs: 50, clockSyncOnConnect: true,
        loadConfiguration: (id, type) => controller.configuration(id, type),
        loadConfigs: async () => (await controller.boards()).filter((board) => board.name === "registration-test")
          .map((board) => ({ name: board.name, boardId: board.id, boardType: board.type, port: board.portPath,
            baudRate: board.baudRate, enabled: board.enabled, maintenanceDisabled: board.maintenanceDisabled })),
      });
      const statuses = vi.fn();
      collector.on("initializationStatus", statuses);
      await collector.start();
      expect(collector.snapshot()).toEqual([]);
      const payload = { name: "registration-test", type: "plant",
        portPath: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 };
      const register = (data: unknown, requestHeaders = headers) =>
        app.inject({ method: "POST", url: "/internal/admin/boards", headers: requestHeaders, payload: data });
      expect((await app.inject({ method: "POST", url: "/internal/admin/boards", payload })).statusCode).toBe(401);
      expect((await register(payload, { ...headers, "x-ezgreen-user-id": user })).statusCode).toBe(403);
      for(const invalid of [
        { ...payload, portPath: "/dev/ttyUSB0" }, { ...payload, portPath: "/dev/../etc/passwd" },
        { ...payload, portPath: "sim://example.com:1234" }, { ...payload, baudRate: 0 },
        { ...payload, type: "unknown" }, { ...payload, extra: true },
      ]) expect((await register(invalid)).statusCode).toBe(400);
      const result = await register(payload);
      expect(result.statusCode).toBe(201);
      const board = result.json();
      expect(board).toMatchObject({ ...payload, status: "registered", connection: "pending" });
      expect((await register(payload)).statusCode).toBe(409);
      expect((await register({ ...payload, name: "registration-port-conflict" })).statusCode).toBe(409);
      expect((await register({ ...payload, portPath: "/dev/registration-name-conflict" })).statusCode).toBe(409);
      await vi.waitFor(() => {
        expect(statuses).toHaveBeenCalledWith(expect.objectContaining({ state: "initialized" }));
      }, { timeout: 10000 });
      expect(collector.snapshot()).toEqual([expect.objectContaining({ device: payload.name, boardId: board.id })]);
      const commands = simulator.boards[0].commandHistory().commands.map((command) => command.line);
      expect(commands.some((command) => command.startsWith("ts;"))).toBe(true);
      expect(commands).toContain("dn");
    }
    finally
    {
      await collector?.stop();
      await pool.query("DELETE FROM boards WHERE name = 'registration-test'");
      await app.close();
      await simulator.stop();
    }
  }, 30000);

  it("does not reopen board connection alerts after concurrent board removal", async () =>
  {
    const pool = createPool({ ...settings, database });
    const app = await createServer(pool, "x".repeat(32));
    try
    {
      const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('board-remove-monitor-race', 'plant', 'board-remove-monitor-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO connection_events (device, path, event)
        VALUES ('board-remove-monitor-race', 'port', 'disconnected')`);
      const common = { device: "board-remove-monitor-race", boardId: board, path: "port", wasConnected: true,
        maintenanceDisabled: false, readings: [], errors: [] };
      const offline: ParserSnapshot = { controllerState: "connected", boards: [{ ...common, status: "disconnected" }] };
      const inactive: ParserSnapshot = { controllerState: "connected",
        boards: [{ ...common, status: "connected", outputStatus: "alert" }] };
      const writer = await pool.connect();
      let transaction = false;
      try
      {
        await writer.query("BEGIN");
        transaction = true;
        await writer.query("UPDATE boards SET deleted_at = now() WHERE id = $1", [board]);
        const checks = Promise.all([reconcileConnectionAlerts(pool, offline), reconcileOutputAlerts(pool, inactive)]);
        await vi.waitFor(async () => {
          const waiting = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%FOR UPDATE OF b%'`);
          expect(waiting.rows[0].count).toBeGreaterThanOrEqual(2);
        });
        await writer.query("COMMIT");
        transaction = false;
        expect(await checks).toEqual([false, false]);
        expect((await pool.query("SELECT id FROM alerts WHERE board_id = $1", [board])).rows).toEqual([]);
      }
      finally
      {
        if(transaction) await writer.query("ROLLBACK");
        writer.release();
      }
    }
    finally { await app.close(); }
  }, 30000);

  it("rechecks calibrated moisture alarms and flags unavailable or unverified readings", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('moisture-alarm-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant)
        VALUES ('moisture-alarm-plant', 'moisture-alarm-board', 1) RETURNING id`)).rows[0].id;
      const alarm = (await pool.query(`INSERT INTO alarms (name, measurement, plant_id, low_value, high_value, enabled)
        VALUES ('moisture-alarm-unavailable', 'moisture', $1, 20, 70, false) RETURNING id`, [plant])).rows[0].id;
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const config = await app.inject({ method: "GET", url: "/internal/environment/config", headers });
      expect(config.json().alarms.find((item) => item.id === alarm)).toMatchObject({
        enabled: false, evaluationIssue: "moisture_calibration_unavailable",
      });
      const result = await app.inject({ method: "POST", url: `/internal/alarms/${alarm}/enable`, headers });
      expect(result.statusCode).toBe(200);
      expect((await pool.query("SELECT enabled FROM alarms WHERE id = $1", [alarm])).rows).toEqual([{ enabled: true }]);
      expect((await pool.query("SELECT id FROM alerts WHERE alarm_id = $1", [alarm])).rows).toEqual([]);
      const alert = (await pool.query(`INSERT INTO alerts (kind, message, alarm_id, plant_id)
        VALUES ('alarm', 'unverified moisture alert', $1, $2) RETURNING id`, [alarm, plant])).rows[0].id;
      const open = await app.inject({ method: "GET", url: "/internal/alerts/open", headers });
      expect(open.json().alerts.find((item) => item.id === alert)).toMatchObject({
        evaluationIssue: "moisture_calibration_unavailable",
      });
      await pool.query(`INSERT INTO plant_moisture
        (device, plant, value, watering_attempt, device_time, plant_id, calibration_dry, calibration_wet, moisture_percent)
        VALUES ('moisture-alarm-board', 1, 2.8, 0, 1, $1, 3, 1, 10)`, [plant]);
      expect((await app.inject({ method: "POST", url: `/internal/alarms/${alarm}/enable`, headers })).statusCode).toBe(200);
      expect((await pool.query(`SELECT reading_value, closing_reason, moisture_verified FROM alerts
        WHERE alarm_id = $1 ORDER BY id`, [alarm])).rows).toEqual([
        { reading_value: null, closing_reason: "superseded_unverified", moisture_verified: false },
        { reading_value: 10, closing_reason: null, moisture_verified: true },
      ]);
      const checked = await app.inject({ method: "GET", url: "/internal/environment/config", headers });
      expect(checked.json().alarms.find((item) => item.id === alarm)).toMatchObject({ evaluationIssue: null });
      const updatedOpen = await app.inject({ method: "GET", url: "/internal/alerts/open", headers });
      expect(updatedOpen.json().alerts.find((item) => item.alarmId === alarm)).toMatchObject({ evaluationIssue: null, readingValue: 10 });
    }
    finally { await app.close(); }
  });

  it("atomically disables or soft-deletes an alarm and closes its open alert", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    let constraint = false;
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('alarm-delete-user', true, 'F', false), ('alarm-delete-admin', true, 'F', false) RETURNING id, display_name`);
      const user = users.rows.find((row) => row.display_name === "alarm-delete-user").id;
      const adminUser = users.rows.find((row) => row.display_name === "alarm-delete-admin").id;
      for(const [id, code] of [[user, "USER"], [adminUser, "ADMIN"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const zone = (await pool.query("INSERT INTO zones (name, zone_number) VALUES ('alarm-delete-zone', 1) RETURNING id")).rows[0].id;
      const alarms = await pool.query(`INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled)
        VALUES ('alarm-delete-open', 'temperature', $1, 50, 90, true),
          ('alarm-delete-clear', 'temperature', $1, 50, 90, true),
          ('alarm-disable-open', 'humidity', $1, 20, 80, true) RETURNING id, name`, [zone]);
      const alarm = alarms.rows.find((row) => row.name === "alarm-delete-open").id;
      const clearAlarm = alarms.rows.find((row) => row.name === "alarm-delete-clear").id;
      const disableAlarm = alarms.rows.find((row) => row.name === "alarm-disable-open").id;
      const alerts = await pool.query(`INSERT INTO alerts (kind, message, alarm_id, closed_at, closing_reason)
        VALUES ('alarm', 'open', $1, NULL, NULL), ('alarm', 'closed', $1, now() - interval '1 day', 'in_range')
        RETURNING id, message, closed_at`, [alarm]);
      const openAlert = alerts.rows.find((row) => row.message === "open").id;
      const closedAlert = alerts.rows.find((row) => row.message === "closed");
      const disableAlert = (await pool.query(`INSERT INTO alerts (kind, message, alarm_id)
        VALUES ('alarm', 'disable-open', $1) RETURNING id`, [disableAlarm])).rows[0].id;
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const socket = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["environment", "alert"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const send = (id: string, requestHeaders: Record<string, string> = headers) =>
        app.inject({ method: "DELETE", url: `/internal/alarms/${id}`, headers: requestHeaders });
      const disable = (id: string) =>
        app.inject({ method: "POST", url: `/internal/alarms/${id}/disable`, headers });
      expect((await app.inject({ method: "DELETE", url: `/internal/alarms/${alarm}` })).statusCode).toBe(401);
      expect((await send("0")).statusCode).toBe(400);
      expect((await send("9223372036854775807")).statusCode).toBe(404);
      await pool.query(`ALTER TABLE alerts ADD CONSTRAINT alarm_delete_test_check
        CHECK (closing_reason IS NULL OR closing_reason NOT IN ('alarm_deleted', 'alarm_disabled')
          OR alarm_id NOT IN (${alarm}, ${disableAlarm}))`);
      constraint = true;
      expect((await send(alarm)).statusCode).toBe(503);
      expect((await disable(disableAlarm)).statusCode).toBe(503);
      expect((await pool.query("SELECT deleted_at FROM alarms WHERE id = $1", [alarm])).rows[0].deleted_at).toBeNull();
      expect((await pool.query("SELECT closed_at FROM alerts WHERE id = $1", [openAlert])).rows[0].closed_at).toBeNull();
      expect((await pool.query("SELECT enabled FROM alarms WHERE id = $1", [disableAlarm])).rows[0].enabled).toBe(true);
      expect((await pool.query("SELECT closed_at FROM alerts WHERE id = $1", [disableAlert])).rows[0].closed_at).toBeNull();
      expect(messages).toEqual([]);
      await pool.query("ALTER TABLE alerts DROP CONSTRAINT alarm_delete_test_check");
      constraint = false;
      const result = await send(alarm);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toEqual({ id: alarm, deleted: true });
      const saved = await pool.query(`SELECT alarms.deleted_at, alerts.closed_at, alerts.closing_reason
        FROM alarms JOIN alerts ON alerts.alarm_id = alarms.id WHERE alarms.id = $1 AND alerts.id = $2`, [alarm, openAlert]);
      expect(saved.rows[0]).toEqual({
        deleted_at: expect.any(Date), closed_at: saved.rows[0].deleted_at, closing_reason: "alarm_deleted",
      });
      expect((await pool.query("SELECT closed_at, closing_reason FROM alerts WHERE id = $1", [closedAlert.id])).rows[0])
        .toEqual({ closed_at: closedAlert.closed_at, closing_reason: "in_range" });
      await vi.waitFor(() => expect(messages).toEqual([
        { type: "refresh", topic: "environment" }, { type: "refresh", topic: "alert" },
      ]));
      expect((await send(alarm)).statusCode).toBe(404);
      expect((await send(clearAlarm, { ...headers, "x-ezgreen-user-id": adminUser })).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(3));
      expect(messages[2]).toEqual({ type: "refresh", topic: "environment" });
      const disabled = await disable(disableAlarm);
      expect(disabled.statusCode).toBe(200);
      expect(disabled.json()).toEqual({ id: disableAlarm, enabled: false });
      expect((await pool.query("SELECT enabled, deleted_at FROM alarms WHERE id = $1", [disableAlarm])).rows[0])
        .toEqual({ enabled: false, deleted_at: null });
      expect((await pool.query("SELECT closed_at, closing_reason FROM alerts WHERE id = $1", [disableAlert])).rows[0])
        .toEqual({ closed_at: expect.any(Date), closing_reason: "alarm_disabled" });
      await vi.waitFor(() => expect(messages).toHaveLength(5));
      expect(messages.slice(3)).toEqual([{ type: "refresh", topic: "environment" }, { type: "refresh", topic: "alert" }]);
      expect((await disable(alarm)).statusCode).toBe(404);
      const config = await app.inject({ method: "GET", url: "/internal/environment/config", headers });
      expect(config.json().alarms.some((item) => item.id === alarm || item.id === clearAlarm)).toBe(false);
      expect(config.json().alarms.find((item) => item.id === disableAlarm))
        .toEqual(expect.objectContaining({ enabled: false, hasOpenAlert: false }));
      const racingAlarm: string = (await pool.query(`INSERT INTO alarms
        (name, measurement, zone_id, low_value, high_value, enabled)
        VALUES ('alarm-disable-race', 'temperature', $1, 50, 90, true) RETURNING id`, [zone])).rows[0].id;
      const writer = await pool.connect();
      let transaction = false;
      try
      {
        await writer.query("BEGIN");
        transaction = true;
        await writer.query("SELECT id FROM alarms WHERE id = $1 FOR UPDATE", [racingAlarm]);
        await writer.query("INSERT INTO alerts (kind, message, alarm_id) VALUES ('alarm', 'racing alert', $1)", [racingAlarm]);
        const request = Promise.resolve(disable(racingAlarm));
        await vi.waitFor(async () => {
          const waiting = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%UPDATE alarms SET enabled = false%'`);
          expect(waiting.rows[0].count).toBeGreaterThan(0);
        });
        await writer.query("COMMIT");
        transaction = false;
        expect((await request).statusCode).toBe(200);
        expect((await pool.query("SELECT closed_at, closing_reason FROM alerts WHERE alarm_id = $1", [racingAlarm])).rows)
          .toEqual([{ closed_at: expect.any(Date), closing_reason: "alarm_disabled" }]);
      }
      finally
      {
        if(transaction) await writer.query("ROLLBACK");
        writer.release();
      }
      socket.terminate();
    }
    finally
    {
      if(constraint) await pool.query("ALTER TABLE alerts DROP CONSTRAINT alarm_delete_test_check");
      await app.close();
    }
  }, 30000);

  it("reads active plant configuration without claiming current board or sensor state", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-config-user', true, 'F', false), ('plant-config-admin', true, 'F', false) RETURNING id, display_name`);
      const user = users.rows.find((row) => row.display_name === "plant-config-user").id;
      const admin = users.rows.find((row) => row.display_name === "plant-config-admin").id;
      for(const [id, code] of [[user, "USER"], [admin, "ADMIN"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate, enabled)
        VALUES ('plant-config-board', 'plant', 'plant-config-port', 1000000, false) RETURNING id`)).rows[0].id;
      const plants = await pool.query(`INSERT INTO plants
        (name, device, plant, board_id, moisture_low, moisture_high, watering_enabled, deleted_at)
        VALUES ('plant-config-active', 'plant-config-board', 1, $1, 20, 70, true, NULL),
          ('plant-config-without-board', 'plant-config-missing', 1, NULL, NULL, NULL, false, NULL),
          ('plant-config-no-sensor', 'plant-config-missing', 2, NULL, NULL, NULL, false, NULL),
          ('plant-config-removed', 'plant-config-board', 2, $1, 20, 70, true, now())
        RETURNING id, name`, [board]);
      const plant = (name: string) => plants.rows.find((row) => row.name === name).id;
      const legacySensor = (await pool.query(`INSERT INTO plant_sensors (device, serial_bus, board, port)
        VALUES ('plant-config-missing', 1, 1, 1) RETURNING id`)).rows[0].id;
      await pool.query("UPDATE plants SET plant_sensor_id = $1 WHERE id = $2",
        [legacySensor, plant("plant-config-without-board")]);
      const devices = await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_plant_id, enabled, calibration_low, calibration_high)
        VALUES ('plant-config-sensor', 'moisture_sensor', $1, $2, false, 1, 2),
          ('plant-config-valve', 'valve', $1, $2, true, NULL, NULL),
          ('plant-config-pump', 'water_pump', $1, NULL, true, NULL, NULL)
        RETURNING id, name`, [board, plant("plant-config-active")]);
      const device = (name: string) => devices.rows.find((row) => row.name === name).id;
      await pool.query("INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1, $2)",
        [plant("plant-config-active"), device("plant-config-pump")]);
      await pool.query(`INSERT INTO plant_moisture
        (device, plant, plant_id, value, moisture_percent, calibration_dry, calibration_wet,
          watering_attempt, device_time, received_at)
        VALUES ('old-board', 4, $1, 2, 50, 3, 1, 0, 100, now() - interval '2 days'),
          ('plant-config-board', 1, NULL, 3, NULL, NULL, NULL, 0, 101, now()),
          ('future-board', 1, $1, 1, 100, 3, 1, 0, 102, now() + interval '1 day')`,
        [plant("plant-config-active")]);
      const sensorId = Number(device("plant-config-sensor"));
      const error = (await pool.query(`INSERT INTO device_errors
        (device, scope, code, description, plant_sensor_id, received_at)
        VALUES ('plant-config-board', 'plant', 'P007', 'Sensor disconnected', $1, now() - interval '1 hour')
        RETURNING id, received_at`, [sensorId])).rows[0];
      await pool.query(`INSERT INTO alerts (kind, category, message, parser_error_source)
        VALUES ('board', 'reading_errors', 'Plant sensor disconnected', $1::jsonb)`,
      [JSON.stringify({ board: "plant-config-board", scope: "plant", code: "P007", plant: null,
        sensorId, pump: null, target: null, targetId: null, targetIdIsDatabaseId: false })]);
      const url = "/internal/plants/config";
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(200);
      const items = response.json().items;
      expect(items.find((item) => item.id === plant("plant-config-active"))).toEqual(expect.objectContaining({
        name: "plant-config-active", boardId: board, boardName: "plant-config-board", recordedBoard: "plant-config-board",
        plantNumber: 1, moistureLow: 20, moistureHigh: 70, wateringEnabled: true,
        boardDisabled: true, connectionState: null, legacySensorId: null,
        flags: { boardError: true, noSensor: false, sensorDisabled: true, noReading: false, staleReading: true },
        error: { id: error.id, code: "P007", description: "Sensor disconnected", receivedAt: expect.any(String) },
        lastStoredMoisture: { value: 2, moisturePercent: 50, sensorId: null, device: "old-board", plantNumber: 4,
          wateringAttempt: 0, deviceTime: "100", receivedAt: expect.any(String), live: false,
          lastObservedAt: null, stale: null, inRange: true },
        sensor: { id: device("plant-config-sensor"), name: "plant-config-sensor", boardId: board,
          enabled: false, serialBus: null, expanderBoard: null, port: null, hardwareUnassigned: true,
          calibrationLow: 1, calibrationHigh: 2 },
        valve: { id: device("plant-config-valve"), name: "plant-config-valve", boardId: board, enabled: true },
        pump: { id: device("plant-config-pump"), name: "plant-config-pump", boardId: board, enabled: true },
      }));
      expect(items.find((item) => item.id === plant("plant-config-without-board"))).toEqual(expect.objectContaining({
        boardId: null, boardDisabled: true, connectionState: null, legacySensorId: legacySensor,
        sensor: null, valve: null, pump: null, lastStoredMoisture: null,
        flags: { boardError: false, noSensor: false, sensorDisabled: false, noReading: true, staleReading: false },
      }));
      expect(items.find((item) => item.id === plant("plant-config-no-sensor")).flags)
        .toEqual({ boardError: false, noSensor: true, sensorDisabled: false, noReading: true, staleReading: false });
      expect(items.some((item) => item.id === plant("plant-config-removed"))).toBe(false);
      expect((await app.inject({ method: "GET", url: `/internal/plants/${plant("plant-config-active")}` })).statusCode).toBe(401);
      const detail = await app.inject({
        method: "GET", url: `/internal/plants/${plant("plant-config-active")}`, headers,
      });
      expect(detail.statusCode).toBe(200);
      expect(detail.json()).toMatchObject({
        id: plant("plant-config-active"), name: "plant-config-active", imageUrl: null,
        createdAt: expect.any(String), deletedAt: null, flags: { boardError: true, staleReading: true },
        error: { id: error.id, code: "P007", description: "Sensor disconnected" },
        lastStoredMoisture: { wateringAttempt: 0, inRange: true }, sensor: { id: device("plant-config-sensor") },
        valve: { id: device("plant-config-valve") }, pump: { id: device("plant-config-pump") },
      });
      expect((await app.inject({ method: "GET", url: "/internal/plants/0", headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/plants/9223372036854775807", headers })).statusCode).toBe(404);
      const removedDetail = await app.inject({
        method: "GET", url: `/internal/plants/${plant("plant-config-removed")}`, headers,
      });
      expect(removedDetail.statusCode).toBe(200);
      expect(removedDetail.json()).toMatchObject({ deletedAt: expect.any(String), flags: { noSensor: true, noReading: true } });
      await pool.query(`INSERT INTO plant_moisture (device, plant, plant_id, value, watering_attempt, device_time)
        VALUES ('plant-config-missing', 1, $1, 1.5, 0, 103)`, [plant("plant-config-without-board")]);
      const uncalibrated = await app.inject({ method: "GET", url, headers });
      expect(uncalibrated.json().items.find((item) => item.id === plant("plant-config-without-board")).lastStoredMoisture)
        .toEqual(expect.objectContaining({ value: 1.5, moisturePercent: null }));
      await pool.query(`UPDATE devices SET serial_bus = 1, expander_board = 2, port = 3 WHERE id = $1`,
        [device("plant-config-sensor")]);
      const assigned = await app.inject({ method: "GET", url, headers });
      expect(assigned.json().items.find((item) => item.id === plant("plant-config-active")).sensor)
        .toEqual(expect.objectContaining({ enabled: false, hardwareUnassigned: false }));
      expect((await app.inject({ method: "GET", url, headers: { ...headers, "x-ezgreen-user-id": admin } })).statusCode).toBe(200);
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    finally { await app.close(); }
  }, 30000);

  it("creates and edits alarms against current zone readings while preserving alert history", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('alarm-save-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const zone: string = (await pool.query("INSERT INTO zones (name, zone_number) VALUES ('alarm-save-zone', 1) RETURNING id")).rows[0].id;
      await pool.query(`INSERT INTO temperature (device, zone, zone_id, value, device_time)
        VALUES ('alarm-save-board', 1, $1, 64, 1)`, [zone]);
      await pool.query(`INSERT INTO humidity (device, zone, zone_id, value, device_time)
        VALUES ('alarm-save-board', 1, $1, 90, 1)`, [zone]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["environment", "alert"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const body = { name: " Cold ", measurement: "temperature", zoneId: zone, low: 65, high: 80 };
      const create = (payload: object, requestHeaders = headers) =>
        app.inject({ method: "POST", url: "/internal/alarms", headers: requestHeaders, payload });
      const edit = (id: string, payload: object) =>
        app.inject({ method: "PUT", url: `/internal/alarms/${id}`, headers, payload });
      expect((await app.inject({ method: "POST", url: "/internal/alarms", payload: body })).statusCode).toBe(401);
      for(const invalid of [
        { ...body, low: 80 }, { ...body, low: 1, high: 1.000000001 },
        { ...body, low: 1e100 }, { ...body, measurement: "humidity", low: -1 },
        { ...body, measurement: "humidity", high: 101 }, { ...body, measurement: "luminosity", low: -1 },
        { ...body, plantId: "1" }, { ...body, extra: true },
      ]) expect((await create(invalid)).statusCode).toBe(400);
      expect((await create({ ...body, zoneId: "9223372036854775807" })).statusCode).toBe(404);
      const result = await create(body);
      expect(result.statusCode).toBe(201);
      expect(result.json()).toMatchObject({ name: "Cold", measurement: "temperature", zoneId: zone,
        plantId: null, low: 65, high: 80, enabled: true });
      const alarm: string = result.json().id;
      expect((await pool.query("SELECT reading_value, alarm_measurement FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL",
        [alarm])).rows).toEqual([{ reading_value: 64, alarm_measurement: "temperature" }]);
      await vi.waitFor(() => expect(messages).toEqual([
        { type: "refresh", topic: "environment" }, { type: "refresh", topic: "alert" },
      ]));
      expect((await edit(alarm, { ...body, low: 60 })).statusCode).toBe(200);
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE alarm_id = $1", [alarm])).rows)
        .toEqual([{ closing_reason: "in_range" }]);
      expect((await edit(alarm, { ...body, measurement: "humidity", low: 30, high: 80 })).statusCode).toBe(200);
      expect((await pool.query(`SELECT alarm_measurement, reading_value, closing_reason FROM alerts
        WHERE alarm_id = $1 ORDER BY id`, [alarm])).rows).toEqual([
        { alarm_measurement: "temperature", reading_value: 64, closing_reason: "in_range" },
        { alarm_measurement: "humidity", reading_value: 90, closing_reason: null },
      ]);
      const history = await app.inject({ method: "GET", url: "/internal/alerts/history", headers });
      expect(history.json().alerts.filter((item: { alarmId: string }) => item.alarmId === alarm)
        .map((item: { measurement: string }) => item.measurement)).toEqual(["humidity", "temperature"]);
      for(const path of ["/internal/history/full", "/internal/history/recent?kind=alert"])
      {
        const download = await app.inject({ method: "GET", url: path, headers });
        const rows = download.body.trim().split("\n").map((line) => JSON.parse(line));
        expect(rows.filter((item) => item.kind === "alert" && item.data.alarm_id === alarm)
          .map((item) => item.data.measurement)).toEqual(["temperature", "humidity"]);
      }
      expect((await edit(alarm, { ...body, low: 65 })).statusCode).toBe(200);
      expect((await pool.query(`SELECT alarm_measurement, closing_reason FROM alerts WHERE alarm_id = $1 ORDER BY id`,
        [alarm])).rows).toEqual([
        { alarm_measurement: "temperature", closing_reason: "in_range" },
        { alarm_measurement: "humidity", closing_reason: "alarm_target_changed" },
        { alarm_measurement: "temperature", closing_reason: null },
      ]);
      await pool.query(`ALTER TABLE alerts ADD CONSTRAINT alarm_save_test_reject
        CHECK (alarm_id IS DISTINCT FROM ${alarm}::bigint OR closing_reason IS DISTINCT FROM 'alarm_target_changed') NOT VALID`);
      try
      {
        expect((await edit(alarm, { ...body, measurement: "humidity", low: 30 })).statusCode).toBe(503);
        expect((await pool.query("SELECT measurement FROM alarms WHERE id = $1", [alarm])).rows)
          .toEqual([{ measurement: "temperature" }]);
        expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL",
          [alarm])).rows[0].count).toBe(1);
      }
      finally { await pool.query("ALTER TABLE alerts DROP CONSTRAINT alarm_save_test_reject"); }
      expect((await app.inject({ method: "POST", url: `/internal/alarms/${alarm}/disable`, headers })).statusCode).toBe(200);
      expect((await edit(alarm, { ...body, measurement: "humidity", low: 30 })).statusCode).toBe(200);
      expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL",
        [alarm])).rows[0].count).toBe(0);
      const plant: string = (await pool.query(`INSERT INTO plants (name, device, plant)
        VALUES ('alarm-save-plant', 'alarm-save-board', 1) RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO plant_moisture (device, plant, value, watering_attempt, device_time, plant_id)
        VALUES ('alarm-save-board', 1, 2.8, 0, 1, $1)`, [plant]);
      const moisture = await create({ name: "Moisture", measurement: "moisture", plantId: plant, low: 20, high: 70 });
      expect(moisture.statusCode).toBe(201);
      expect((await pool.query("SELECT id FROM alerts WHERE alarm_id = $1", [moisture.json().id])).rows).toEqual([]);
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await create(body)).statusCode).toBe(403);
      socket.terminate();
    }
    finally { await app.close(); }
  }, 30000);

  it("serializes alarm creation with concurrent captured readings", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user: string = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('alarm-create-race-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const zone: string = (await pool.query(`INSERT INTO zones (name, zone_number)
        VALUES ('alarm-create-race-zone', 1) RETURNING id`)).rows[0].id;
      const writer = await pool.connect();
      let transaction = false;
      try
      {
        await writer.query("BEGIN");
        transaction = true;
        await writer.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 20261228))", [`zone:${zone}:temperature`]);
        await writer.query(`INSERT INTO temperature (device, zone, zone_id, value, device_time)
          VALUES ('alarm-race-board', 1, $1, 64, 1)`, [zone]);
        const request = Promise.resolve(app.inject({ method: "POST", url: "/internal/alarms",
          headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user },
          payload: { name: "Race", measurement: "temperature", zoneId: zone, low: 65, high: 80 } }));
        await vi.waitFor(async () => {
          const waiting = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%pg_advisory_xact_lock%'`);
          expect(waiting.rows[0].count).toBeGreaterThan(0);
        });
        await writer.query("COMMIT");
        transaction = false;
        const result = await request;
        expect(result.statusCode).toBe(201);
        expect((await pool.query("SELECT reading_value FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL",
          [result.json().id])).rows).toEqual([{ reading_value: 64 }]);
      }
      finally
      {
        if(transaction) await writer.query("ROLLBACK");
        writer.release();
      }
    }
    finally { await app.close(); }
  }, 30000);

  it("enables alarms and immediately rechecks their latest captured reading", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('alarm-enable-user', true, 'F', false), ('alarm-enable-admin', true, 'F', false) RETURNING id, display_name`);
      for(const row of users.rows)
      {
        const code = row.display_name === "alarm-enable-admin" ? "ADMIN" : "USER";
        const roles = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [row.id, role]);
      }
      const user = users.rows.find((row) => row.display_name === "alarm-enable-user").id;
      const admin = users.rows.find((row) => row.display_name === "alarm-enable-admin").id;
      const zone: string = (await pool.query("INSERT INTO zones (name, zone_number) VALUES ('alarm-enable-zone', 1) RETURNING id")).rows[0].id;
      const empty: string = (await pool.query("INSERT INTO zones (name, zone_number) VALUES ('alarm-enable-empty', 1) RETURNING id")).rows[0].id;
      const alarms = await pool.query(`INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled)
        VALUES ('alarm-enable-range', 'temperature', $1, 60, 80, false),
          ('alarm-enable-empty', 'temperature', $2, 60, 80, false),
          ('alarm-enable-rollback', 'temperature', $1, 60, 80, false)
        RETURNING id, name`, [zone, empty]);
      const alarm = (name: string): string => alarms.rows.find((row) => row.name === name).id;
      await pool.query(`INSERT INTO temperature (device, zone, zone_id, value, device_time, received_at)
        VALUES ('alarm-enable-board', 1, $1, 70, 1, now() - interval '1 minute'),
          ('alarm-enable-board', 1, $1, 95, 2, now()),
          ('alarm-enable-board', 1, NULL, 60, 3, now())`, [zone]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["environment", "alert"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const enable = (id: string, input = headers) =>
        app.inject({ method: "POST", url: `/internal/alarms/${id}/enable`, headers: input });
      expect((await app.inject({ method: "POST", url: `/internal/alarms/${alarm("alarm-enable-range")}/enable` })).statusCode).toBe(401);
      expect((await enable("0")).statusCode).toBe(400);
      expect((await enable("9223372036854775807")).statusCode).toBe(404);
      await pool.query(`ALTER TABLE alerts ADD CONSTRAINT alarm_enable_test_reject
        CHECK (alarm_id IS DISTINCT FROM ${alarm("alarm-enable-rollback")}::bigint) NOT VALID`);
      try
      {
        expect((await enable(alarm("alarm-enable-rollback"))).statusCode).toBe(503);
        expect((await pool.query("SELECT enabled FROM alarms WHERE id = $1", [alarm("alarm-enable-rollback")])).rows)
          .toEqual([{ enabled: false }]);
      }
      finally { await pool.query("ALTER TABLE alerts DROP CONSTRAINT alarm_enable_test_reject"); }
      expect(messages).toEqual([]);
      const enabled = await enable(alarm("alarm-enable-range"));
      expect(enabled.statusCode).toBe(200);
      expect(enabled.json()).toEqual({ id: alarm("alarm-enable-range"), enabled: true });
      expect((await pool.query(`SELECT reading_value, category FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL`,
        [alarm("alarm-enable-range")])).rows).toEqual([{ reading_value: 95, category: "custom_alarms" }]);
      await vi.waitFor(() => expect(messages).toEqual([
        { type: "refresh", topic: "environment" }, { type: "refresh", topic: "alert" },
      ]));
      expect((await enable(alarm("alarm-enable-range"))).statusCode).toBe(200);
      expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE alarm_id = $1", [alarm("alarm-enable-range")])).rows[0].count).toBe(1);
      expect((await enable(alarm("alarm-enable-empty"), { ...headers, "x-ezgreen-user-id": admin })).statusCode).toBe(200);
      expect((await pool.query("SELECT count(*)::int AS count FROM alerts WHERE alarm_id = $1", [alarm("alarm-enable-empty")])).rows[0].count).toBe(0);
      await pool.query("UPDATE alarms SET enabled = false WHERE id = $1", [alarm("alarm-enable-empty")]);
      const writer = await pool.connect();
      let transaction = false;
      try
      {
        await writer.query("BEGIN");
        transaction = true;
        await writer.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 20261228))", [`zone:${empty}:temperature`]);
        await writer.query(`INSERT INTO temperature (device, zone, zone_id, value, device_time, received_at)
          VALUES ('alarm-enable-board', 1, $1, 100, 4, now())`, [empty]);
        const request = Promise.resolve(enable(alarm("alarm-enable-empty")));
        await vi.waitFor(async () => {
          const waiting = await pool.query(`SELECT count(*)::int AS count FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query LIKE '%pg_advisory_xact_lock%'`);
          expect(waiting.rows[0].count).toBeGreaterThan(0);
        });
        await writer.query("COMMIT");
        transaction = false;
        expect((await request).statusCode).toBe(200);
        expect((await pool.query("SELECT reading_value FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL",
          [alarm("alarm-enable-empty")])).rows).toEqual([{ reading_value: 100 }]);
      }
      finally
      {
        if(transaction) await writer.query("ROLLBACK");
        writer.release();
      }
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await enable(alarm("alarm-enable-range"))).statusCode).toBe(403);
      socket.terminate();
    }
    finally { await app.close(); }
  }, 30000);

  it("publishes alarm refreshes after reading and alert changes commit", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('alarm-reading-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const zone: string = (await pool.query(`INSERT INTO zones (name, zone_number)
        VALUES ('alarm-reading-api-zone', 1) RETURNING id`)).rows[0].id;
      const alarm: string = (await pool.query(`INSERT INTO alarms
        (name, measurement, zone_id, low_value, high_value, enabled)
        VALUES ('alarm-reading-api', 'temperature', $1, 60, 80, true) RETURNING id`, [zone])).rows[0].id;
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["environment", "alert"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const send = async (line: string, seconds: number) => {
        const message = parseMessage(line);
        const record = { device: "alarm-api-board", key: messageKey(message), kind: message.kind,
          line, message, zoneId: zone, receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)) };
        return app.inject({ method: "POST", url: "/internal/parser/events",
          headers: { "x-ezgreen-parser-secret": parserSecret },
          payload: { eventId: randomUUID(), type: "reading", record } });
      };
      expect((await send("gZ;1;8500;1", 1)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toEqual([
        { type: "refresh", topic: "environment" }, { type: "refresh", topic: "alert" },
      ]));
      expect((await pool.query("SELECT category, reading_value FROM alerts WHERE alarm_id = $1 AND closed_at IS NULL", [alarm])).rows)
        .toEqual([{ category: "custom_alarms", reading_value: 85 }]);
      expect((await send("gZ;1;7000;2", 2)).statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toHaveLength(4));
      expect((await pool.query("SELECT closing_reason FROM alerts WHERE alarm_id = $1", [alarm])).rows)
        .toEqual([{ closing_reason: "in_range" }]);
      socket.terminate();
    }
    finally { await app.close(); }
  }, 30000);

  it("publishes plant moisture alert and dashboard refreshes after commit", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-range-refresh-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant, moisture_low, moisture_high)
        VALUES ('plant-range-refresh', 'plant-range-refresh-board', 1, 20, 70) RETURNING id`)).rows[0].id;
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user } });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["alert", "dashboard"] }));
      await subscribed;
      const messages: object[] = [];
      socket.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const line = "pm;1;280;0;1";
      const message = parseMessage(line);
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: { eventId: randomUUID(), type: "reading",
          record: { device: "plant-range-refresh-board", key: messageKey(message), kind: message.kind,
            line, message, plantId: plant, moistureCalibration: { dry: 3, wet: 1 }, receivedAt: new Date() } } });
      expect(response.statusCode).toBe(200);
      await vi.waitFor(() => expect(messages).toEqual([
        { type: "refresh", topic: "alert" }, { type: "refresh", topic: "dashboard" },
      ]));
      expect((await pool.query("SELECT category FROM alerts WHERE moisture_range_plant_id = $1 AND closed_at IS NULL",
        [plant])).rows).toEqual([{ category: "plants" }]);
      socket.terminate();
    }
    finally { await app.close(); }
  }, 30000);

  it("summarizes stored attention and conservatively reports board connection states", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const boards: DeviceSnapshot[] = [];
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards, controllerState: null }));
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, parserSecret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('dashboard-attention-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const url = "/internal/dashboard/attention";
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: `${url}?unexpected=1`, headers })).statusCode).toBe(400);
      const get = async () => {
        const response = await app.inject({ method: "GET", url, headers });
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      const baseline = await get();
      const registered = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate, enabled, maintenance_disabled)
        VALUES ('attention-connected', 'plant', 'attention-port-1', 1000000, true, false),
          ('attention-disconnected', 'plant', 'attention-port-2', 1000000, true, false),
          ('attention-connecting', 'plant', 'attention-port-3', 1000000, true, false),
          ('attention-missing', 'plant', 'attention-port-4', 1000000, true, false),
          ('attention-disabled', 'plant', 'attention-port-5', 1000000, false, false),
          ('attention-maintenance', 'plant', 'attention-port-6', 1000000, true, true) RETURNING id, name`);
      for(const [name, status] of [["attention-connected", "connected"], ["attention-disconnected", "disconnected"],
        ["attention-connecting", "connecting"]] as const)
      {
        boards.push({ device: name, boardId: registered.rows.find((row) => row.name === name).id, path: name,
          status, wasConnected: true, connectedAt: null, maintenanceDisabled: false, initialization: null,
          outputStatus: null, readings: [], errors: [] });
      }
      const plants = await pool.query(`INSERT INTO plants (name, device, plant, moisture_low, moisture_high, deleted_at)
        VALUES ('attention-dry', 'attention-plants', 1, 20, 70, NULL),
          ('attention-normal', 'attention-plants', 2, 20, 70, NULL),
          ('attention-unknown', 'attention-plants', 3, 20, 70, NULL),
          ('attention-deleted', 'attention-plants', 4, 20, 70, now()) RETURNING id, name`);
      const id = (name: string) => plants.rows.find((row) => row.name === name).id;
      await pool.query(`INSERT INTO plant_moisture
        (device, plant, value, watering_attempt, device_time, plant_id, calibration_dry, calibration_wet, moisture_percent)
        VALUES ('attention-plants', 1, 2.8, 0, 1, $1, 3, 1, 10),
          ('attention-plants', 2, 2, 0, 1, $2, 3, 1, 50),
          ('attention-plants', 4, 2.8, 0, 1, $3, 3, 1, 10)`,
      [id("attention-dry"), id("attention-normal"), id("attention-deleted")]);
      await pool.query(`INSERT INTO alerts (kind, message, parser_error_source, closed_at)
        VALUES ('board', 'attention error', '{"board":"attention-test","code":"E024"}', NULL),
          ('other', 'attention generic', NULL, NULL),
          ('other', 'attention closed', NULL, now())`);
      let result = await get();
      expect(result.openAlerts).toBe(baseline.openAlerts + 2);
      expect(result.boardErrors).toBe(baseline.boardErrors + 1);
      expect(result.plants).toEqual({ outOfRangeLastStored: baseline.plants.outOfRangeLastStored + 1,
        unknown: baseline.plants.unknown + 1 });
      expect(result.boards).toEqual({ diagnosticsState: "available", connected: baseline.boards.connected + 1,
        disconnected: baseline.boards.disconnected + 1, unknown: baseline.boards.unknown + 2 });
      expect(Number.isFinite(Date.parse(result.asOf))).toBe(true);
      const wsAddress = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${wsAddress}/internal/subscriptions`, { headers });
      await once(socket, "open");
      const subscribed = once(socket, "message");
      socket.send(JSON.stringify({ type: "subscribe", topics: ["dashboard"] }));
      await subscribed;
      const refresh = once(socket, "message");
      const connection = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: { eventId: randomUUID(), type: "connection",
          record: { device: "attention-disconnected", path: "attention-port-2", event: "disconnected", at: new Date() } } });
      expect(connection.statusCode).toBe(200);
      expect(JSON.parse((await refresh)[0].toString())).toEqual({ type: "refresh", topic: "dashboard" });
      socket.terminate();
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      result = await get();
      expect(result.boards).toEqual({ diagnosticsState: "unavailable", connected: 0, disconnected: 0,
        unknown: baseline.boards.unknown + 4 });
    }
    finally
    {
      await app.close();
      if(parser.listening)
      {
        parser.closeAllConnections();
        await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      }
    }
  }, 30000);

  it("returns today's configured sun times with explicit unavailable and polar states", async () =>
  {
    const pool = createPool({ ...settings, database });
    const otherPool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool, null, null, pool, null, null, { lat: 41.564321, lng: -71.765432 });
    const unconfigured = await createServer(otherPool, secret);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('dashboard-sun-user', true, 'F', false), ('dashboard-sun-admin', true, 'F', false) RETURNING id, display_name`);
      for(const row of users.rows)
      {
        const code = row.display_name === "dashboard-sun-admin" ? "ADMIN" : "USER";
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [row.id, role]);
      }
      const user = users.rows.find((row) => row.display_name === "dashboard-sun-user").id;
      const admin = users.rows.find((row) => row.display_name === "dashboard-sun-admin").id;
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const url = "/internal/dashboard/sun";
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: `${url}?unexpected=1`, headers })).statusCode).toBe(400);
      expect((await unconfigured.inject({ method: "GET", url, headers })).json()).toMatchObject({
        status: "not_configured", sunrise: null, sunset: null,
      });
      expect((await app.inject({ method: "GET", url, headers })).json()).toMatchObject({
        status: "missing", sunrise: null, sunset: null,
      });
      const timeZone = "UTC";
      const inserted = await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        SELECT (now() AT TIME ZONE $1)::date, 41.564321, -71.765432, $1, 'test', 'normal',
          ((now() AT TIME ZONE $1)::date::timestamp + interval '6 hours') AT TIME ZONE $1,
          ((now() AT TIME ZONE $1)::date::timestamp + interval '18 hours') AT TIME ZONE $1, '{}'::jsonb
        RETURNING to_char(day, 'YYYY-MM-DD') AS day, sunrise, sunset`, [timeZone]);
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        status: "normal", timeZone, day: inserted.rows[0].day,
        sunrise: inserted.rows[0].sunrise.toISOString(), sunset: inserted.rows[0].sunset.toISOString(),
      });
      expect(Number.isFinite(Date.parse(response.json().asOf))).toBe(true);
      expect((await app.inject({ method: "GET", url, headers: { ...headers, "x-ezgreen-user-id": admin } })).statusCode).toBe(200);
      await pool.query("UPDATE sun_times SET sunrise = sunset WHERE lat = 41.564321 AND lng = -71.765432");
      expect((await app.inject({ method: "GET", url, headers })).json()).toMatchObject({
        status: "invalid", sunrise: null, sunset: null,
      });
      await pool.query(`UPDATE sun_times SET sun_status = 'polar_night', sunrise = NULL, sunset = NULL
        WHERE lat = 41.564321 AND lng = -71.765432`);
      expect((await app.inject({ method: "GET", url, headers })).json()).toMatchObject({
        status: "polar_night", sunrise: null, sunset: null,
      });
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    finally { await app.close(); await unconfigured.close(); }
  }, 30000);

  it("classifies plant moisture liveness without treating an unchanged stored timestamp as a missed reading", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const boards: DeviceSnapshot[] = [];
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards, controllerState: null }));
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-live-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('plant-live-board', 'plant', 'plant-live-port', 1000000) RETURNING id`)).rows[0].id;
      const plant: string = (await pool.query(`INSERT INTO plants (name, device, plant, board_id)
        VALUES ('plant-live', 'plant-live-board', 1, $1) RETURNING id`, [board])).rows[0].id;
      const sensor: string = (await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_plant_id, serial_bus, expander_board, port)
        VALUES ('plant-live-sensor', 'moisture_sensor', $1, $2, 1, 2, 3) RETURNING id`, [board, plant])).rows[0].id;
      const publish = vi.spyOn(app.topicHub, "publish");
      await publishParserEvent(pool, app.topicHub, { id: randomUUID(), type: "connection",
        record: { device: "plant-live-board", path: "plant-live-port", event: "disconnected", at: new Date() } }, true);
      expect(publish).toHaveBeenCalledWith(["plant", `plant/${plant}`]);
      publish.mockClear();
      await publishParserEvent(pool, app.topicHub, { id: randomUUID(), type: "status",
        record: { device: "plant-live-board", component: "initialization", state: "initialized",
          message: null, notices: [], at: new Date().toISOString() } }, false);
      expect(publish).toHaveBeenCalledWith(["plant", `plant/${plant}`]);
      publish.mockClear();
      await publishParserEvent(pool, app.topicHub, { id: randomUUID(), type: "connection",
        record: { device: "unrelated-board", path: "unrelated-port", event: "connected", at: new Date() } }, true);
      expect(publish).not.toHaveBeenCalledWith(expect.arrayContaining(["plant"]));
      publish.mockRestore();
      const now = Date.now();
      const connectedAt = new Date(now - 3 * 86400000);
      const receivedAt = new Date(now - 2 * 86400000);
      const observedAt = new Date(now - 5000);
      await pool.query(`INSERT INTO plant_moisture
        (device, plant, sensor_id, plant_id, value, watering_attempt, device_time, received_at, calibration_dry, calibration_wet, moisture_percent)
        VALUES ('plant-live-board', 1, $2, $1, 2, 0, 1, $3, 3, 1, 50)`, [plant, sensor, receivedAt]);
      const message = parseMessage(`pm;${Number(sensor)};200;0;1`);
      const reading: ReadingRecord = { device: "plant-live-board", sensorId: sensor, key: messageKey(message), kind: message.kind,
        line: `pm;${Number(sensor)};200;0;1`, message, plantId: plant,
        moistureCalibration: { dry: 3, wet: 1 }, receivedAt: observedAt };
      boards.push({ device: "plant-live-board", boardId: board, path: "plant-live-port", status: "connected",
        wasConnected: true, connectedAt, maintenanceDisabled: false, initialization: "initialized", outputStatus: "normal",
        readings: [reading], errors: [] });
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const get = async () => {
        const response = await app.inject({ method: "GET", url: "/internal/plants/config", headers });
        expect(response.statusCode).toBe(200);
        const data = response.json();
        return { diagnosticsState: data.diagnosticsState, reading: data.items.find((item) => item.id === plant).lastStoredMoisture };
      };
      let result = await get();
      expect(result.diagnosticsState).toBe("available");
      expect(result.reading).toEqual(expect.objectContaining({
        value: 2, moisturePercent: 50, live: true, lastObservedAt: observedAt.toISOString(), stale: false,
      }));
      boards[0].connectedAt = new Date(now - 60000);
      expect((await get()).reading).toMatchObject({ live: true, lastObservedAt: observedAt.toISOString(), stale: false });
      boards[0].connectedAt = connectedAt;
      boards[0].readings[0] = { ...reading, receivedAt: new Date(now - 86400000 - 10000) };
      expect((await get()).reading).toMatchObject({ live: true, stale: true });
      boards[0].readings[0] = { ...reading, moistureCalibration: { dry: 4, wet: 1 } };
      expect((await get()).reading).toMatchObject({ live: null, lastObservedAt: null, stale: null });
      await pool.query(`UPDATE plant_moisture SET calibration_dry = NULL, calibration_wet = NULL, moisture_percent = NULL
        WHERE plant_id = $1`, [plant]);
      const { moistureCalibration: _calibration, ...uncalibrated } = reading;
      boards[0].readings[0] = uncalibrated;
      expect((await get()).reading).toMatchObject({ value: 2, moisturePercent: null, live: true });
      await pool.query(`UPDATE plant_moisture SET calibration_dry = 3, calibration_wet = 1, moisture_percent = 50
        WHERE plant_id = $1`, [plant]);
      boards[0].readings[0] = reading;
      boards[0].status = "disconnected";
      expect((await get()).reading.live).toBe(false);
      boards[0].status = "connected";
      boards[0].boardId = "9223372036854775807";
      expect((await get()).reading.live).toBeNull();
      boards[0].boardId = board;
      await pool.query("UPDATE devices SET enabled = false WHERE id = $1", [sensor]);
      expect((await get()).reading.live).toBe(false);
      await pool.query("UPDATE devices SET enabled = true WHERE id = $1", [sensor]);
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      result = await get();
      expect(result).toMatchObject({ diagnosticsState: "unavailable", reading: { live: null, stale: null } });
    }
    finally
    {
      await app.close();
      if(parser.listening)
      {
        parser.closeAllConnections();
        await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      }
    }
  }, 30000);

  it("returns separate stored zone readings with conservative live status", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const parserSecret = "p".repeat(32);
    const boards: DeviceSnapshot[] = [];
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards, controllerState: null }));
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('dashboard-zone-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board: string = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('dashboard-zone-board', 'environment', 'dashboard-zone-port', 1000000) RETURNING id`)).rows[0].id;
      const zones = await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('dashboard-first', $1, 1), ('dashboard-second', $1, 2) RETURNING id, name`, [board]);
      const zone: string = zones.rows.find((row) => row.name === "dashboard-first").id;
      const second: string = zones.rows.find((row) => row.name === "dashboard-second").id;
      await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_zone_id, device_number, serial_bus, expander_board, port, enabled)
        VALUES ('dashboard-climate-sensor', 'humidity_temperature_sensor', $1, $2, 1, 1, 1, 1, true),
          ('dashboard-light-sensor', 'luminosity_sensor', $1, $2, 2, 1, 1, 2, true)`, [board, zone]);
      const connectedAt = new Date(Date.now() - 15000);
      const receivedAt = new Date(Date.now() - 10000);
      await pool.query(`INSERT INTO temperature (device, zone, zone_id, value, device_time, received_at)
        VALUES ('dashboard-zone-board', 1, $1, 72.12, 1, $3),
          ('dashboard-zone-board', 2, $2, 90, 2, $3),
          ('dashboard-zone-board', 1, NULL, 100, 3, $3)`, [zone, second, receivedAt]);
      await pool.query(`INSERT INTO humidity (device, zone, zone_id, value, device_time, received_at)
        VALUES ('dashboard-zone-board', 1, $1, 45, 1, $2)`, [zone, receivedAt]);
      await pool.query(`INSERT INTO luminosity (device, zone, zone_id, value, device_time, received_at)
        VALUES ('dashboard-zone-board', 1, $1, 275, 1, $2)`, [zone, receivedAt]);
      const reading = (line: string): ReadingRecord => {
        const message = parseMessage(line);
        return { device: "dashboard-zone-board", key: messageKey(message), kind: message.kind,
          line, message, zoneId: zone, receivedAt };
      };
      boards.push({ device: "dashboard-zone-board", boardId: board, path: "dashboard-zone-port",
        status: "connected", wasConnected: true, connectedAt, maintenanceDisabled: false,
        initialization: "initialized", outputStatus: "normal",
        readings: [reading("gZ;1;7212;1"), reading("gH;1;4500;1"), reading("gL;1;27500;1")], errors: [] });
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const url = "/internal/dashboard/zones";
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const get = async () => {
        const response = await app.inject({ method: "GET", url, headers });
        expect(response.statusCode).toBe(200);
        return response.json();
      };
      let result = await get();
      const first = () => result.zones.find((item: { id: string }) => item.id === zone);
      expect(result.diagnosticsState).toBe("available");
      expect(first()).toEqual(expect.objectContaining({
        name: "dashboard-first", boardDisabled: false, sensorDisabled: false,
        temperature: expect.objectContaining({ value: 72.12, live: true }),
        humidity: expect.objectContaining({ value: 45, live: true }),
        luminosity: expect.objectContaining({ value: 275, live: true }),
      }));
      expect(result.zones.find((item: { id: string }) => item.id === second)).toEqual(expect.objectContaining({
        sensorDisabled: true, luminositySensorDisabled: true,
        temperature: expect.objectContaining({ value: 90, live: false }), humidity: null, luminosity: null,
      }));
      boards[0].readings[0] = { ...reading("gZ;1;7212;2"), receivedAt: new Date(Date.now() - 5000) };
      result = await get();
      expect(first().temperature.live).toBe(true);
      boards[0].readings[0] = { ...reading("gZ;1;7300;2"), receivedAt: new Date(Date.now() - 5000) };
      result = await get();
      expect(first().temperature.live).toBeNull();
      boards[0].connectedAt = new Date(Date.now() - 5000);
      result = await get();
      expect(first().temperature.live).toBe(false);
      boards[0].connectedAt = connectedAt;
      boards[0].outputStatus = "warning";
      result = await get();
      expect(first().humidity.live).toBe(false);
      boards[0].outputStatus = "normal";
      boards[0].status = "disconnected";
      result = await get();
      expect(first().humidity.live).toBe(false);
      boards[0].status = "connected";
      await pool.query("UPDATE devices SET enabled = false WHERE name = 'dashboard-climate-sensor'");
      result = await get();
      expect(first()).toEqual(expect.objectContaining({ sensorDisabled: true, humidity: expect.objectContaining({ live: false }) }));
      await pool.query("UPDATE devices SET enabled = true WHERE name = 'dashboard-climate-sensor'");
      parser.closeAllConnections();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      result = await get();
      expect(result.diagnosticsState).toBe("unavailable");
      expect(first().humidity.live).toBeNull();
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    finally
    {
      await app.close();
      if(parser.listening)
      {
        parser.closeAllConnections();
        await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
      }
    }
  }, 30000);

  it("returns separate daily climate samples with sun-time and fallback boundaries", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, pool, null, null, pool, null, null, { lat: 41.1249, lng: -72.5678 });
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('climate-history-user', true, 'F', false), ('climate-history-admin', true, 'F', false) RETURNING id, display_name`);
      for(const row of users.rows)
      {
        const code = row.display_name === "climate-history-admin" ? "ADMIN" : "USER";
        const roles = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [row.id, role]);
      }
      const user = users.rows.find((row) => row.display_name === "climate-history-user").id;
      const admin = users.rows.find((row) => row.display_name === "climate-history-admin").id;
      const zones = await pool.query(`INSERT INTO zones (name, zone_number) VALUES ('climate-zone', 1), ('other-climate-zone', 1)
        RETURNING id, name`);
      const zone = zones.rows.find((row) => row.name === "climate-zone").id;
      const other = zones.rows.find((row) => row.name === "other-climate-zone").id;
      const timeZone = "UTC";
      const yesterday = (await pool.query(`SELECT to_char((now() AT TIME ZONE $1)::date - 1, 'YYYY-MM-DD') AS day`, [timeZone])).rows[0].day;
      const fallbackDay = (await pool.query(`SELECT to_char((now() AT TIME ZONE $1)::date - 2, 'YYYY-MM-DD') AS day`, [timeZone])).rows[0].day;
      const overnightDay = (await pool.query(`SELECT to_char((now() AT TIME ZONE $1)::date - 3, 'YYYY-MM-DD') AS day`, [timeZone])).rows[0].day;
      await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ($1::date, 41.1249, -72.5678, $2, '+00:00', 'normal',
          ($1::date::timestamp + interval '7 hours') AT TIME ZONE $2,
          ($1::date::timestamp + interval '19 hours') AT TIME ZONE $2, '{}')`, [yesterday, timeZone]);
      await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ($1::date, 1, 2, $2, '+00:00', 'normal',
          ($1::date::timestamp + interval '8 hours') AT TIME ZONE $2,
          ($1::date::timestamp + interval '20 hours') AT TIME ZONE $2, '{}')`, [fallbackDay, timeZone]);
      await pool.query(`INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
        VALUES ($1::date, 41.1249, -72.5678, 'UTC', '+00:00', 'normal',
          ($1::date::timestamp + interval '11 hours') AT TIME ZONE 'UTC',
          ($1::date::timestamp + interval '25 hours') AT TIME ZONE 'UTC', '{}')`, [overnightDay]);
      for(const table of ["temperature", "humidity"])
      {
        await pool.query(`INSERT INTO ${table} (device, zone, zone_id, value, device_time, received_at)
          VALUES ('climate-board', 1, $1, 10, 1, ($3::date::timestamp + interval '6 hours') AT TIME ZONE $4),
            ('climate-board', 1, $1, 20, 2, ($3::date::timestamp + interval '7 hours') AT TIME ZONE $4),
            ('climate-board', 1, $1, 40, 3, ($3::date::timestamp + interval '12 hours') AT TIME ZONE $4),
            ('climate-board', 1, $1, 50, 4, ($3::date::timestamp + interval '19 hours') AT TIME ZONE $4),
            ('climate-board', 1, $2, 99, 5, ($3::date::timestamp + interval '12 hours') AT TIME ZONE $4),
            ('climate-board', 1, NULL, 88, 6, ($3::date::timestamp + interval '12 hours') AT TIME ZONE $4),
            ('climate-board', 1, $1, 60, 7, ($5::date::timestamp + interval '6 hours') AT TIME ZONE $4),
            ('climate-board', 1, $1, 80, 8, ($5::date::timestamp + interval '18 hours') AT TIME ZONE $4),
            ('climate-board', 1, $1, 99, 9, now() + interval '1 day'),
            ('climate-board', 1, $1, 99, 10, now() - interval '40 days')`,
        [zone, other, yesterday, timeZone, fallbackDay]);
        await pool.query(`INSERT INTO ${table} (device, zone, zone_id, value, device_time, received_at)
          VALUES ('climate-board', 1, $1, 20, 1, ($2::date::timestamp + interval '30 minutes') AT TIME ZONE 'UTC'),
            ('climate-board', 1, $1, 10, 2, ($2::date::timestamp + interval '1 hour') AT TIME ZONE 'UTC'),
            ('climate-board', 1, $1, 30, 3, ($2::date::timestamp + interval '10 hours 59 minutes') AT TIME ZONE 'UTC'),
            ('climate-board', 1, $1, 40, 4, ($2::date::timestamp + interval '11 hours') AT TIME ZONE 'UTC')`,
        [zone, overnightDay]);
      }
      const url = `/internal/zones/${zone}/climate-history`;
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(200);
      const result = response.json();
      expect(result.zone).toEqual({ id: zone, name: "climate-zone", deletedAt: null });
      expect(result.timeZone).toBe(timeZone);
      expect(result.days).toHaveLength(30);
      expect(result.days.find((day: { day: string }) => day.day === yesterday)).toEqual(expect.objectContaining({
        fallback: false, temperature: { day: 30, night: 30 }, humidity: { day: 30, night: 30 },
      }));
      expect(result.days.find((day: { day: string }) => day.day === fallbackDay)).toEqual(expect.objectContaining({
        fallback: true, temperature: { day: 60, night: 80 }, humidity: { day: 60, night: 80 },
      }));
      expect(result.days.find((day: { day: string }) => day.day === overnightDay)).toEqual(expect.objectContaining({
        fallback: false, temperature: { day: 30, night: 20 }, humidity: { day: 30, night: 20 },
      }));
      expect(result.days.at(-1)).toEqual(expect.objectContaining({
        temperature: { day: null, night: null }, humidity: { day: null, night: null },
      }));
      expect((await app.inject({ method: "GET", url, headers: { ...headers, "x-ezgreen-user-id": admin } })).statusCode).toBe(200);
      expect((await app.inject({ method: "GET", url: `${url}?unexpected=1`, headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/zones/0/climate-history", headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/zones/9223372036854775807/climate-history", headers })).statusCode).toBe(404);
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    finally { await app.close(); }
  }, 30000);

  it("pages thirty-day moisture history by captured plant identity for both roles", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('moisture-history-user', true, 'F', false), ('moisture-history-admin', true, 'F', false)
        RETURNING id, display_name`);
      const user = users.rows.find((row) => row.display_name === "moisture-history-user").id;
      const admin = users.rows.find((row) => row.display_name === "moisture-history-admin").id;
      for(const [id, code] of [[user, "USER"], [admin, "ADMIN"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const plants = await pool.query(`INSERT INTO plants (name, device, plant, deleted_at)
        VALUES ('history-active', 'moisture-history-board', 1, NULL), ('history-deleted', 'moisture-history-board', 2, now())
        RETURNING id, name`);
      const active: string = plants.rows.find((row) => row.name === "history-active").id;
      const deleted: string = plants.rows.find((row) => row.name === "history-deleted").id;
      await pool.query(`INSERT INTO plant_moisture (device, plant, plant_id, value, watering_attempt, device_time, received_at)
        SELECT 'moisture-history-board', 1, $1, n % 100, 0, n, now() - (n / 2 + 1) * interval '1 minute'
        FROM generate_series(1, 105) n`, [active]);
      const extras = await pool.query(`INSERT INTO plant_moisture
        (device, plant, plant_id, value, watering_attempt, device_time, received_at) VALUES
        ('moisture-history-board', 1, $1, 5, 0, 1, now() - interval '31 days'),
        ('moisture-history-board', 1, NULL, 6, 0, 2, now() - interval '1 minute'),
        ('moisture-history-board', 2, $2, 7, 0, 3, now() - interval '1 minute')
        RETURNING id`, [active, deleted]);
       await pool.query(`UPDATE plant_moisture SET calibration_dry = 3, calibration_wet = 1,
        moisture_percent = CASE WHEN id = $2 THEN 30 ELSE device_time * 20 END
        WHERE (plant_id = $1 AND received_at > now() - interval '1 day' AND device_time IN (1, 4))
          OR id = $2`, [active, extras.rows[0].id]);
      const url = `/internal/plants/${active}/moisture-history`;
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const first = await app.inject({ method: "GET", url, headers });
      expect(first.statusCode).toBe(200);
      const data = first.json();
      expect(data.plant).toEqual({ id: active, name: "history-active", deletedAt: null });
      expect(data.readings).toHaveLength(100);
      expect(data.daily.reduce((sum: number, day: { readings: number }) => sum + day.readings, 0)).toBe(105);
      expect(data.daily.reduce((sum: number, day: { readings: number; average: number }) => sum + day.readings * day.average, 0))
        .toBeCloseTo(4965);
      expect(Math.min(...data.daily.map((day: { minimum: number }) => day.minimum))).toBe(0);
      expect(Math.max(...data.daily.map((day: { maximum: number }) => day.maximum))).toBe(99);
      expect(data.readings.filter((reading: { moisturePercent: number | null }) => reading.moisturePercent !== null)
        .map((reading: { moisturePercent: number }) => reading.moisturePercent).sort((a: number, b: number) => a - b))
        .toEqual([20, 80]);
      expect(data.daily.reduce((sum: number, day: { calibratedReadings: number }) => sum + day.calibratedReadings, 0)).toBe(2);
      expect(data.daily.reduce((sum: number, day: { calibratedReadings: number; percentAverage: number | null }) =>
        sum + day.calibratedReadings * (day.percentAverage ?? 0), 0)).toBe(100);
      const calibratedDays = data.daily.filter((day: { calibratedReadings: number }) => day.calibratedReadings > 0);
      expect(Math.min(...calibratedDays.map((day: { percentMinimum: number }) => day.percentMinimum))).toBe(20);
      expect(Math.max(...calibratedDays.map((day: { percentMaximum: number }) => day.percentMaximum))).toBe(80);
      expect(data.previous).toEqual(expect.objectContaining({ id: extras.rows[0].id, value: 5, moisturePercent: 30 }));
      expect(data.nextBefore).toBe(data.readings[99].id);
      expect(new Date(data.range.to).getTime() - new Date(data.range.from).getTime()).toBe(30 * 24 * 60 * 60 * 1000);
      const second = (await app.inject({ method: "GET", url: `${url}?before=${data.nextBefore}`, headers })).json();
      expect(second.readings).toHaveLength(5);
      expect(second.nextBefore).toBeNull();
      const expected = await pool.query(`SELECT id FROM plant_moisture WHERE plant_id = $1 AND received_at > now() - interval '30 days'
        ORDER BY received_at DESC, id DESC`, [active]);
      expect([...data.readings, ...second.readings].map((row: { id: string }) => row.id))
        .toEqual(expected.rows.map((row) => row.id));
      for(const cursor of extras.rows.map((row) => row.id))
        expect((await app.inject({ method: "GET", url: `${url}?before=${cursor}`, headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: `${url}?before=0`, headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: `${url}?unexpected=1`, headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/plants/0/moisture-history", headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/plants/9223372036854775807/moisture-history", headers })).statusCode).toBe(404);
      const deletedResult = await app.inject({ method: "GET", url: `/internal/plants/${deleted}/moisture-history`,
        headers: { ...headers, "x-ezgreen-user-id": admin } });
      expect(deletedResult.json().plant).toEqual(expect.objectContaining({ id: deleted, deletedAt: expect.any(String) }));
      expect(deletedResult.json().readings).toHaveLength(1);
      expect(deletedResult.json().readings[0].moisturePercent).toBeNull();
      expect(deletedResult.json().daily[0]).toEqual(expect.objectContaining({
        calibratedReadings: 0, percentMinimum: null, percentAverage: null, percentMaximum: null,
      }));
      expect(deletedResult.json().previous).toBeNull();
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    finally { await app.close(); }
  }, 30000);

  it("summarizes daily waterings from UTC board-counter deltas across the rolling window", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('watering-history-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const found = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const plant = (await pool.query(`INSERT INTO plants (name, device, plant, deleted_at)
        VALUES ('watering-history-plant', 'watering-history-board', 1, NULL) RETURNING id`)).rows[0].id;
      const today = new Date();
      const utcDay = (daysAgo: number) => new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth(),
        today.getUTCDate() - daysAgo)).toISOString();
      const samples = [
        { daysAgo: 31, minute: 0, attempt: 10 },
        { daysAgo: 29, minute: 0, attempt: 12 },
        { daysAgo: 1, minute: 0, attempt: 13 },
        { daysAgo: 1, minute: 10, attempt: 15 },
        { daysAgo: 1, minute: 20, attempt: 1 },
        { daysAgo: 0, minute: 0, attempt: 2 },
      ];
      for(const sample of samples)
      {
        const receivedAt = new Date(new Date(utcDay(sample.daysAgo)).getTime() + sample.minute * 60_000);
        await pool.query(`INSERT INTO plant_moisture
          (device, plant, plant_id, value, watering_attempt, device_time, received_at)
          VALUES ('watering-history-board', 1, $1, 50, $2, $3, $4)`,
        [plant, sample.attempt, sample.attempt, receivedAt]);
      }
      const url = `/internal/plants/${plant}/moisture-history`;
      const response = await app.inject({
        method: "GET", url, headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user },
      });
      expect(response.statusCode).toBe(200);
      const data = response.json();
      const daily = (day: string) => data.daily.find((entry: { day: string }) => entry.day === day);
      expect(daily(utcDay(29).slice(0, 10))).toMatchObject({ readings: 1, waterings: 2 });
      expect(daily(utcDay(1).slice(0, 10))).toMatchObject({ readings: 3, waterings: 4 });
      expect(daily(utcDay(0).slice(0, 10))).toMatchObject({ readings: 1, waterings: 1 });
    }
    finally { await app.close(); }
  }, 30000);

  it("reads stored environment configuration for both roles without presenting it as live state", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const sunSettings = { lat: 41.654321, lng: -72.654321 };
    const app = await createServer(pool, secret, pool, null, null, pool, null, null, sunSettings);
    try
    {
      const users = await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('environment-user', true, 'F', false), ('environment-admin', true, 'F', false)
        RETURNING id, display_name`);
      const user = users.rows.find((row) => row.display_name === "environment-user").id;
      const admin = users.rows.find((row) => row.display_name === "environment-admin").id;
      for(const [id, code] of [[user, "USER"], [admin, "ADMIN"]])
      {
        const found = await pool.query("SELECT id FROM roles WHERE code = $1 AND deleted_at IS NULL", [code]);
        const role = found.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ($1) RETURNING id", [code])).rows[0].id;
        await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [id, role]);
      }
      const boards = await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate, enabled, deleted_at)
        VALUES ('environment-config-board', 'environment', 'private-environment-port', 1000000, false, NULL),
          ('environment-window-board', 'window', 'private-window-port', 1000000, true, NULL),
          ('environment-unreported-window', 'window', 'private-unreported-port', 1000000, true, NULL),
          ('environment-deleted-window', 'window', 'private-deleted-port', 1000000, true, now())
        RETURNING id, name`);
      const boardId = (name: string) => boards.rows.find((row) => row.name === name).id;
      const zone = (await pool.query(`INSERT INTO zones
        (name, board_id, zone_number, day_cool_on, day_cool_off, automatic_cooling, light_interval_ms)
        VALUES ('environment-config-zone', $1, 1, 80, 75, true, 4294967296) RETURNING id`,
      [boardId("environment-config-board")])).rows[0].id;
      await pool.query(`WITH current_day AS (
        SELECT (transaction_timestamp() AT TIME ZONE 'UTC')::date AS day
      )
      INSERT INTO sun_times (day, lat, lng, tzid, utc_offset, sun_status, sunrise, sunset, raw)
      SELECT day, $1, $2, 'UTC', '+00:00', 'normal',
        (day::timestamp + time '06:15') AT TIME ZONE 'UTC',
        (day::timestamp + time '18:25') AT TIME ZONE 'UTC', '{}'::jsonb
      FROM current_day`, [sunSettings.lat, sunSettings.lng]);
      const sensors = await pool.query(`INSERT INTO devices
        (name, device_type, board_id, assigned_zone_id, serial_bus, expander_board, port, enabled, deleted_at)
        VALUES ('environment-sensor-configured', 'humidity_temperature_sensor', $1, $2, 1, 2, 3, true, NULL),
          ('environment-sensor-detached', 'luminosity_sensor', NULL, $2, NULL, NULL, NULL, true, NULL),
          ('environment-sensor-removed', 'luminosity_sensor', NULL, $2, NULL, NULL, NULL, true, now())
        RETURNING id, name`, [boardId("environment-config-board"), zone]);
      await pool.query(`INSERT INTO zones (name, board_id, zone_number, deleted_at)
        VALUES ('environment-deleted-zone', $1, 2, now())`, [boardId("environment-config-board")]);
      await pool.query(`INSERT INTO zone_schedules (zone_id, schedule_type, mode, manual_day_start, manual_night_start)
        VALUES ($1, 'temperature', 'manual', '07:15', '20:45'),
          ($1, 'humidity', 'automatic', '08:00', '21:00'),
          ($1, 'light', 'automatic', '06:00', '20:00')`, [zone]);
      await pool.query(`INSERT INTO temperature (device, zone_id, zone, value, device_time, received_at)
        VALUES ('environment-config-board', $1, 1, 65, 1, now() - interval '1 minute'),
          ('environment-config-board', $1, 1, 70, 2, now()),
          ('environment-config-board', NULL, 1, 99, 3, now())`, [zone]);
      await pool.query(`INSERT INTO humidity (device, zone_id, zone, value, device_time)
        VALUES ('environment-config-board', $1, 1, 50, 6)`, [zone]);
      await pool.query(`INSERT INTO luminosity (device, zone_id, zone, value, device_time, received_at)
        VALUES ('previous-board', $1, 4, 200, 4, now()),
          ('environment-config-board', $1, 1, 300, 5, now() + interval '1 day')`, [zone]);
      await pool.query(`INSERT INTO equipment_state_readings
        (board_id, zone_id, zone_number, equipment, state, stage, device_time, received_at)
        VALUES ($1, $2, 1, 'fan', 'off', NULL, 1, now() - interval '1 minute'),
          ($1, $2, 1, 'fan', 'on', NULL, 2, now()),
          ($1, $2, 1, 'heater', 'on', 2, 3, now()),
          ($1, $2, 1, 'light', 'on', NULL, 4, now() + interval '1 day'),
          ($1, NULL, 1, 'humidifier', 'on', NULL, 5, now())`,
      [boardId("environment-config-board"), zone]);
      await pool.query(`INSERT INTO window_boards (board_id, zone_id, return_to_automatic)
        VALUES ($1, $3, true), ($2, $3, false), ($4, $3, false)`,
      [boardId("environment-window-board"), boardId("environment-deleted-window"), zone, boardId("environment-unreported-window")]);
      await pool.query(`INSERT INTO window_position_readings (board_id, position, state, device_time, received_at)
        SELECT id, 'front', 'open', 9, created_at - interval '1 second' FROM boards WHERE id = $1`,
      [boardId("environment-unreported-window")]);
      await pool.query(`INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature)
        VALUES ($1, 'front', true, false, 85, 70)`, [boardId("environment-window-board")]);
      await pool.query(`INSERT INTO window_position_readings (board_id, position, state, device_time, received_at)
        VALUES ($1, 'front', 'open', 1, now()), ($1, 'front', 'closed', 2, now()),
          ($1, 'side', 'open', 3, now())`, [boardId("environment-window-board")]);
      await pool.query(`INSERT INTO window_automatic_readings
        (board_id, front_open, front_close, side_open, side_close, top_open, top_close, device_time, received_at)
        VALUES ($1, false, false, false, false, false, false, 4, now()),
          ($1, false, true, true, false, false, false, 5, now())`, [boardId("environment-window-board")]);
      const alarm = (await pool.query(`INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled)
        VALUES ('environment-alarm', 'temperature', $1, 50, 90, true) RETURNING id`, [zone])).rows[0].id;
      await pool.query("INSERT INTO alerts (kind, message, alarm_id) VALUES ('alarm', 'out of range', $1)", [alarm]);
      await pool.query(`INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled, deleted_at)
        VALUES ('environment-deleted-alarm', 'humidity', $1, 20, 80, false, now())`, [zone]);
      const url = "/internal/environment/config";
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      const response = await app.inject({ method: "GET", url, headers });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain("private-environment-port");
      const data = response.json();
      expect(data.diagnosticsState).toBe("not_configured");
      const configuredZone = data.zones.find((item) => item.id === zone);
      expect(configuredZone).toEqual(expect.objectContaining({
        name: "environment-config-zone", disabled: true, connectionState: null,
        settings: expect.objectContaining({ dayCoolOn: 80, dayCoolOff: 75, automaticCooling: true, lightIntervalMs: "4294967296" }),
      }));
      expect(configuredZone.schedules).toEqual([
        { type: "humidity", mode: "automatic", manualDayStart: "08:00:00", manualNightStart: "21:00:00" },
        { type: "light", mode: "automatic", manualDayStart: "06:00:00", manualNightStart: "20:00:00" },
        { type: "temperature", mode: "manual", manualDayStart: "07:15:00", manualNightStart: "20:45:00" },
      ]);
      expect(configuredZone.effectiveSchedules).toEqual([
        { date: expect.any(String), type: "humidity", mode: "automatic", dayStart: "06:15",
          nightStart: "18:25", source: "sunrise_sunset", status: "resolved" },
        { date: expect.any(String), type: "light", mode: "automatic", dayStart: "06:15",
          nightStart: "18:25", source: "sunrise_sunset", status: "resolved" },
        { date: expect.any(String), type: "temperature", mode: "manual", dayStart: "07:15",
          nightStart: "20:45", source: "manual", status: "resolved" },
      ]);
      expect(configuredZone.lastReportedMeasurements).toEqual({
        temperature: { value: 70, device: "environment-config-board", zoneNumber: 1,
          deviceTime: "2", receivedAt: expect.any(String), live: null },
        humidity: { value: 50, device: "environment-config-board", zoneNumber: 1,
          deviceTime: "6", receivedAt: expect.any(String), live: null },
        luminosity: { value: 200, device: "previous-board", zoneNumber: 4,
          deviceTime: "4", receivedAt: expect.any(String), live: null },
      });
      expect(configuredZone.lastReportedEquipment).toEqual([
        { type: "fan", state: "on", stage: null, boardId: boardId("environment-config-board"),
          zoneNumber: 1, deviceTime: "2", receivedAt: expect.any(String), live: null },
        { type: "heater", state: "on", stage: 2, boardId: boardId("environment-config-board"),
          zoneNumber: 1, deviceTime: "3", receivedAt: expect.any(String), live: null },
      ]);
      expect(configuredZone.sensors).toEqual([
        { id: sensors.rows[0].id, name: "environment-sensor-configured", type: "humidity_temperature_sensor",
          enabled: true, boardId: boardId("environment-config-board"), serialBus: 1, expanderBoard: 2, port: 3, hardwareUnassigned: false },
        { id: sensors.rows[1].id, name: "environment-sensor-detached", type: "luminosity_sensor",
          enabled: true, boardId: null, serialBus: null, expanderBoard: null, port: null, hardwareUnassigned: true },
      ]);
      await pool.query("UPDATE devices SET board_id = $1 WHERE id = $2",
        [boardId("environment-window-board"), sensors.rows[0].id]);
      const mismatched = await app.inject({ method: "GET", url, headers });
      expect(mismatched.json().zones.find((item) => item.id === zone).sensors[0].hardwareUnassigned).toBe(true);
      expect(data.zones.some((item) => item.name === "environment-deleted-zone")).toBe(false);
      expect(data.windows).toContainEqual(expect.objectContaining({
        boardId: boardId("environment-window-board"), zoneId: zone, returnToAutomatic: true,
        disabled: false, connectionState: null,
        settings: [{ position: "front", automaticOpen: true, automaticClose: false, openTemperature: 85, closeTemperature: 70 }],
        lastReported: {
          live: null,
          automatic: { frontOpen: false, frontClose: true, sideOpen: true, sideClose: false,
            topOpen: false, topClose: false, deviceTime: "5", receivedAt: expect.any(String) },
          positions: [
            { position: "front", state: "closed", deviceTime: "2", receivedAt: expect.any(String) },
            { position: "side", state: "open", deviceTime: "3", receivedAt: expect.any(String) },
          ],
        },
      }));
      expect(data.windows.some((item) => item.boardId === boardId("environment-deleted-window"))).toBe(false);
      expect(data.windows.find((item) => item.boardId === boardId("environment-unreported-window")).lastReported)
        .toEqual({ live: null, automatic: null, positions: [] });
      expect(data.alarms).toContainEqual(expect.objectContaining({
        id: alarm, zoneId: zone, lowValue: 50, highValue: 90, enabled: true, hasOpenAlert: true,
      }));
      expect(data.alarms.some((item) => item.name === "environment-deleted-alarm")).toBe(false);
      await pool.query(`UPDATE sun_times SET sun_status = 'polar_night', sunrise = NULL, sunset = NULL
        WHERE lat = $1 AND lng = $2`, [sunSettings.lat, sunSettings.lng]);
      const noSun = await app.inject({ method: "GET", url, headers });
      expect(noSun.json().zones.find((item) => item.id === zone).effectiveSchedules)
        .toContainEqual({ date: expect.any(String), type: "humidity", mode: "automatic",
          dayStart: null, nightStart: null, source: null, status: "unavailable" });
      expect(noSun.json().zones.find((item) => item.id === zone).effectiveSchedules)
        .toContainEqual({ date: expect.any(String), type: "temperature", mode: "manual", dayStart: "07:15",
          nightStart: "20:45", source: "manual", status: "resolved" });
      expect((await app.inject({
        method: "GET", url, headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin },
      })).statusCode).toBe(200);
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url, headers })).statusCode).toBe(403);
    }
    finally { await app.close(); }
  }, 30000);

  it("lists active and deleted plant history for either role with stable pagination", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-history-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const admin = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('plant-history-admin', true, 'F', false) RETURNING id`)).rows[0].id;
      const adminRoles = await pool.query("SELECT id FROM roles WHERE code = 'ADMIN' AND deleted_at IS NULL");
      const adminRole = adminRoles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('ADMIN') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [admin, adminRole]);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('plant-history-board', 'plant', 'plant-history-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO plants (name, device, plant, board_id, created_at, deleted_at)
        SELECT 'plant-history-' || n, 'plant-history-board', n, $1, '2020-01-01T00:00:00Z'::timestamptz,
          CASE WHEN n = 1 THEN '2020-01-02T00:00:00Z'::timestamptz ELSE NULL END
        FROM generate_series(1, 52) n`, [board]);
      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      expect((await app.inject({ method: "GET", url: "/internal/plants/history" })).statusCode).toBe(401);
      expect((await app.inject({
        method: "GET", url: "/internal/plants/history",
        headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin },
      })).statusCode).toBe(200);
      for(const query of ["status=invalid", "status=all&status=deleted", "before=0", "extra=x"])
        expect((await app.inject({ method: "GET", url: `/internal/plants/history?${query}`, headers })).statusCode).toBe(400);
      const first = (await app.inject({ method: "GET", url: "/internal/plants/history", headers })).json();
      expect(first.items).toHaveLength(50);
      expect(first.nextBefore).toBe(first.items[49].id);
      const second = (await app.inject({
        method: "GET", url: `/internal/plants/history?before=${first.nextBefore}`, headers,
      })).json();
      const fixtures = [...first.items, ...second.items].filter((item) => item.recordedBoard === "plant-history-board");
      expect(fixtures).toHaveLength(52);
      expect(fixtures.find((item) => item.plantNumber === 1)).toEqual(expect.objectContaining({
        name: "plant-history-1", boardId: board, boardName: "plant-history-board",
        createdAt: "2020-01-01T00:00:00.000Z", deletedAt: "2020-01-02T00:00:00.000Z",
      }));
      const deleted = (await app.inject({ method: "GET", url: "/internal/plants/history?status=deleted", headers })).json();
      expect(deleted.items.some((item) => item.name === "plant-history-1")).toBe(true);
      const active = (await app.inject({ method: "GET", url: "/internal/plants/history?status=active", headers })).json();
      expect(active.items.every((item) => item.deletedAt === null)).toBe(true);
      const activeNext = (await app.inject({
        method: "GET", url: `/internal/plants/history?status=active&before=${active.nextBefore}`, headers,
      })).json();
      expect(activeNext.items.every((item) => item.deletedAt === null)).toBe(true);
      const activeId = fixtures.find((item) => item.plantNumber === 2).id;
      const deletedId = fixtures.find((item) => item.plantNumber === 1).id;
      const renameUrl = `/internal/plants/${activeId}/name`;
      expect((await app.inject({ method: "PUT", url: renameUrl, payload: { name: "no identity" } })).statusCode).toBe(401);
      for(const payload of [{}, { name: "" }, { name: "  " }, { name: "\0" }, { name: 7 }, []])
        expect((await app.inject({ method: "PUT", url: renameUrl, headers, payload })).statusCode).toBe(400);
      expect((await app.inject({ method: "PUT", url: "/internal/plants/0/name", headers, payload: { name: "x" } })).statusCode).toBe(400);
      expect((await app.inject({ method: "PUT", url: `/internal/plants/${deletedId}/name`, headers, payload: { name: "x" } })).statusCode).toBe(404);
      expect((await app.inject({ method: "PUT", url: "/internal/plants/9223372036854775807/name", headers, payload: { name: "x" } })).statusCode).toBe(404);
      const renamed = await app.inject({
        method: "PUT", url: renameUrl, headers, payload: { name: "  Renamed plant  ", userId: admin },
      });
      expect(renamed.statusCode).toBe(200);
      expect(renamed.json()).toEqual({ id: activeId, name: "Renamed plant", updatedAt: expect.any(String) });
      expect((await pool.query("SELECT name, board_id, plant FROM plants WHERE id = $1", [activeId])).rows[0])
        .toEqual({ name: "Renamed plant", board_id: board, plant: 2 });
      const adminRename = await app.inject({
        method: "PUT", url: renameUrl, headers: { "x-ezgreen-secret": secret, "x-ezgreen-user-id": admin },
        payload: { name: "Administrator renamed" },
      });
      expect(adminRename.statusCode).toBe(200);
      const updatedList = (await app.inject({
        method: "GET", url: `/internal/plants/history?status=active&before=${active.nextBefore}`, headers,
      })).json();
      expect(updatedList.items).toContainEqual(expect.objectContaining({ id: activeId, name: "Administrator renamed" }));
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url: "/internal/plants/history", headers })).statusCode).toBe(403);
      expect((await app.inject({ method: "PUT", url: renameUrl, headers, payload: { name: "unauthorized" } })).statusCode).toBe(403);
    }
    finally { await app.close(); }
  }, 30000);

  it("streams a rolling week with predecessor values and connection events", async () =>
  {
    const pool = createPool({ ...settings, database });
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret);
    try
    {
      const user = (await pool.query(`INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('recent-history-user', true, 'F', false) RETURNING id`)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('recent-history-board', 'environment', 'recent-history-port', 1000000) RETURNING id`)).rows[0].id;
      const recentPlants = await pool.query(`INSERT INTO plants (name, device, plant)
        VALUES ('recent-first', 'recent-history-board', 1), ('recent-second', 'recent-history-board', 2)
        RETURNING id, name`);
      const recentFirst = recentPlants.rows.find((row) => row.name === "recent-first").id;
      const recentSecond = recentPlants.rows.find((row) => row.name === "recent-second").id;
      await pool.query(`INSERT INTO temperature (device, zone, sensor, value, device_time, received_at)
        VALUES ('recent-history-board', 1, NULL, 10, 1, now() - interval '10 days'),
          ('recent-history-board', 1, NULL, 20, 2, now() - interval '8 days'),
          ('recent-history-board', 1, NULL, 21, 3, now() - interval '8 days'),
          ('recent-history-board', 1, NULL, 30, 4, now() - interval '1 day'),
          ('recent-history-board', 1, NULL, 40, 5, now() + interval '1 day'),
          ('recent-history-board', NULL, 2, 50, 6, now() - interval '9 days')`);
      await pool.query(`INSERT INTO connection_events (device, path, event, at)
        VALUES ('recent-history-board', 'private-path', 'connected', now() - interval '10 days'),
          ('recent-history-board', 'private-path', 'disconnected', now() - interval '8 days'),
          ('recent-history-board', 'private-path', 'connected', now() - interval '6 days'),
          ('recent-history-board', 'private-path', 'disconnected', now() - interval '1 day')`);
      await pool.query(`INSERT INTO humidity (device, zone, value, device_time, received_at)
        VALUES ('recent-history-board', 1, 50, 1, now() - interval '8 days'),
          ('recent-history-board', 1, 60, 2, now() - interval '1 day')`);
      await pool.query(`INSERT INTO luminosity (device, zone, value, device_time, received_at)
        VALUES ('recent-history-board', 1, 100, 1, now() - interval '8 days'),
          ('recent-history-board', 1, 200, 2, now() - interval '1 day')`);
      await pool.query(`INSERT INTO plant_moisture (device, plant, value, watering_attempt, device_time, received_at, plant_id)
        VALUES ('recent-history-board', 1, 1, 0, 0, now() - interval '9 days', $1),
          ('recent-history-board', 1, 2, 0, 1, now() - interval '8 days', $2),
          ('recent-history-board', 1, 3, 1, 2, now() - interval '1 day', NULL)`, [recentFirst, recentSecond]);
      await pool.query(`UPDATE plant_moisture SET calibration_dry = 3, calibration_wet = 1, moisture_percent = 50
        WHERE device = 'recent-history-board' AND value = 2 AND plant_id = $1`, [recentSecond]);
      await pool.query(`INSERT INTO temperature (device, zone, value, device_time, received_at)
        SELECT 'recent-batch-board', 1, n, n, now() - interval '2 days' + n * interval '1 second'
        FROM generate_series(1, 300) n`);
      await pool.query(`INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, stage, device_time, received_at)
        VALUES ($1, 1, 'heater', 'on', 1, 1, now() - interval '10 days'),
          ($1, 1, 'heater', 'off', NULL, 2, now() - interval '8 days'),
          ($1, 1, 'heater', 'on', 2, 3, now() - interval '1 day')`, [board]);
      await pool.query(`INSERT INTO window_position_readings (board_id, position, state, device_time, received_at)
        VALUES ($1, 'front', 'open', 1, now() - interval '8 days'),
          ($1, 'front', 'closed', 2, now() - interval '1 day')`, [board]);
      await pool.query(`INSERT INTO alerts (kind, message, opened_at, closed_at)
        VALUES ('board', 'recent-overlap', now() - interval '10 days', now() - interval '6 days'),
          ('board', 'recent-closed-before', now() - interval '10 days', now() - interval '8 days'),
          ('board', 'recent-future', now() + interval '1 day', NULL)`);

      const snapshot = downloadHistory(pool, "recent");
      const header = JSON.parse((await snapshot.next()).value);
      expect(Date.parse(header.range.to) - Date.parse(header.range.from)).toBe(7 * 86400000);
      expect(header.range.to).toBe(header.asOf);
      await pool.query(`INSERT INTO temperature (device, zone, value, device_time, received_at)
        VALUES ('recent-history-board', 1, 31, 7, now() - interval '2 days')`);
      const rows = [];
      for await(const line of snapshot) rows.push(JSON.parse(line));
      expect(rows.at(-1)).toEqual({ type: "end" });
      const temperatures = rows.filter((item) => item.kind === "temperature" && item.data.device === "recent-history-board");
      expect(temperatures.map((item) => item.data.value)).toEqual([21, 30, 50]);
      expect(rows.filter((item) => item.kind === "temperature" && item.data.device === "recent-batch-board")).toHaveLength(300);
      for(const [kind, expected] of [["humidity", [50, 60]], ["luminosity", [100, 200]], ["moisture", [2, 3]]] as const)
        expect(rows.filter((item) => item.kind === kind && item.data.device === "recent-history-board")
          .map((item) => item.data.value)).toEqual(expected);
      expect(rows.filter((item) => item.kind === "moisture" && item.data.device === "recent-history-board")
        .map((item) => item.data.plant_id)).toEqual([recentSecond, null]);
      expect(rows.filter((item) => item.kind === "moisture" && item.data.device === "recent-history-board")
        .map((item) => item.data.moisture_percent)).toEqual([50, null]);
      expect(rows.find((item) => item.kind === "alert" && item.data.message === "recent-overlap").data.moisture_verified).toBe(false);
      expect(rows.filter((item) => item.kind === "connection" && item.data.device === "recent-history-board")
        .map((item) => item.data.event)).toEqual(["disconnected", "connected", "disconnected"]);
      expect(rows.filter((item) => item.kind === "connection" && item.data.device === "recent-history-board")
        .every((item) => !("path" in item.data))).toBe(true);
      expect(rows.filter((item) => item.kind === "equipment" && item.data.board_id === board)
        .map((item) => [item.data.state, item.data.stage])).toEqual([["off", null], ["on", 2]]);
      expect(rows.filter((item) => item.kind === "window" && item.data.board_id === board)
        .map((item) => item.data.state)).toEqual(["open", "closed"]);
      const alerts = rows.filter((item) => item.kind === "alert").map((item) => item.data.message);
      expect(alerts).toContain("recent-overlap");
      expect(alerts).not.toContain("recent-closed-before");
      expect(alerts).not.toContain("recent-future");
      const interrupted = downloadHistory(pool, "recent");
      await interrupted.next();
      await interrupted.next();
      await interrupted.return(undefined);
      expect(pool.totalCount - pool.idleCount).toBe(0);

      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      expect((await app.inject({ method: "GET", url: "/internal/history/recent" })).statusCode).toBe(401);
      expect((await app.inject({ method: "GET", url: "/internal/history/recent?zoneId=1", headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/history/recent?kind=board", headers })).statusCode).toBe(400);
      expect((await app.inject({ method: "GET", url: "/internal/history/recent?kind=humidity&kind=temperature", headers })).statusCode).toBe(400);
      const response = await app.inject({ method: "GET", url: "/internal/history/recent", headers });
      expect(response.statusCode).toBe(200);
      const downloaded = response.body.trim().split("\n").map((line) => JSON.parse(line));
      expect(downloaded[0]).toEqual(expect.objectContaining({ type: "begin", range: expect.any(Object) }));
      expect(downloaded.at(-1)).toEqual({ type: "end" });
      expect(downloaded.some((item) => item.kind === "temperature" && item.data.device === "recent-history-board" && item.data.value === 31)).toBe(true);
      const humidityResponse = await app.inject({ method: "GET", url: "/internal/history/recent?kind=humidity", headers });
      expect(humidityResponse.statusCode).toBe(200);
      const humidity = humidityResponse.body.trim().split("\n").map((line) => JSON.parse(line));
      expect(humidity.at(-1)).toEqual({ type: "end" });
      expect(humidity.filter((item) => item.kind === "humidity" && item.data.device === "recent-history-board")
        .map((item) => item.data.value)).toEqual([50, 60]);
      expect(humidity.some((item) => item.kind === "connection" && item.data.device === "recent-history-board")).toBe(true);
      expect(humidity.some((item) => item.kind === "board" && item.data.id === board)).toBe(true);
      expect(humidity.some((item) => ["temperature", "luminosity", "moisture", "equipment", "window", "alert"].includes(item.kind))).toBe(false);
      await pool.query(`INSERT INTO plant_moisture (device, plant, value, watering_attempt, device_time, received_at, plant_id)
        SELECT 'recent-history-new-board', 4, 1.5, 0, 0, received_at, plant_id FROM plant_moisture
        WHERE plant_id = $1 AND value = 1`, [recentFirst]);
      await pool.query(`INSERT INTO plant_moisture (device, plant, value, watering_attempt, device_time, received_at, plant_id)
        VALUES ('recent-history-new-board', 4, 4, 0, 3, now() - interval '4 days', $1),
          ('recent-history-board', 1, 5, 0, 4, now() - interval '2 days', $1),
          ('recent-history-board', 1, 6, 0, 5, now() + interval '1 day', $1)`, [recentFirst]);
      await pool.query(`UPDATE plant_moisture SET calibration_dry = 5, calibration_wet = 1, moisture_percent = 25
        WHERE device = 'recent-history-new-board' AND plant_id = $1 AND value = 4`, [recentFirst]);
      for(const query of [
        `plantId=${recentFirst}`, `kind=humidity&plantId=${recentFirst}`, "kind=moisture&plantId=0",
        "kind=moisture&plantId=9223372036854775808", `kind=moisture&plantId=${recentFirst}&plantId=${recentSecond}`,
      ])
        expect((await app.inject({ method: "GET", url: `/internal/history/recent?${query}`, headers })).statusCode).toBe(400);
      const selectedResponse = await app.inject({
        method: "GET", url: `/internal/history/recent?kind=moisture&plantId=${recentFirst}`, headers,
      });
      expect(selectedResponse.statusCode).toBe(200);
      const selected = selectedResponse.body.trim().split("\n").map((line) => JSON.parse(line));
      expect(selected.filter((item) => item.kind === "moisture").map((item) => [item.data.value, item.data.plant_id]))
        .toEqual([[1.5, recentFirst], [4, recentFirst], [5, recentFirst]]);
      expect(selected.filter((item) => item.kind === "moisture").map((item) => item.data.moisture_percent))
        .toEqual([null, 25, null]);
      expect(selected.some((item) => item.kind === "connection" && item.data.device === "recent-history-board")).toBe(true);
      expect(selected.at(-1)).toEqual({ type: "end" });
      const noMatches = await app.inject({
        method: "GET", url: "/internal/history/recent?kind=moisture&plantId=9223372036854775807", headers,
      });
      expect(noMatches.statusCode).toBe(200);
      expect(noMatches.body.trim().split("\n").map((line) => JSON.parse(line))
        .some((item) => item.kind === "moisture")).toBe(false);
      const otherBoard = (await pool.query(`INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('recent-other-window-board', 'window', 'recent-other-window-port', 1000000) RETURNING id`)).rows[0].id;
      await pool.query(`INSERT INTO window_position_readings (board_id, position, state, device_time, received_at)
        VALUES ($1, 'side', 'open', 1, now() - interval '8 days'),
          ($1, 'side', 'closed', 2, now() - interval '1 day'),
          ($2, 'front', 'closed', 3, now() - interval '1 day'),
          ($1, 'front', 'open', 4, now() + interval '1 day')`, [board, otherBoard]);
      for(const query of [
        `boardId=${board}`, `kind=moisture&boardId=${board}`, "kind=window&boardId=0",
        "kind=window&position=front", `kind=window&boardId=${board}&position=other`,
        `kind=window&boardId=${board}&boardId=${otherBoard}`, `kind=window&boardId=${board}&position=front&position=side`,
      ])
        expect((await app.inject({ method: "GET", url: `/internal/history/recent?${query}`, headers })).statusCode).toBe(400);
      const boardWindows = await app.inject({ method: "GET", url: `/internal/history/recent?kind=window&boardId=${board}`, headers });
      expect(boardWindows.statusCode).toBe(200);
      const boardWindowRows = boardWindows.body.trim().split("\n").map((line) => JSON.parse(line))
        .filter((item) => item.kind === "window");
      expect(boardWindowRows.map((item) => [item.data.board_id, item.data.position, item.data.state])).toEqual([
        [board, "front", "open"], [board, "front", "closed"], [board, "side", "open"], [board, "side", "closed"],
      ]);
      const frontWindow = await app.inject({
        method: "GET", url: `/internal/history/recent?kind=window&boardId=${board}&position=front`, headers,
      });
      expect(frontWindow.statusCode).toBe(200);
      expect(frontWindow.body.trim().split("\n").map((line) => JSON.parse(line))
        .filter((item) => item.kind === "window").map((item) => [item.data.position, item.data.state]))
        .toEqual([["front", "open"], ["front", "closed"]]);
      const noBoardWindows = await app.inject({
        method: "GET", url: "/internal/history/recent?kind=window&boardId=9223372036854775807&position=front", headers,
      });
      expect(noBoardWindows.statusCode).toBe(200);
      expect(noBoardWindows.body.trim().split("\n").map((line) => JSON.parse(line))
        .some((item) => item.kind === "window")).toBe(false);
      await pool.query(`INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, stage, device_time, received_at)
        VALUES ($1, 1, 'fan', 'off', NULL, 1, now() - interval '8 days'),
          ($1, 1, 'fan', 'on', NULL, 2, now() - interval '1 day'),
          ($1, 2, 'heater', 'off', NULL, 3, now() - interval '8 days'),
          ($1, 2, 'heater', 'on', 1, 4, now() - interval '1 day'),
          ($2, 1, 'heater', 'on', 1, 5, now() - interval '1 day'),
          ($1, 1, 'heater', 'off', NULL, 6, now() + interval '1 day')`, [board, otherBoard]);
      for(const query of [
        "kind=equipment&zoneNumber=1", "kind=equipment&equipment=heater",
        `kind=equipment&boardId=${board}&zoneNumber=-1`, `kind=equipment&boardId=${board}&zoneNumber=9007199254740992`,
        `kind=equipment&boardId=${board}&zoneNumber=01`, `kind=equipment&boardId=${board}&equipment=pump`,
        `kind=equipment&boardId=${board}&position=front`, `kind=window&boardId=${board}&zoneNumber=1`,
        `kind=equipment&boardId=${board}&equipment=heater&equipment=fan`,
      ])
        expect((await app.inject({ method: "GET", url: `/internal/history/recent?${query}`, headers })).statusCode).toBe(400);
      const equipmentRows = async (query: string) => {
        const result = await app.inject({ method: "GET", url: `/internal/history/recent?kind=equipment&${query}`, headers });
        expect(result.statusCode).toBe(200);
        const resultRows = result.body.trim().split("\n").map((line) => JSON.parse(line));
        expect(resultRows.at(-1)).toEqual({ type: "end" });
        expect(resultRows.some((item) => item.kind === "connection" && item.data.device === "recent-history-board")).toBe(true);
        return resultRows.filter((item) => item.kind === "equipment").map((item) =>
          [item.data.board_id, item.data.zone_number, item.data.equipment, item.data.state]);
      };
      expect(await equipmentRows(`boardId=${board}&zoneNumber=1&equipment=heater`))
        .toEqual([[board, "1", "heater", "off"], [board, "1", "heater", "on"]]);
      expect(await equipmentRows(`boardId=${board}&equipment=heater`))
        .toEqual([[board, "1", "heater", "off"], [board, "1", "heater", "on"],
          [board, "2", "heater", "off"], [board, "2", "heater", "on"]]);
      expect(await equipmentRows(`boardId=${board}&zoneNumber=1`))
        .toEqual([[board, "1", "heater", "off"], [board, "1", "heater", "on"],
          [board, "1", "fan", "off"], [board, "1", "fan", "on"]]);
      expect(await equipmentRows(`boardId=${board}`)).toEqual([
        [board, "1", "heater", "off"], [board, "1", "heater", "on"],
        [board, "1", "fan", "off"], [board, "1", "fan", "on"],
        [board, "2", "heater", "off"], [board, "2", "heater", "on"],
      ]);
      expect(await equipmentRows(`boardId=${otherBoard}&zoneNumber=0`)).toEqual([]);
      expect(await equipmentRows(`boardId=${board}&zoneNumber=2147483647`)).toEqual([]);
      const oldEquipmentZone: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number, deleted_at)
        VALUES ('recent-old-zone', $1, 3, now()) RETURNING id`, [board])).rows[0].id;
      const newEquipmentZone: string = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('recent-new-zone', $1, 3) RETURNING id`, [board])).rows[0].id;
      await pool.query(`INSERT INTO equipment_state_readings
        (board_id, zone_number, zone_id, equipment, state, device_time, received_at)
        VALUES ($1, 3, $2, 'fan', 'off', 1, now() - interval '8 days'),
          ($1, 3, $3, 'fan', 'on', 2, now() - interval '8 days'),
          ($1, 3, $2, 'fan', 'on', 3, now() - interval '1 day'),
          ($1, 3, NULL, 'fan', 'off', 4, now() - interval '1 day'),
          ($4, 4, $2, 'fan', 'on', 5, now() - interval '7 days 1 hour')`,
        [board, oldEquipmentZone, newEquipmentZone, otherBoard]);
      expect(await equipmentRows(`zoneId=${oldEquipmentZone}&equipment=fan`))
        .toEqual([[board, "3", "fan", "on"], [otherBoard, "4", "fan", "on"]]);
      expect(await equipmentRows(`zoneId=${newEquipmentZone}`)).toEqual([[board, "3", "fan", "on"]]);
      expect((await app.inject({ method: "GET", headers,
        url: `/internal/history/recent?kind=equipment&zoneId=${oldEquipmentZone}&boardId=${board}` })).statusCode).toBe(400);
      for(const table of ["humidity", "luminosity"])
        await pool.query(`INSERT INTO ${table} (device, sensor, zone, value, device_time, received_at)
          VALUES ('recent-history-board', 2, NULL, 11, 1, now() - interval '8 days'),
            ('recent-history-board', 2, NULL, 12, 2, now() - interval '1 day'),
            ('other-history-board', 2, NULL, 13, 3, now() - interval '1 day')`);
      for(const query of [
        "boardName=recent-history-board", "kind=moisture&boardName=recent-history-board",
        "kind=temperature&zoneNumber=1", "kind=temperature&sensorNumber=2", "kind=temperature&boardName=",
        "kind=temperature&boardName=recent-history-board&zoneNumber=1&sensorNumber=2",
        "kind=temperature&boardName=recent-history-board&sensorNumber=9007199254740992",
        "kind=temperature&boardName=recent-history-board&boardName=other-history-board",
      ])
        expect((await app.inject({ method: "GET", url: `/internal/history/recent?${query}`, headers })).statusCode).toBe(400);
      const measurementRows = async (kind: string, query: string) => {
        const result = await app.inject({ method: "GET", url: `/internal/history/recent?kind=${kind}&${query}`, headers });
        expect(result.statusCode).toBe(200);
        return result.body.trim().split("\n").map((line) => JSON.parse(line)).filter((item) => item.kind === kind);
      };
      expect((await measurementRows("temperature", "boardName=recent-history-board&zoneNumber=1"))
        .map((item) => item.data.value)).toEqual([21, 30, 31]);
      expect((await measurementRows("temperature", "boardName=recent-history-board&sensorNumber=2"))
        .map((item) => item.data.value)).toEqual([50]);
      for(const [kind, zoneValues] of [["humidity", [50, 60]], ["luminosity", [100, 200]]] as const)
      {
        expect((await measurementRows(kind, "boardName=recent-history-board&zoneNumber=1"))
          .map((item) => item.data.value)).toEqual(zoneValues);
        expect((await measurementRows(kind, "boardName=recent-history-board&sensorNumber=2"))
          .map((item) => item.data.value)).toEqual([11, 12]);
        expect((await measurementRows(kind, "boardName=missing-board")).length).toBe(0);
      }
      expect((await measurementRows("humidity", "boardName=recent-history-board"))
        .map((item) => item.data.value)).toEqual([50, 60, 11, 12]);
      const unusualBoardName = "board' OR true --";
      await pool.query(`INSERT INTO humidity (device, zone, value, device_time, received_at)
        VALUES ($1, 0, 15, 1, now() - interval '1 day')`, [unusualBoardName]);
      expect((await measurementRows("humidity", `boardName=${encodeURIComponent(unusualBoardName)}&zoneNumber=0`))
        .map((item) => item.data.value)).toEqual([15]);
      const oldZone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number, deleted_at)
        VALUES ('old-zone', $1, 1, now()) RETURNING id`, [board])).rows[0].id;
      const newZone = (await pool.query(`INSERT INTO zones (name, board_id, zone_number)
        VALUES ('new-zone', $1, 1) RETURNING id`, [board])).rows[0].id;
      for(const kind of ["temperature", "humidity", "luminosity"])
      {
        await pool.query(`INSERT INTO ${kind} (device, zone, zone_id, value, device_time, received_at)
          VALUES ('recent-history-board', 1, $1, 10, 1, now() - interval '9 days'),
            ('recent-history-board', 1, $1, 20, 2, now() - interval '8 days'),
            ('other-history-board', 2, $1, 30, 3, now() - interval '1 day'),
            ('recent-history-board', 1, $2, 40, 4, now() - interval '1 day'),
            ('recent-history-board', 1, NULL, 50, 5, now() - interval '1 day'),
            ('recent-history-board', 1, $1, 60, 6, now() + interval '1 day')`, [oldZone, newZone]);
        expect((await measurementRows(kind, `zoneId=${oldZone}`))
          .map((item) => [item.data.value, item.data.zone_id])).toEqual([[20, oldZone], [30, oldZone]]);
        expect((await measurementRows(kind, `zoneId=${newZone}`))
          .map((item) => item.data.value)).toEqual([40]);
        expect(await measurementRows(kind, "zoneId=9223372036854775807")).toEqual([]);
      }
      for(const query of [
        "kind=moisture&zoneId=1", "kind=temperature&zoneId=0", "kind=temperature&zoneId=9223372036854775808",
        `kind=temperature&zoneId=${oldZone}&zoneId=${newZone}`,
        `kind=temperature&zoneId=${oldZone}&boardName=recent-history-board`,
        `kind=temperature&zoneId=${oldZone}&zoneNumber=1`,
      ])
        expect((await app.inject({ method: "GET", url: `/internal/history/recent?${query}`, headers })).statusCode).toBe(400);
      await pool.query(`INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, device_time, received_at)
        VALUES ($1, 2147483648, 'fan', 'on', 1, now() - interval '1 day')`, [board]);
      expect(await equipmentRows(`boardId=${board}&zoneNumber=2147483648`))
        .toEqual([[board, "2147483648", "fan", "on"]]);
      await pool.query(`INSERT INTO temperature (device, sensor, zone, value, device_time, received_at)
        VALUES ('recent-history-board', 9007199254740991, NULL, 77, 1, now() - interval '1 day'),
          ('recent-history-board', NULL, 2147483648, 78, 2, now() - interval '1 day')`);
      expect((await measurementRows("temperature", "boardName=recent-history-board&sensorNumber=9007199254740991"))
        .map((item) => item.data.value)).toEqual([77]);
      expect((await measurementRows("temperature", "boardName=recent-history-board&zoneNumber=2147483648"))
        .map((item) => item.data.value)).toEqual([78]);
      await pool.query(`INSERT INTO plant_moisture
        (device, plant, sensor_id, value, watering_attempt, device_time, received_at)
        VALUES ('history-identity-board', NULL, 101, 11, 0, 1, now() - interval '9 days'),
          ('history-identity-board', NULL, 101, 12, 0, 2, now() - interval '8 days'),
          ('history-identity-board', NULL, 102, 13, 0, 3, now() - interval '8 days')`);
      const recentMoisture = await app.inject({ method: "GET", url: "/internal/history/recent?kind=moisture", headers });
      expect(recentMoisture.statusCode).toBe(200);
      expect(recentMoisture.body.trim().split("\n").map((line) => JSON.parse(line))
        .filter((item) => item.kind === "moisture" && item.data.device === "history-identity-board")
        .map((item) => [item.data.sensor_id, item.data.value])).toEqual([["101", 12], ["102", 13]]);
      const fullMoisture = await app.inject({ method: "GET", url: "/internal/history/full", headers });
      expect(fullMoisture.statusCode).toBe(200);
      expect(fullMoisture.body.trim().split("\n").map((line) => JSON.parse(line))
        .filter((item) => item.kind === "moisture" && item.data.device === "history-identity-board")
        .map((item) => item.data.sensor_id)).toEqual(["101", "101", "102"]);
      await expect(downloadHistory(pool, "recent", "equipment", { kind: "equipment", boardId: "" }).next())
        .rejects.toThrow("Invalid resource history filter");
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url: "/internal/history/recent", headers })).statusCode).toBe(403);
    }
    finally { await app.close(); }
  }, 30000);

  it("streams a consistent Full History download and releases interrupted snapshots", async () =>
  {
    const pool = createPool({ ...settings, database });
    const historyPool = createPool({ ...settings, database }, 7);
    const secret = "x".repeat(32);
    const app = await createServer(pool, secret, historyPool);
    try
    {
      const user = (await pool.query(`
        INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ('history-user', true, 'F', false) RETURNING id
      `)).rows[0].id;
      const roles = await pool.query("SELECT id FROM roles WHERE code = 'USER' AND deleted_at IS NULL");
      const role = roles.rows[0]?.id ?? (await pool.query("INSERT INTO roles (code) VALUES ('USER') RETURNING id")).rows[0].id;
      await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)", [user, role]);
      const board = (await pool.query(`
        INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ('full-history-board', 'environment', 'full-history-port', 1000000) RETURNING id
      `)).rows[0].id;
      const zone = (await pool.query("INSERT INTO zones (name, board_id, zone_number) VALUES ('full-history-zone', $1, 1) RETURNING id", [board])).rows[0].id;
      await pool.query("INSERT INTO devices (name, device_type, board_id, assigned_zone_id) VALUES ('full-history-device', 'fan', $1, $2)", [board, zone]);
      const plant = (await pool.query("INSERT INTO plants (name, device, plant) VALUES ('full-history-plant', 'full-history-board', 1) RETURNING id")).rows[0].id;
      await pool.query(`INSERT INTO temperature (device, zone, value, device_time, received_at)
        SELECT 'full-history-board', 1, 70 + n, n, '2020-01-01T00:00:00Z'::timestamptz + n * interval '1 minute'
        FROM generate_series(1, 300) n`);
      await pool.query("INSERT INTO humidity (device, zone, value, device_time) VALUES ('full-history-board', 1, 50, 1)");
      await pool.query("INSERT INTO luminosity (device, zone, value, device_time) VALUES ('full-history-board', 1, 100, 1)");
      await pool.query(`INSERT INTO plant_moisture
        (device, plant, value, watering_attempt, device_time, plant_id, calibration_dry, calibration_wet, moisture_percent)
        VALUES ('full-history-board', 1, 50, 0, 1, $1, 60, 40, 50)`, [plant]);
      await pool.query("INSERT INTO equipment_state_readings (board_id, zone_number, equipment, state, device_time) VALUES ($1, 1, 'fan', 'on', 1)", [board]);
      await pool.query("INSERT INTO window_position_readings (board_id, position, state, device_time) VALUES ($1, 'front', 'open', 1)", [board]);
      await pool.query("INSERT INTO connection_events (device, path, event) VALUES ('full-history-board', 'private-port', 'connected')");
      const before = (await pool.query(`
        INSERT INTO alerts (kind, message, opened_at)
        VALUES ('board', 'history-before-snapshot', '2020-01-01T00:00:00Z') RETURNING id
      `)).rows[0].id;
      const snapshot = downloadHistory(pool);
      const begin = await snapshot.next();
      expect(JSON.parse(begin.value)).toEqual({ type: "begin", version: 1, asOf: expect.any(String) });
      await pool.query("UPDATE alerts SET message = 'changed-after-snapshot' WHERE id = $1", [before]);
      const late = (await pool.query(`
        INSERT INTO alerts (kind, message, opened_at)
        VALUES ('board', 'backdated-after-snapshot', '2010-01-01T00:00:00Z') RETURNING id
      `)).rows[0].id;
      const lines = [];
      for await(const line of snapshot) lines.push(JSON.parse(line));
      expect(lines.at(-1)).toEqual({ type: "end" });
      for(const kind of ["board", "zone", "plant", "device", "temperature", "humidity", "luminosity", "moisture", "equipment", "window", "connection", "alert"])
        expect(lines.some((item) => item.type === "row" && item.kind === kind)).toBe(true);
      expect(lines).toContainEqual(expect.objectContaining({
        kind: "moisture", data: expect.objectContaining({ device: "full-history-board", plant_id: plant, moisture_percent: 50 }),
      }));
      expect(lines.filter((item) => item.kind === "temperature" && item.data.device === "full-history-board")).toHaveLength(300);
      const connection = lines.find((item) => item.kind === "connection" && item.data.device === "full-history-board");
      expect(connection.data).not.toHaveProperty("path");
      const alerts = lines.filter((item) => item.type === "row" && item.kind === "alert");
      expect(alerts).toContainEqual(expect.objectContaining({
        data: expect.objectContaining({ id: before, message: "history-before-snapshot", moisture_verified: false }),
      }));
      expect(alerts.some((item) => item.data.id === late)).toBe(false);

      const interrupted = downloadHistory(pool);
      await interrupted.next();
      await interrupted.return(undefined);
      expect(pool.totalCount - pool.idleCount).toBe(0);
      const sink = new Writable({ write(_chunk, _encoding, callback) { callback(new Error("client disconnected")); } });
      await expect(pipeline(Readable.from(downloadHistory(pool), { objectMode: false }), sink)).rejects.toThrow("client disconnected");
      await vi.waitFor(() => expect(pool.totalCount - pool.idleCount).toBe(0));

      const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": user };
      expect((await app.inject({ method: "GET", url: "/internal/history/full" })).statusCode).toBe(401);
      const connect = vi.spyOn(historyPool, "connect").mockRejectedValueOnce(new Error("history database unavailable"));
      const failure = await app.inject({ method: "GET", url: "/internal/history/full", headers });
      expect(failure.statusCode).toBe(503);
      expect(failure.json().error.code).toBe("database_unavailable");
      connect.mockRestore();
      const response = await app.inject({ method: "GET", url: "/internal/history/full", headers });
      expect(response.statusCode).toBe(200);
      expect(response.headers["content-type"]).toMatch(/^application\/x-ndjson/);
      expect(response.headers["cache-control"]).toBe("no-store");
      const downloaded = response.body.trim().split("\n").map((line) => JSON.parse(line));
      expect(downloaded[0]).toEqual({ type: "begin", version: 1, asOf: expect.any(String) });
      expect(downloaded.at(-1)).toEqual({ type: "end" });
      expect(downloaded).toContainEqual(expect.objectContaining({
        type: "row", kind: "alert", data: expect.objectContaining({ id: late, message: "backdated-after-snapshot" }),
      }));
      const address = await app.listen({ host: "127.0.0.1", port: 0 });
      await new Promise<void>((resolve, reject) => {
        const request = get(`${address}/internal/history/full`, { headers }, (response) => {
          response.once("data", (chunk: Buffer) => {
            try
            {
              expect(response.statusCode).toBe(200);
              expect(chunk.toString()).toContain('"type":"begin"');
              expect(chunk.toString()).not.toContain('"type":"end"');
              response.destroy();
              resolve();
            }
            catch(error) { response.destroy(); reject(error); }
          });
          response.once("error", reject);
        });
        request.once("error", reject);
      });
      await vi.waitFor(() => expect(historyPool.totalCount - historyPool.idleCount).toBe(0));
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [user]);
      expect((await app.inject({ method: "GET", url: "/internal/history/full", headers })).statusCode).toBe(403);
    }
    finally { await app.close(); }
    await expect(pool.query("SELECT 1")).rejects.toThrow();
    await expect(historyPool.query("SELECT 1")).rejects.toThrow();
  }, 30000);
});
