import fastify, { LogController } from "fastify";
import websocket from "@fastify/websocket";
import type pg from "pg";
import { authorizeDeveloper } from "./authorization.ts";
import { databaseFailure } from "./errors.ts";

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
    const userId = await authorizeDeveloper(request, reply, pool, websiteSecret);
    if(userId === null) return reply;
    return { userId };
  });
  app.get("/internal/me/temperature-unit", async (request, reply) => {
    const userId = await authorizeDeveloper(request, reply, pool, websiteSecret);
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
  app.put("/internal/me/temperature-unit", async (request, reply) => {
    const userId = await authorizeDeveloper(request, reply, pool, websiteSecret);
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
