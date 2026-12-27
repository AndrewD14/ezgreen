import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { databaseSettings } from "../../ezgreen-parser/scripts/database.mjs";
import { createPool } from "../src/db.ts";
import { createServer } from "../src/server.ts";
import { authorize } from "../src/authorization.ts";

const enabled = process.env.RUN_DATABASE_INTEGRATION === "1";
const parserRoot = fileURLToPath(new URL("../../ezgreen-parser/", import.meta.url));

describe.skipIf(!enabled)("PostgreSQL authorization", () =>
{
  const database = `controller_${randomUUID().replaceAll("-", "")}_e2e`;
  let settings: ReturnType<typeof databaseSettings>;
  let admin: pg.Client;
  let created = false;

  beforeAll(async () =>
  {
    try { process.loadEnvFile(join(parserRoot, ".env")); }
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
      cwd: parserRoot, env: { ...process.env, PGDB: database }, encoding: "utf8",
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
      const migration = await readFile(join(parserRoot, "sql", "migrations", "012_application_role_names.sql"), "utf8");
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
      await pool.query("UPDATE app_users SET enabled = false WHERE id = $1", [id("developer")]);
      expect((await request(id("developer"))).statusCode).toBe(403);
      expect((await acknowledge(alertId("open issue"), id("developer"))).statusCode).toBe(403);
      expect((await notifications(id("developer"), "PUT", { enabled: true })).statusCode).toBe(403);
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
});
