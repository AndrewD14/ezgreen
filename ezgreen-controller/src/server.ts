import fastify, { LogController } from "fastify";
import websocket from "@fastify/websocket";
import type pg from "pg";
import { authorizeDeveloper } from "./authorization.ts";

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
  return app;
}
