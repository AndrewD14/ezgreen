import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer } from "node:http";
import { NotificationClient, type ParserNotification } from "../../src/notifications/client.js";
import { EventProcessor } from "../../src/notifications/eventProcessor.js";
import type { ReadingRecord, ReadingSink } from "../../src/sinks/sink.js";

const notificationSecret = "test-parser-notification-secret-0123456789";
const reading: ReadingRecord = {
  device: "board", key: "plantMoisture:1", kind: "plantMoisture", line: "pm;1;225;0;1",
  message: { kind: "plantMoisture", plant: 1, value: 2.25, wateringAttempt: 0, timestamp: 1 },
  receivedAt: new Date("2026-01-01T00:00:00Z"),
};

function database(write: ReadingSink["reading"]): ReadingSink
{
  return { reading: write, unparsed: () => {}, connection: () => {}, close: async () => {} };
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("notification processing", () =>
{
  it("does not store or publish receipt acknowledgements as readings", async () =>
  {
    const write = vi.fn();
    const send = vi.fn();
    const processor = new EventProcessor(database(write), { send });
    expect(await processor.reading({ ...reading, key: "acknowledged", kind: "acknowledged", line: "ok",
      message: { kind: "acknowledged" } })).toBe(true);
    expect(await processor.reading({ ...reading, key: "configurationRequested", kind: "configurationRequested", line: "ready",
      message: { kind: "configurationRequested" } })).toBe(true);
    expect(write).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("sends a change only after a successful write", async () =>
  {
    let finish!: () => void;
    const written = new Promise<void>((resolve) => { finish = resolve; });
    const send = vi.fn();
    const processor = new EventProcessor(database(() => written), { send });
    const processing = processor.reading(reading);

    expect(send).not.toHaveBeenCalled();
    finish();
    await processing;
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "change", board: "board", kind: "plantMoisture", key: "plantMoisture:1", item: reading.message,
    }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "status", component: "database", state: "connected" }));
  });

  it("persists and reports cfgok as configuration completion", async () =>
  {
    const write = vi.fn().mockResolvedValue(true);
    const send = vi.fn();
    const processor = new EventProcessor(database(write), { send });
    const configured: ReadingRecord = {
      ...reading,
      key: "configurationComplete",
      kind: "configurationComplete",
      line: "cfgok",
      message: { kind: "configurationComplete" },
    };

    expect(await processor.reading(configured, "b52cf608-77e5-4e06-9562-19c66f3394c2")).toBe(true);
    expect(write).toHaveBeenCalledWith(configured, "b52cf608-77e5-4e06-9562-19c66f3394c2");
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "change", board: "board", kind: "configurationComplete",
      key: "configurationComplete", item: { kind: "configurationComplete" },
    }));
  });

  it("sends an alert rather than a change after a database failure", async () =>
  {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn();
    const processor = new EventProcessor(database(async () => { throw Object.assign(new Error("database down"), { code: "ECONNRESET" }); }), { send });
    await processor.reading(reading);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "alert", source: "database", board: "board", key: "plantMoisture:1",
    }));
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "status", component: "database", state: "disconnected" }));
    expect(send.mock.calls.some(([event]) => event.type === "change")).toBe(false);
  });

  it("does not notify unchanged readings and reports stored board errors as alerts", async () =>
  {
    const write = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    const send = vi.fn();
    const processor = new EventProcessor(database(write), { send });
    await processor.reading(reading);
    expect(send).not.toHaveBeenCalled();
    const errorRecord: ReadingRecord = {
      ...reading, key: "error:P007", kind: "error", line: "P007;1",
      message: {
        kind: "error", scope: "plant", code: "P007", description: "Sensor disconnected",
        plant: 1, pump: null, target: null, targetId: null, detail: null,
      },
    };
    await processor.reading(errorRecord);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "alert", source: "board", board: "board", detail: errorRecord.message,
    }));
  });

  it("does not report a live database as disconnected for a constraint failure", async () =>
  {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn();
    const processor = new EventProcessor(database(async () => { throw Object.assign(new Error("constraint"), { code: "23502" }); }), { send });
    processor.databaseLink(true);
    send.mockClear();
    await processor.reading(reading);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({ type: "alert", source: "database" }));
    expect(send.mock.calls.some(([event]) => event.type === "status" && event.state === "disconnected")).toBe(false);
  });

  it("preserves the recovery event ID on repeated committed notifications", async () =>
  {
    const send = vi.fn();
    const processor = new EventProcessor(database(() => true), { send });
    const id = "93a4c484-3ec9-4a40-a3bc-756464d473e2";
    await processor.reading(reading, id);
    await processor.reading(reading, id);
    const changes = send.mock.calls.map(([event]) => event).filter((event) => event.type === "change");
    expect(changes).toHaveLength(2);
    expect(changes.map((event) => event.eventId)).toEqual([id, id]);
  });

  it("drops timed-out notifications without waiting or retrying", async () =>
  {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const request = vi.fn((_url: URL, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
    }));
    vi.stubGlobal("fetch", request);
    const client = new NotificationClient("http://127.0.0.1:8781/internal/parser/events", notificationSecret, 25);
    const event: ParserNotification = {
      type: "status", component: "database", state: "disconnected", at: "2026-01-01T00:00:00Z",
      eventId: "93a4c484-3ec9-4a40-a3bc-756464d473e2",
    };

    expect(client.send(event)).toBeUndefined();
    await vi.waitFor(() => expect(log).toHaveBeenCalled());
    expect(request).toHaveBeenCalledOnce();
    expect(request.mock.calls[0][1]).toMatchObject({
      headers: { "x-ezgreen-parser-secret": notificationSecret },
      redirect: "error",
      body: JSON.stringify(event),
    });
    expect(() => new NotificationClient("http://192.0.2.1:8781/internal/parser/events", notificationSecret)).toThrow("loopback");
    expect(() => new NotificationClient("http://127.0.0.1:8781/internal/parser/events", undefined)).toThrow("PARSER_NOTIFICATION_SECRET");
    expect(() => new NotificationClient("http://127.0.0.1:8781/internal/parser/events", "short")).toThrow("PARSER_NOTIFICATION_SECRET");
    expect(() => new NotificationClient("http://127.0.0.1:8781/internal/parser/events", `${notificationSecret} `)).toThrow("PARSER_NOTIFICATION_SECRET");
  });

  it("posts the event to a loopback controller", async () =>
  {
    let received: unknown;
    let receivedSecret: string | string[] | undefined;
    const server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        received = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        receivedSecret = request.headers["x-ezgreen-parser-secret"];
        response.writeHead(204);
        response.end();
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      const event: ParserNotification = { type: "status", component: "database", state: "connected", at: "2026-01-01T00:00:00Z" };
      new NotificationClient(`http://127.0.0.1:${address.port}/internal/parser/events`, notificationSecret).send(event);
      await vi.waitFor(() => expect(received).toEqual({
        ...event, eventId: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/),
      }));
      expect(receivedSecret).toBe(notificationSecret);
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
