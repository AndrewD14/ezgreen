import { randomUUID } from "node:crypto";
import type { CommandOutcomeRecord, ConnectionRecord, ControllerEventResult, ReadingRecord, ReadingSink, UnparsedRecord } from "../sinks/sink.js";
import type { ParserControllerClient } from "./client.js";

export class ControllerEventSink implements ReadingSink
{
  constructor(private readonly controller: ParserControllerClient)
  {
  }

  reading(record: ReadingRecord, eventId?: string): Promise<boolean | ControllerEventResult>
  {
    if(record.message.kind === "sensorTest") return Promise.resolve(false);
    return this.controller.submitEvent({ id: eventId ?? randomUUID(), type: "reading", record });
  }

  async unparsed(record: UnparsedRecord, eventId?: string): Promise<void | ControllerEventResult>
  {
    const result = await this.controller.submitEvent({ id: eventId ?? randomUUID(), type: "unparsed", record });
    if(typeof result !== "boolean") return result;
  }

  async connection(record: ConnectionRecord, eventId?: string): Promise<void | ControllerEventResult>
  {
    const result = await this.controller.submitEvent({ id: eventId ?? randomUUID(), type: "connection", record });
    if(typeof result !== "boolean") return result;
  }

  commandOutcome(record: CommandOutcomeRecord, eventId?: string): Promise<boolean | ControllerEventResult>
  {
    return this.controller.submitEvent({ id: eventId ?? randomUUID(), type: "commandOutcome", record });
  }

  async close(): Promise<void>
  {
  }
}
