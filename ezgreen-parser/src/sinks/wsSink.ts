import { WebSocket, WebSocketServer } from "ws";
import type { Collector, DeviceSnapshot, DeviceStatusEvent } from "../collector.js";
import type { ConnectionRecord, ReadingRecord, ReadingSink, UnparsedRecord } from "./sink.js";
import type { ClientMessage, ServerMessage, WireDevice, WireTable } from "../ws/protocol.js";

export interface WsSinkOptions
{
  port: number;
  host?: string;
}

/**
 * Hosts a WebSocket server the web server connects to. Sends device status live and an
 * "invalidate" per table write; the web server re-reads the table from Postgres.
 * Must run after the PG sink so the row exists before the invalidate goes out.
 */
export class WsSink implements ReadingSink
{
  private readonly server: WebSocketServer;

  constructor(private readonly collector: Collector, options: WsSinkOptions)
  {
    this.server = new WebSocketServer({ port: options.port, host: options.host });

    this.server.on("listening", () => {
      console.info(`[ws] listening on ${options.host ?? "0.0.0.0"}:${options.port}`);
    });

    this.server.on("error", (err) => {
      console.error("[ws] server error:", err.message);
    });

    this.server.on("connection", (socket, req) => {
      console.info(`[ws] client connected from ${req.socket.remoteAddress}`);

      this.sendTo(socket, { type: "devices", devices: collector.snapshot().map(toWireDevice) });

      socket.on("message", (data) => void this.handleClientMessage(socket, data.toString()));
      socket.on("error", (err) => console.error("[ws] client error:", err.message));
      socket.on("close", () => console.info("[ws] client disconnected"));
    });

    collector.on("status", (event) => this.status(event));
  }

  reading(record: ReadingRecord): void
  {
    this.invalidate("readings", record.device);
  }

  unparsed(record: UnparsedRecord): void
  {
    this.invalidate("unparsed_messages", record.device);
  }

  connection(record: ConnectionRecord): void
  {
    this.invalidate("connection_events", record.device);
  }

  status(event: DeviceStatusEvent): void
  {
    this.broadcast({ type: "status", device: toWireDevice(event) });
  }

  close(): Promise<void>
  {
    for(const client of this.server.clients) client.close(1001, "parser shutting down");

    return new Promise((resolve) => {
      this.server.close(() => resolve());
    });
  }

  private invalidate(table: WireTable, device: string): void
  {
    this.broadcast({ type: "invalidate", table, device });
  }

  private async handleClientMessage(socket: WebSocket, raw: string): Promise<void>
  {
    let message: ClientMessage;

    try
    {
      message = JSON.parse(raw) as ClientMessage;
    }
    catch
    {
      console.warn("[ws] ignoring non-JSON client message");

      return;
    }

    if(message.type !== "send" || typeof message.device !== "string" || typeof message.command !== "string")
    {
      console.warn("[ws] ignoring malformed client message:", raw.slice(0, 200));

      return;
    }

    try
    {
      await this.collector.send(message.device, message.command);
      this.sendTo(socket, { type: "sendResult", id: message.id, ok: true });
    }
    catch(err)
    {
      this.sendTo(socket, { type: "sendResult", id: message.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  }

  private broadcast(message: ServerMessage): void
  {
    if(this.server.clients.size === 0) return;

    const payload = JSON.stringify(message);

    for(const client of this.server.clients)
    {
      if(client.readyState === WebSocket.OPEN) client.send(payload);
    }
  }

  private sendTo(socket: WebSocket, message: ServerMessage): void
  {
    if(socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
}

function toWireDevice(source: DeviceSnapshot | DeviceStatusEvent): WireDevice
{
  return { device: source.device, path: source.path, status: source.status, wasConnected: source.wasConnected };
}
