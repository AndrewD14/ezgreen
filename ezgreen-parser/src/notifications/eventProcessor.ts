import type { ConnectionRecord, ReadingRecord, ReadingSink, UnparsedRecord } from "../sinks/sink.js";
import type { DeviceErrorEvent, DeviceStatusEvent } from "../collector.js";
import type { NotificationPublisher } from "./client.js";

export class EventProcessor
{
  private databaseState: "connected" | "disconnected" | null = null;

  constructor(
    private readonly database: ReadingSink | null,
    private readonly notifications: NotificationPublisher,
    private readonly consoleSink?: ReadingSink,
  ) {}

  get databaseLinkState(): "connected" | "disconnected" | null
  {
    return this.databaseState;
  }

  databaseLink(connected: boolean): void
  {
    const state = connected ? "connected" : "disconnected";

    if(this.databaseState === state) return;
    this.databaseState = state;
    this.notifications.send({ type: "status", component: "database", state, at: new Date().toISOString() });
  }

  boardStatus(event: DeviceStatusEvent): void
  {
    this.notifications.send({
      type: "status", component: "board", board: event.device, state: event.status, path: event.path,
      wasConnected: event.wasConnected, at: new Date().toISOString(),
    });
  }

  deviceError(event: DeviceErrorEvent): void
  {
    console.error(`[${event.device}] ${event.path}: ${event.error.message}`);
    this.notifications.send({
      type: "alert", source: "serial", board: event.device, kind: "serial", key: event.path,
      message: "Serial connection error", at: new Date().toISOString(),
    });
  }

  async reading(record: ReadingRecord, eventId?: string): Promise<boolean>
  {
    if(record.message.kind === "ready" || record.message.kind === "acknowledged" ||
      record.message.kind === "configurationRequested") return true;
    const stored = await this.write(record.device, record.kind, record.key, (database) => database.reading(record, eventId));

    if(stored === null) return false;
    if(stored === false) return true;
    const at = record.receivedAt.toISOString();

    if(record.message.kind === "error")
    {
      this.notifications.send({
        type: "alert", source: "board", board: record.device, kind: record.kind, key: record.key,
        message: record.message.description, detail: record.message, at, eventId,
      });
    }
    else
    {
      this.notifications.send({
        type: "change", board: record.device, kind: record.kind, key: record.key, item: record.message, at, eventId,
      });
    }
    await this.consoleSink?.reading(record);
    return true;
  }

  async unparsed(record: UnparsedRecord, eventId?: string): Promise<boolean>
  {
    const stored = await this.write(record.device, "unparsed", "diagnostic", (database) => database.unparsed(record, eventId));

    if(stored === null) return false;
    this.notifications.send({
      type: "change", board: record.device, kind: "unparsed", key: "diagnostic",
      item: { reason: record.reason, path: record.path }, at: record.receivedAt.toISOString(), eventId,
    });
    await this.consoleSink?.unparsed(record);
    return true;
  }

  async connection(record: ConnectionRecord, eventId?: string): Promise<boolean>
  {
    const stored = await this.write(record.device, "connection", record.event, (database) => database.connection(record, eventId));

    if(stored === null) return false;
    this.notifications.send({
      type: "change", board: record.device, kind: "connection", key: record.event,
      item: { event: record.event, path: record.path }, at: record.at.toISOString(), eventId,
    });
    await this.consoleSink?.connection(record);
    return true;
  }

  private async write(
    board: string,
    kind: string,
    key: string,
    operation: (database: ReadingSink) => Promise<void | boolean> | void | boolean,
  ): Promise<void | boolean | null>
  {
    if(!this.database)
    {
      this.databaseLink(false);
      this.notifications.send({
        type: "alert", source: "database", board, kind, key,
        message: "Database is not configured; data was not stored", at: new Date().toISOString(),
      });
      return null;
    }

    try
    {
      const result = await operation(this.database);

      if(result !== false) this.databaseLink(true);
      return result;
    }
    catch(error)
    {
      if(isConnectionFailure(error)) this.databaseLink(false);
      console.error("[pg] write failed:", error instanceof Error ? error.message : error);
      this.notifications.send({
        type: "alert", source: "database", board, kind, key,
        message: "Database write failed or its outcome is unknown", at: new Date().toISOString(),
      });
      return null;
    }
  }

}

function isConnectionFailure(error: unknown): boolean
{
  if(!(error instanceof Error) || !("code" in error) || typeof error.code !== "string") return false;
  return error.code.startsWith("08") ||
    ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND", "57P01", "57P02", "57P03", "57P04"].includes(error.code);
}
