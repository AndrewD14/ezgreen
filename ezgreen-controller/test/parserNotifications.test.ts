import { describe, expect, it, vi } from "vitest";
import { createPool } from "../src/db.ts";
import { createServer } from "../src/server.ts";

const websiteSecret = "website-secret-".padEnd(32, "w");
const parserSecret = "parser-notification-".padEnd(32, "n");
const eventId = "93a4c484-3ec9-4a40-a3bc-756464d473e2";
const at = "2026-01-01T00:00:00.000Z";

describe("parser notification boundary", () =>
{
  it("authenticates, validates the envelope, and never acknowledges unimplemented processing", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query");
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const url = "/internal/parser/events";
    const status = { eventId, type: "status", component: "database", state: "disconnected", at };
    const headers = { "x-ezgreen-parser-secret": parserSecret };
    try
    {
      for(const identity of [{}, { "x-ezgreen-parser-secret": websiteSecret },
        { "x-ezgreen-parser-secret": [parserSecret, parserSecret] }])
      {
        expect((await app.inject({ method: "POST", url, headers: identity, payload: status })).statusCode).toBe(401);
      }
      const valid = [
        status,
        { eventId, type: "status", component: "board", board: "p1", state: "connected",
          path: "serial", wasConnected: true, at },
        { eventId, type: "change", board: "p1", kind: "plantMoisture", key: "plantMoisture:1",
          item: { kind: "plantMoisture", plant: 1, value: 42, wateringAttempt: 0, timestamp: 1 }, at },
        { eventId, type: "alert", source: "database", board: "p1", kind: "plantMoisture",
          key: "plantMoisture:1", message: "Database write failed", at },
      ];
      for(const payload of valid)
      {
        const response = await app.inject({ method: "POST", url, headers, payload });
        expect(response.statusCode).toBe(503);
        expect(response.json().error.message).toBe("Parser notification processing is not implemented");
      }
      for(const payload of [
        {}, { ...status, eventId: "bad" }, { ...status, at: "invalid" }, { ...status, extra: true },
        { ...status, state: "unknown" }, { ...valid[2], item: { kind: "humidity" } },
      ])
      {
        expect((await app.inject({ method: "POST", url, headers, payload })).statusCode).toBe(400);
      }
      const large = await app.inject({ method: "POST", url, headers,
        payload: { ...status, padding: "x".repeat(65536) } });
      expect(large.statusCode).toBe(413);
      expect(query).not.toHaveBeenCalled();
    }
    finally { await app.close(); }
  });

  it("rejects malformed board error details before accessing the database", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const connect = vi.spyOn(pool, "connect");
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const detail = { kind: "error", scope: "plant", code: "P007", description: "Sensor disconnected",
      plant: 1, pump: null, target: null, targetId: null, detail: null };
    const event = { eventId, type: "alert", source: "board", board: "p1", kind: "error",
      key: "error:P007", message: detail.description, detail, at };
    try
    {
      for(const payload of [
        { ...event, key: "error:P008" },
        { ...event, message: "Other message" },
        { ...event, detail: { ...detail, scope: "window" } },
        { ...event, detail: { ...detail, plant: 2147483648 } },
        { ...event, detail: { ...detail, target: "fan" } },
        { ...event, detail: { ...detail, detail: "\0" } },
        { ...event, detail: { ...detail, extra: true } },
      ])
      {
        expect((await app.inject({ method: "POST", url: "/internal/parser/events",
          headers: { "x-ezgreen-parser-secret": parserSecret }, payload })).statusCode).toBe(400);
      }
      expect(connect).not.toHaveBeenCalled();
    }
    finally { await app.close(); }
  });

  it("reports an unconfigured endpoint as unavailable", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const app = await createServer(pool, websiteSecret);
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: {} });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.message).toBe("Parser notifications are not configured");
    }
    finally { await app.close(); }
  });
});
