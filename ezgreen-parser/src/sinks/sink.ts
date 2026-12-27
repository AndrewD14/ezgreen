import type { ParsedMessage } from "../serial/serialProtocol.js";

export interface ReadingRecord
{
  device: string;
  /** Grouping key from messageKey(): kind + zone/sensor/plant. */
  key: string;
  kind: ParsedMessage["kind"];
  line: string;
  message: ParsedMessage;
  receivedAt: Date;
}

export interface UnparsedRecord
{
  device: string;
  path: string;
  line: string;
  reason: string;
  receivedAt: Date;
  /** Silence before the OS read that delivered this line; large values indicate a host read stall. */
  gapMs: number;
  chunkBytes: number;
}

export type ConnectionEventKind = "connected" | "disconnected";

export interface ConnectionRecord
{
  device: string;
  path: string;
  event: ConnectionEventKind;
  at: Date;
}

/** Return false for an unchanged reading; reject on failure to stop later sinks. */
export interface ReadingSink
{
  reading(record: ReadingRecord, eventId?: string): Promise<void | boolean> | void | boolean;
  unparsed(record: UnparsedRecord, eventId?: string): Promise<void> | void;
  connection(record: ConnectionRecord, eventId?: string): Promise<void> | void;
  close(): Promise<void>;
}
