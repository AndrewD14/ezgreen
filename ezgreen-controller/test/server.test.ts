import { describe, expect, it } from "vitest";
import { createPool } from "../src/db.ts";
import { createServer } from "../src/server.ts";

describe("controller service", () =>
{
  it("serves liveness on an actual IPv4 loopback listener and closes its pool", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const app = await createServer(pool, "x".repeat(32));
    try
    {
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if(!address || typeof address === "string") throw new Error("Expected a TCP listener");
      expect(address.address).toBe("127.0.0.1");
      const response = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: "ok" });
      expect((await app.inject({ method: "GET", url: "/unknown" })).statusCode).toBe(404);
    }
    finally
    {
      await app.close();
    }
    await expect(pool.query("SELECT 1")).rejects.toThrow();
  });

  it("authenticates and validates parser event submissions", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const parserSecret = "parser-secret-for-controller-tests-012345";
    const app = await createServer(pool, "x".repeat(32), pool, null, parserSecret);
    try
    {
      const unauthorized = await app.inject({ method: "POST", url: "/internal/parser/events", payload: {} });
      expect(unauthorized.statusCode).toBe(401);
      const invalid = await app.inject({
        method: "POST",
        url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret },
        payload: {
          eventId: "not-an-id", type: "connection",
          record: { device: "plant-board", path: "/dev/ttyP1", event: "connected", at: "2026-01-01T00:00:00.000Z" },
        },
      });
      expect(invalid.statusCode).toBe(400);
    }
    finally
    {
      await app.close();
    }
  });
});
