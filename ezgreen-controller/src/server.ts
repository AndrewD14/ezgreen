import fastify, { LogController } from "fastify";
import websocket from "@fastify/websocket";
import type pg from "pg";
import { authorize, validDatabaseId } from "./authorization.ts";
import { databaseFailure } from "./errors.ts";

interface OpenAlert
{
  id: string;
  kind: string;
  category: string | null;
  message: string;
  alarmId: string | null;
  boardId: string | null;
  deviceId: string | null;
  plantId: string | null;
  zoneId: string | null;
  measurement: "temperature" | "humidity" | "luminosity" | "moisture" | null;
  readingValue: number | null;
  rangeLow: number | null;
  rangeHigh: number | null;
  openedAt: Date;
  acknowledgedAt: Date | null;
}

interface AlertHistory extends OpenAlert
{
  closedAt: Date | null;
  closingReason: string | null;
  acknowledgedBy: string | null;
}

const alertColumns = `a.id, a.kind, a.category, a.message, a.alarm_id AS "alarmId",
  a.board_id AS "boardId", a.device_id AS "deviceId", a.plant_id AS "plantId",
  a.zone_id AS "zoneId", alarms.measurement, a.reading_value AS "readingValue",
  a.range_low AS "rangeLow", a.range_high AS "rangeHigh",
  a.opened_at AS "openedAt", a.acknowledged_at AS "acknowledgedAt"`;

export async function createServer(pool: pg.Pool, websiteSecret: string)
{
  const app = fastify({
    logger: { redact: ["req.headers.authorization", "req.headers.x-ezgreen-secret"] },
    logController: new LogController({ disableRequestLogging: true }),
  });
  await app.register(websocket);
  app.addHook("onClose", async () => { await pool.end(); });
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/internal/me", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    return { userId };
  });
  app.get("/internal/me/temperature-unit", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    let rows: { unit: "F" | "C" }[];
    try
    {
      rows = (await pool.query<{ unit: "F" | "C" }>(
        "SELECT temperature_unit AS unit FROM app_users WHERE id = $1 AND enabled AND deleted_at IS NULL", [userId],
      )).rows;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!rows[0]) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
    return { unit: rows[0].unit };
  });
  app.get("/internal/alerts/open", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const query = request.query;
    const before = query && typeof query === "object" && "before" in query ? query.before : undefined;
    if(before !== undefined && !validDatabaseId(before))
    {
      return reply.code(400).send({ error: { code: "validation", message: "Invalid alert cursor" } });
    }
    try
    {
      const { rows } = await pool.query<OpenAlert>(`
        SELECT ${alertColumns}
        FROM alerts a LEFT JOIN alarms ON alarms.id = a.alarm_id
        WHERE a.closed_at IS NULL AND ($1::bigint IS NULL OR a.id < $1::bigint)
        ORDER BY a.id DESC
        LIMIT 51
      `, [before ?? null]);
      const alerts = rows.slice(0, 50);
      const last = alerts.at(-1);
      if(rows.length > 50 && !last) throw new Error("Missing alert pagination cursor");
      return { alerts, nextBefore: rows.length > 50 && last ? last.id : null };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get("/internal/alerts/history", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const query = request.query;
    const before = query && typeof query === "object" && "before" in query ? query.before : undefined;
    if(before !== undefined && !validDatabaseId(before))
    {
      return reply.code(400).send({ error: { code: "validation", message: "Invalid alert cursor" } });
    }
    try
    {
      const { rows } = await pool.query<AlertHistory>(`
        SELECT ${alertColumns}, a.closed_at AS "closedAt", a.closing_reason AS "closingReason",
          a.acknowledged_by AS "acknowledgedBy"
        FROM alerts a LEFT JOIN alarms ON alarms.id = a.alarm_id
        WHERE ($1::bigint IS NULL OR a.id < $1::bigint)
        ORDER BY a.id DESC
        LIMIT 51
      `, [before ?? null]);
      const alerts = rows.slice(0, 50);
      const last = alerts.at(-1);
      if(rows.length > 50 && !last) throw new Error("Missing alert pagination cursor");
      return { alerts, nextBefore: rows.length > 50 && last ? last.id : null };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.put("/internal/me/temperature-unit", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!body || typeof body !== "object" || Array.isArray(body) || !("unit" in body) ||
      (body.unit !== "F" && body.unit !== "C"))
    {
      return reply.code(400).send({ error: { code: "validation", message: "Unit must be F or C" } });
    }
    let rows: { unit: "F" | "C" }[];
    try
    {
      rows = (await pool.query<{ unit: "F" | "C" }>(`
        UPDATE app_users SET temperature_unit = $1, updated_at = now()
        WHERE id = $2 AND enabled AND deleted_at IS NULL RETURNING temperature_unit AS unit
      `, [body.unit, userId])).rows;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!rows[0]) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
    return { unit: rows[0].unit };
  });
  return app;
}
