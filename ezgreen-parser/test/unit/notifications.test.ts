import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer } from "node:http";
import { NotificationClient, type ParserNotification } from "../../src/notifications/client.js";
import { EventProcessor } from "../../src/notifications/eventProcessor.js";
import { messageKey, parseMessage } from "../../src/serial/serialProtocol.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecoveryJournal } from "../../src/recovery/journal.js";
import { RecoveryQueue } from "../../src/recovery/queue.js";
import { ControllerEventSink } from "../../src/controller/eventSink.js";
import { ParserControllerClient } from "../../src/controller/client.js";

const notificationSecret = "test-parser-notification-secret-0123456789";

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

describe("Controller notification client", () =>
{
  it("does not publish a direct sensor test reply as a stored change", async () =>
  {
    const controller = new ParserControllerClient("http://127.0.0.1:8781", notificationSecret);
    const submit = vi.spyOn(controller, "submitEvent");
    const sink = new ControllerEventSink(controller);
    const send = vi.fn();
    const processor = new EventProcessor(sink, { send });
    const message = parseMessage("cs;725;42", "plant");
    const record = { device: "board", key: messageKey(message), kind: message.kind,
      line: "cs;725;42", message, receivedAt: new Date("2026-01-01T00:00:00Z") };

    expect(await processor.reading(record)).toBe(true);
    expect(processor.controllerLinkState).toBeNull();
    expect(await sink.reading(record)).toBe(false);
    expect(submit).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it("submits command outcomes through the Controller event sink without a second notification", async () =>
  {
    const controller = new ParserControllerClient("http://127.0.0.1:8781", notificationSecret);
    const submit = vi.spyOn(controller, "submitEvent").mockResolvedValue({
      changed: true, notificationsHandled: true,
    });
    const notifications = vi.fn();
    const processor = new EventProcessor(new ControllerEventSink(controller), { send: notifications });
    const record = {
      device: "board", boardId: "7", operation: "test" as const, command: "sa", outcome: "timeout" as const,
      at: new Date("2026-01-01T00:00:00.000Z"),
    };

    expect(await processor.commandOutcome(record)).toBe(true);
    expect(submit).toHaveBeenCalledWith(expect.objectContaining({ type: "commandOutcome", record }));
    expect(notifications).toHaveBeenCalledTimes(1);
    expect(notifications).toHaveBeenCalledWith(expect.objectContaining({ type: "status", component: "controller" }));
  });

  it("reports plant sensor IDs separately from legacy plant numbers", async () =>
  {
    const sink = {
      reading: vi.fn().mockResolvedValue(true),
      unparsed: vi.fn(), connection: vi.fn(), close: vi.fn(),
    };
    const send = vi.fn();
    const processor = new EventProcessor(sink, { send });
    const message = parseMessage("P007;42");
    expect(await processor.reading({ device: "board", key: messageKey(message), kind: message.kind,
      line: "P007;42", message, receivedAt: new Date("2026-01-01T00:00:00Z") })).toBe(true);
    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      type: "alert", detail: expect.objectContaining({ code: "P007", plant: null, sensorId: 42 }),
    }));
  });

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
      const failed = processor.initializationStatus({ device: "board", state: "failed", message: "Failed", notices: [] });
      const initialized = processor.initializationStatus({ device: "board", state: "initialized", message: null, notices: [] });
      const daily = processor.dailyScheduleStatus({ device: "board", state: "updated", message: null, notices: [] });
      vi.setSystemTime(new Date("2025-12-31T23:59:59.000Z"));
      const failedAgain = processor.initializationStatus({ device: "board", state: "failed", message: "Failed", notices: [] });
      expect([failed, initialized, daily, failedAgain].map((event) => [event.state, event.at])).toEqual([
        ["failed", "2026-01-01T00:00:00.000Z"], ["initialized", "2026-01-01T00:00:00.001Z"],
        ["updated", "2026-01-01T00:00:00.002Z"], ["failed", "2026-01-01T00:00:00.003Z"],
      ]);
      expect(send).not.toHaveBeenCalled();
    }
    finally { vi.useRealTimers(); }
  });

  it("preserves status event IDs and reports failed delivery for recovery", async () =>
  {
    const send = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const processor = new EventProcessor(null, { send });
    const record = processor.dailyScheduleStatus({ device: "board", state: "updated", message: null, notices: [] });
    const id = "93a4c484-3ec9-4a40-a3bc-756464d473e2";
    expect(await processor.status(record, id)).toBe(false);
    expect(await processor.status(record, id)).toBe(true);
    expect(send.mock.calls.map(([event]) => event.eventId)).toEqual([id, id]);
    expect(log).toHaveBeenCalledOnce();
  });

  it("retries status delivery from the journal after a Controller outage and restart", async () =>
  {
    const path = await mkdtemp(join(tmpdir(), "ezgreen-status-recovery-test-"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const send = vi.fn().mockRejectedValue(new Error("offline"));
    const processor = new EventProcessor(null, { send });
    const event = { id: randomUUID(), type: "status" as const, record: processor.initializationStatus({
      device: "board", state: "failed", message: "Configuration failed", notices: [],
    }) };
    const journal = await RecoveryJournal.open(path, async () => {});
    const queue = new RecoveryQueue(journal, (item) => item.type === "status"
      ? processor.status(item.record, item.id) : Promise.reject(new Error("Unexpected event")), vi.fn(), 60000);
    try
    {
      await queue.stage(event);
      await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
      await queue.close();
      const reopened = await RecoveryJournal.open(path, async () => {});
      send.mockResolvedValue(undefined);
      const next = new RecoveryQueue(reopened, (item) => item.type === "status"
        ? processor.status(item.record, item.id) : Promise.reject(new Error("Unexpected event")), vi.fn(), 60000);
      try
      {
        next.retry();
        await vi.waitFor(async () => expect(await reopened.entries()).toHaveLength(0));
        expect(send.mock.calls.map(([notification]) => notification.eventId)).toEqual([event.id, event.id]);
        expect(log).toHaveBeenCalledOnce();
      }
      finally { await next.close(); }
    }
    finally
    {
      await queue.close();
      await rm(path, { recursive: true, force: true });
    }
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
