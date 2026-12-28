import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer } from "node:http";
import { NotificationClient, type ParserNotification } from "../../src/notifications/client.js";
import { EventProcessor } from "../../src/notifications/eventProcessor.js";
import { messageKey, parseMessage } from "../../src/serial/serialProtocol.js";

const notificationSecret = "test-parser-notification-secret-0123456789";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Controller notification client", () =>
{
  it("does not duplicate notifications already handled by the Controller", async () =>
  {
    const outcome = { changed: true, notificationsHandled: true as const };
    const sink = {
      reading: vi.fn().mockResolvedValue(outcome),
      unparsed: vi.fn().mockResolvedValue(outcome),
      connection: vi.fn().mockResolvedValue(outcome),
      close: vi.fn(),
    };
    const notifications = vi.fn();
    const consoleSink = { reading: vi.fn(), unparsed: vi.fn(), connection: vi.fn(), close: vi.fn() };
    const processor = new EventProcessor(sink, { send: notifications }, consoleSink);
    const at = new Date("2026-01-01T00:00:00.000Z");
    const message = parseMessage("pm;1;4200;0;123");
    expect(await processor.reading({
      device: "board", key: messageKey(message), kind: message.kind,
      line: "pm;1;4200;0;123", message, receivedAt: at,
    })).toBe(true);
    expect(await processor.unparsed({
      device: "board", path: "port", line: "bad", reason: "invalid", receivedAt: at, gapMs: 1, chunkBytes: 3,
    })).toBe(true);
    expect(await processor.connection({ device: "board", path: "port", event: "connected", at })).toBe(true);
    expect(notifications.mock.calls.map(([event]) => event.type)).toEqual(["status"]);
    expect(consoleSink.reading).toHaveBeenCalledOnce();
    expect(consoleSink.unparsed).toHaveBeenCalledOnce();
    expect(consoleSink.connection).toHaveBeenCalledOnce();
  });

  it("orders initialization failure and recovery notifications for the same board", () =>
  {
    vi.useFakeTimers();
    try
    {
      vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
      const send = vi.fn();
      const processor = new EventProcessor(null, { send });
      processor.initializationStatus({ device: "board", state: "failed", message: "Failed", notices: [] });
      processor.initializationStatus({ device: "board", state: "initialized", message: null, notices: [] });
      expect(send.mock.calls.map(([event]) => [event.state, event.at])).toEqual([
        ["failed", "2026-01-01T00:00:00.000Z"], ["initialized", "2026-01-01T00:00:00.001Z"],
      ]);
    }
    finally { vi.useRealTimers(); }
  });

  it("rejects timed-out notifications after one attempt", async () =>
  {
    const request = vi.fn((_url: URL, options: RequestInit) => new Promise<Response>((_resolve, reject) => {
      options.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
    }));
    vi.stubGlobal("fetch", request);
    const client = new NotificationClient("http://127.0.0.1:8781/internal/parser/events", notificationSecret, 25);
    const event: ParserNotification = {
      type: "status", component: "board", board: "board", state: "disconnected", path: "/dev/board",
      wasConnected: true, at: "2026-01-01T00:00:00Z",
      eventId: "93a4c484-3ec9-4a40-a3bc-756464d473e2",
    };

    await expect(client.send(event)).rejects.toThrow("timeout");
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
      const event: ParserNotification = {
        type: "status", component: "board", board: "board", state: "connected", path: "/dev/board",
        wasConnected: false, at: "2026-01-01T00:00:00Z",
      };
      await new NotificationClient(`http://127.0.0.1:${address.port}/internal/parser/events`, notificationSecret).send(event);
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

  it("propagates Controller rejection so the recovery queue can retry", async () =>
  {
    const server = createServer((_request, response) => {
      response.writeHead(503, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: "unavailable" }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      const event: ParserNotification = {
        type: "status", component: "controller", state: "disconnected", at: "2026-01-01T00:00:00Z",
      };
      await expect(new NotificationClient(`http://127.0.0.1:${address.port}/events`, notificationSecret).send(event))
        .rejects.toThrow("HTTP 503");
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
