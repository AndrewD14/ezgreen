import { randomUUID } from "node:crypto";
import type { ConnectionRecord, ReadingRecord, ReadingSink, UnparsedRecord } from "../sinks/sink.js";
import type { ParserControllerClient } from "./client.js";

export class ControllerEventSink implements ReadingSink
{
  constructor(private readonly controller: ParserControllerClient)
  {
  }

  reading(record: ReadingRecord, eventId?: string): Promise<boolean>
  {
    return this.controller.submitEvent({ id: eventId ?? randomUUID(), type: "reading", record });
  }

  unparsed(record: UnparsedRecord, eventId?: string): Promise<void>
  {
    return this.controller.submitEvent({ id: eventId ?? randomUUID(), type: "unparsed", record }).then(() => undefined);
  }

  connection(record: ConnectionRecord, eventId?: string): Promise<void>
  {
    return this.controller.submitEvent({ id: eventId ?? randomUUID(), type: "connection", record }).then(() => undefined);
  }

  async close(): Promise<void>
  {
  }
}
