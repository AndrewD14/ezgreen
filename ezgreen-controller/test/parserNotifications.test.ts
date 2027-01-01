import { describe, expect, it, vi } from "vitest";
import { createPool } from "../src/db.ts";
import { createServer } from "../src/server.ts";
import { TopicHub } from "../src/topics.ts";

const websiteSecret = "website-secret-".padEnd(32, "w");
const parserSecret = "parser-notification-".padEnd(32, "n");
const eventId = "93a4c484-3ec9-4a40-a3bc-756464d473e2";
const at = "2026-01-01T00:00:00.000Z";

describe("parser notification boundary", () =>
{
  it("serves board registry data only to the authenticated parser", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{
      id: "12", name: "plant-board", type: "plant", portPath: "/dev/ttyP1",
      baudRate: 1000000, enabled: true, maintenanceDisabled: false,
    }] } as never);
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    try
    {
      const unauthorized = await app.inject({ method: "GET", url: "/internal/parser/boards" });
      expect(unauthorized.statusCode).toBe(401);
      expect(query).not.toHaveBeenCalled();

      const response = await app.inject({ method: "GET", url: "/internal/parser/boards",
        headers: { "x-ezgreen-parser-secret": parserSecret } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ boards: [{
        id: "12", name: "plant-board", type: "plant", portPath: "/dev/ttyP1",
        baudRate: 1000000, enabled: true, maintenanceDisabled: false,
      }] });
      expect(query).toHaveBeenCalledWith(expect.stringContaining("FROM boards WHERE deleted_at IS NULL"));
    }
    finally { await app.close(); }
  });

  it("authenticates status events and rejects malformed or unsupported notifications", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query");
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const url = "/internal/parser/events";
    const status = { eventId, type: "status", component: "controller", state: "disconnected", at };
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
      ];
      for(const payload of valid)
      {
        const response = await app.inject({ method: "POST", url, headers, payload });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ accepted: true });
      }
      for(const payload of [
        {}, { ...status, eventId: "bad" }, { ...status, at: "invalid" }, { ...status, extra: true },
        { ...status, state: "unknown" },
        { eventId, type: "alert", source: "unsupported", board: "p1", kind: "serial",
          key: "serial", message: "Failed", at },
        { eventId, type: "change", board: "p1", kind: "unsupported", key: "other",
          item: { kind: "unsupported" }, at },
        { eventId, type: "change", board: "p1", kind: "connection", key: "connected",
          item: { event: "connected", path: "serial", extra: true }, at },
        { eventId, type: "change", board: "p1", kind: "waterLevel", key: "waterLevel:1",
          item: { kind: "waterLevel", sensor: -1, value: 42, timestamp: 1 }, at },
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

  it.each(["database", "serial"] as const)("stores %s alerts before publishing and accepts exact retries", async (source) =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const statements: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        statements.push(sql);
        if(sql.includes("INSERT INTO parser_notification_receipts"))
          return { rows: [{ event_id: eventId }], rowCount: 1 };
        if(sql.includes("INSERT INTO alerts"))
          return { rows: [{ id: "81" }], rowCount: 1 };
        return { rows: [], rowCount: 0 };
      }),
      release: vi.fn(),
    };
    vi.spyOn(pool, "connect").mockResolvedValue(client as never);
    const publish = vi.spyOn(TopicHub.prototype, "publish").mockImplementation(async () => {
      expect(statements).toContain("COMMIT");
    });
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const event = { eventId, type: "alert", source, board: "p1", kind: source === "serial" ? "serial" : "reading",
      key: source === "serial" ? "/dev/ttyP1" : "plantMoisture:1",
      message: source === "serial" ? "Serial connection error" : "Controller could not accept the event", at };
    const headers = { "x-ezgreen-parser-secret": parserSecret };
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events", headers, payload: event });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual({ accepted: true });
      expect(statements).toContain("BEGIN");
      expect(statements).toContain("COMMIT");
      expect(statements.some((sql) => sql.includes("INSERT INTO alerts"))).toBe(true);
      expect(publish).toHaveBeenCalledWith(["alert"], "81");

      const duplicateClient = {
        query: vi.fn(async (sql: string) => {
          if(sql.includes("INSERT INTO parser_notification_receipts")) return { rows: [], rowCount: 0 };
          if(sql.startsWith("SELECT payload =")) return { rows: [{ matches: true }], rowCount: 1 };
          return { rows: [], rowCount: 0 };
        }),
        release: vi.fn(),
      };
      vi.spyOn(pool, "connect").mockResolvedValue(duplicateClient as never);
      const retry = await app.inject({ method: "POST", url: "/internal/parser/events", headers, payload: event });
      expect(retry.statusCode).toBe(200);
      expect(duplicateClient.query).not.toHaveBeenCalledWith(expect.stringContaining("INSERT INTO alerts"), expect.anything());
      expect(publish).toHaveBeenCalledTimes(1);
    }
    finally { await app.close(); }
  });

  it("rejects parser alert ID reuse with different content", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const client = {
      query: vi.fn(async (sql: string) => sql.startsWith("SELECT payload =")
        ? { rows: [{ matches: false }], rowCount: 1 } : { rows: [], rowCount: 0 }),
      release: vi.fn(),
    };
    vi.spyOn(pool, "connect").mockResolvedValue(client as never);
    const publish = vi.spyOn(TopicHub.prototype, "publish").mockResolvedValue();
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret },
        payload: { eventId, type: "alert", source: "serial", board: "p1", kind: "serial",
          key: "/dev/ttyP1", message: "Serial connection error", at } });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("conflict");
      expect(publish).not.toHaveBeenCalled();
      expect(client.release).toHaveBeenCalledWith(false);
    }
    finally { await app.close(); }
  });

  it("persists accepted command outcomes and refreshes diagnostics", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const statements: { sql: string; params?: unknown[] }[] = [];
    const client = {
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        statements.push({ sql, params });
        return { rows: [], rowCount: sql.includes("INSERT INTO ingestion_receipts") ? 1 : 0 };
      }),
      release: vi.fn(),
    };
    vi.spyOn(pool, "connect").mockResolvedValue(client as never);
    vi.spyOn(pool, "query").mockResolvedValue({ rows: [], rowCount: 0 } as never);
    const publish = vi.spyOn(TopicHub.prototype, "publish").mockResolvedValue();
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const event = { eventId, type: "commandOutcome", record: {
      device: "p1", boardId: "7", operation: "test", command: "sp;7",
      outcome: "timeout", at,
    } };
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: event });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ accepted: true, changed: true, notificationsHandled: true });
      expect(statements.find(({ sql }) => sql.includes("INSERT INTO parser_command_outcomes"))?.params)
        .toEqual([eventId, "p1", "7", "test", "sp;7", "timeout", null, new Date(at)]);
      expect(publish).toHaveBeenCalledWith(["diagnostics"]);
      expect(client.release).toHaveBeenCalledWith(false);
    }
    finally { await app.close(); }
  });

  it("accepts a water-level change only after verifying its committed row and refreshes plants", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ stored: true }] } as never);
    const publish = vi.spyOn(TopicHub.prototype, "publish").mockResolvedValue();
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const event = { eventId, type: "change", board: "p1", kind: "waterLevel", key: "waterLevel:1",
      item: { kind: "waterLevel", sensor: 1, value: 4.2, timestamp: 1700000000 }, at };
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: event });
      expect(response.statusCode).toBe(200);
      expect(query).toHaveBeenCalledWith(expect.stringContaining("water_level_readings"),
        ["p1", 1, 4.2, 1700000000, at]);
      expect(publish).toHaveBeenCalledWith(["plant"], undefined);
    }
    finally { await app.close(); }
  });

  it("does not publish an uncommitted water-level change", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ stored: false }] } as never);
    const publish = vi.spyOn(TopicHub.prototype, "publish").mockResolvedValue();
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const event = { eventId, type: "change", board: "p1", kind: "waterLevel", key: "waterLevel:1",
      item: { kind: "waterLevel", sensor: 1, value: 4.2, timestamp: 1700000000 }, at };
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: event });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe("conflict");
      expect(publish).not.toHaveBeenCalled();
    }
    finally { await app.close(); }
  });

  it("verifies plant moisture by database sensor ID without a 32-bit limit", async () =>
  {
    const sensorId = 4294967296;
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ stored: true, plantId: "123" }] } as never);
    const publish = vi.spyOn(TopicHub.prototype, "publish").mockResolvedValue();
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const event = { eventId, type: "change", board: "p1", kind: "plantMoisture",
      key: `plantMoisture:${sensorId}`,
      item: { kind: "plantMoisture", plant: sensorId, value: 2.4, wateringAttempt: 0, timestamp: 1700000000 }, at };
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: event });
      expect(response.statusCode).toBe(200);
      expect(query).toHaveBeenCalledWith(expect.stringContaining("sensor_id = $2::bigint"),
        ["p1", sensorId, 2.4, 0, 1700000000, at]);
      expect(publish).toHaveBeenCalledWith(["plant", "plant/123"], "123");
    }
    finally { await app.close(); }
  });

  it("verifies sa replies using receive time without inventing a device timestamp", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ stored: true }] } as never);
    const publish = vi.spyOn(TopicHub.prototype, "publish").mockResolvedValue();
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const item = { kind: "windowAutomatic", frontOpen: true, frontClose: false, sideOpen: true,
      sideClose: false, topOpen: false, topClose: true };
    const event = { eventId, type: "change", board: "w1", kind: "windowAutomatic", key: "windowAutomatic", item, at };
    try
    {
      const response = await app.inject({ method: "POST", url: "/internal/parser/events",
        headers: { "x-ezgreen-parser-secret": parserSecret }, payload: event });
      expect(response.statusCode).toBe(200);
      expect(query).toHaveBeenCalledWith(expect.stringContaining("r.device_time IS NULL"),
        ["w1", true, false, true, false, false, true, at]);
      expect(publish).toHaveBeenCalledWith(["environment"], undefined);
    }
    finally { await app.close(); }
  });

  it("rejects malformed board error details before accessing the database", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const connect = vi.spyOn(pool, "connect");
    const app = await createServer(pool, websiteSecret, pool, null, parserSecret);
    const detail = { kind: "error", scope: "plant", code: "P007", description: "Sensor disconnected",
      plant: null, sensorId: 1, pump: null, target: null, targetId: null, detail: null };
    const event = { eventId, type: "alert", source: "board", board: "p1", kind: "error",
      key: "error:P007", message: detail.description, detail, at };
    try
    {
      for(const payload of [
        { ...event, key: "error:P008" },
        { ...event, message: "Other message" },
        { ...event, detail: { ...detail, scope: "window" } },
        { ...event, detail: { ...detail, plant: 2147483648 } },
        { ...event, detail: { ...detail, sensorId: Number.MAX_SAFE_INTEGER + 1 } },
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
