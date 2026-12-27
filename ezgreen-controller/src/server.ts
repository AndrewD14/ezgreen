import fastify from "fastify";
import websocket from "@fastify/websocket";
import type pg from "pg";

export async function createServer(pool: pg.Pool)
{
  const app = fastify({
    logger: { redact: ["req.headers.authorization", "req.headers.x-ezgreen-secret"] },
  });
  await app.register(websocket);
  app.addHook("onClose", async () => { await pool.end(); });
  app.get("/health", async () => ({ status: "ok" }));
  return app;
}
