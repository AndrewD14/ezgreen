import { randomUUID } from "node:crypto";
import type { CommandOutcomeRecord, ConnectionRecord, ControllerEventResult, ReadingRecord, ReadingSink, UnparsedRecord } from "../sinks/sink.js";
import type { DeviceErrorEvent, DeviceStatusEvent } from "../collector.js";
import type { NotificationPublisher } from "./client.js";
import { ControllerTransportError } from "../controller/client.js";
import type { StatusRecord } from "../recovery/record.js";
import type { TemperatureScheduleObservation } from "../scheduleObservation.js";

export class EventProcessor
{
  private controllerState: "connected" | "disconnected" | null = null;
  private readonly statusTimes = new Map<string, number>();

  constructor(
    private readonly eventSink: ReadingSink | null,
    private readonly notifications: NotificationPublisher,
    private readonly consoleSink?: ReadingSink,
  ) {}

  get controllerLinkState(): "connected" | "disconnected" | null
  {
    return this.controllerState;
  }

  controllerLink(connected: boolean): void
  {
    const state = connected ? "connected" : "disconnected";

    if(this.controllerState === state) return;
    this.controllerState = state;
    this.notify({ type: "status", component: "controller", state, at: new Date().toISOString() });
  }

  boardStatus(event: DeviceStatusEvent): void
  {
    this.notify({
      type: "status", component: "board", board: event.device, state: event.status, path: event.path,
      wasConnected: event.wasConnected, at: new Date().toISOString(),
    });
  }

  deviceError(event: DeviceErrorEvent): void
  {
    console.error(`[${event.device}] ${event.path}: ${event.error.message}`);
    this.notify({
      type: "alert", source: "serial", board: event.device, kind: "serial", key: event.path,
      message: "Serial connection error", at: new Date().toISOString(),
    });
  }

  initializationIssue(event: { device: string; message: string }): void
  {
    console.error(`[${event.device}] ${event.message}`);
  }

  initializationStatus(event: { device: string; state: "initialized" | "failed"; message: string | null; notices: string[];
    boardId?: string; scheduleObservation?: TemperatureScheduleObservation }): StatusRecord
  {
    const timestamp = Math.max(Date.now(), (this.statusTimes.get(event.device) ?? 0) + 1);
    this.statusTimes.set(event.device, timestamp);
    return { device: event.device, component: "initialization", state: event.state,
      message: event.message, notices: event.notices, at: new Date(timestamp).toISOString(),
      ...(event.boardId ? { boardId: event.boardId } : {}),
      ...(event.scheduleObservation ? { scheduleObservation: event.scheduleObservation } : {}) };
  }

  dailyScheduleStatus(event: { device: string; state: "updated" | "failed"; message: string | null; notices: string[];
    boardId?: string; scheduleObservation?: TemperatureScheduleObservation }): StatusRecord
  {
    const timestamp = Math.max(Date.now(), (this.statusTimes.get(event.device) ?? 0) + 1);
    this.statusTimes.set(event.device, timestamp);
    if(event.message) console.error(`[${event.device}] Daily schedule: ${event.message}`);
    for(const notice of event.notices) console.error(`[${event.device}] Daily schedule: ${notice}`);
    return { device: event.device, component: "dailySchedule", state: event.state,
      message: event.message, notices: event.notices, at: new Date(timestamp).toISOString(),
      ...(event.boardId ? { boardId: event.boardId } : {}),
      ...(event.scheduleObservation ? { scheduleObservation: event.scheduleObservation } : {}) };
  }

  async status(record: StatusRecord, eventId?: string): Promise<boolean>
  {
    try
    {
      const { device, ...status } = record;
      await this.notifications.send({ type: "status", board: device, ...status, eventId: eventId ?? randomUUID() });
      return true;
    }
    catch(error)
    {
      console.error("[controller] status submission failed:", error instanceof Error ? error.message : error);
      return false;
    }
  }

  async reading(record: ReadingRecord, eventId?: string): Promise<boolean>
  {
    if(record.message.kind === "acknowledged" || record.message.kind === "configurationRequested" ||
      record.message.kind === "sensorTest") return true;
    const id = eventId ?? randomUUID();
    const stored = await this.write(record.device, record.kind, record.key, (eventSink) => eventSink.reading(record, id));

    if(stored === null) return false;
    if(stored === false) return true;
    if(typeof stored === "object")
    {
      if(stored.changed) await this.consoleSink?.reading(record);
      return true;
    }
    const at = record.receivedAt.toISOString();

    if(record.message.kind === "error")
    {
      await this.notifications.send({
        type: "alert", source: "board", board: record.device, kind: record.kind, key: record.key,
        message: record.message.description,
        detail: { ...record.message, plant: null,
          sensorId: record.message.scope === "plant" ? record.message.plant : null },
        at, eventId: id,
      });
    }
    else if(record.message.kind !== "deviceInfo")
    {
      await this.notifications.send({
        type: "change", board: record.device, kind: record.kind, key: record.key, item: record.message, at, eventId: id,
      });
    }
    await this.consoleSink?.reading(record);
    return true;
  }

  async unparsed(record: UnparsedRecord, eventId?: string): Promise<boolean>
  {
    const id = eventId ?? randomUUID();
    const stored = await this.write(record.device, "unparsed", "diagnostic", (eventSink) => eventSink.unparsed(record, id));

    if(stored === null) return false;
    if(typeof stored === "object")
    {
      await this.consoleSink?.unparsed(record);
      return true;
    }
    await this.notifications.send({
      type: "change", board: record.device, kind: "unparsed", key: "diagnostic",
      item: { reason: record.reason, path: record.path }, at: record.receivedAt.toISOString(), eventId: id,
    });
    await this.consoleSink?.unparsed(record);
    return true;
  }

  async connection(record: ConnectionRecord, eventId?: string): Promise<boolean>
  {
    const id = eventId ?? randomUUID();
    const stored = await this.write(record.device, "connection", record.event, (eventSink) => eventSink.connection(record, id));

    if(stored === null) return false;
    if(typeof stored === "object")
    {
      await this.consoleSink?.connection(record);
      return true;
    }
    await this.notifications.send({
      type: "change", board: record.device, kind: "connection", key: record.event,
      item: { event: record.event, path: record.path }, at: record.at.toISOString(), eventId: id,
    });
    await this.consoleSink?.connection(record);
    return true;
  }

  async commandOutcome(record: CommandOutcomeRecord, eventId?: string): Promise<boolean>
  {
    const id = eventId ?? randomUUID();
    const stored = await this.write(record.device, "commandOutcome", record.operation, (eventSink) => {
      if(!eventSink.commandOutcome) throw new Error("Controller command outcome sink is unavailable");
      return eventSink.commandOutcome(record, id);
    });
    if(stored === null) return false;
    await this.consoleSink?.commandOutcome?.(record);
    return true;
  }

  private async write(
    board: string,
    kind: string,
    key: string,
    operation: (eventSink: ReadingSink) => Promise<void | boolean | ControllerEventResult> | void | boolean | ControllerEventResult,
  ): Promise<void | boolean | ControllerEventResult | null>
  {
    if(!this.eventSink)
    {
      this.controllerLink(false);
      await this.notifications.send({
        type: "alert", source: "database", board, kind, key,
        message: "Controller API is unavailable; event was not accepted", at: new Date().toISOString(),
      });
      return null;
    }

    try
    {
      const result = await operation(this.eventSink);
      this.controllerLink(true);
      return result;
    }
    catch(error)
    {
      this.controllerLink(!(error instanceof ControllerTransportError));
      console.error("[controller] event submission failed:", error instanceof Error ? error.message : error);
      await this.notifications.send({
        type: "alert", source: "database", board, kind, key,
        message: "Controller could not accept the event", at: new Date().toISOString(),
      });
      return null;
    }
  }

  private notify(event: Parameters<NotificationPublisher["send"]>[0]): void
  {
    void Promise.resolve(this.notifications.send(event)).catch((error: unknown) => {
      console.error("[controller] notification failed:", error instanceof Error ? error.message : error);
    });
  }
}
