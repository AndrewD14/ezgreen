import { messageKey, parseLegacyZoneInfo, parseMessage } from "../serial/serialProtocol.js";
import type { BoardType } from "../serial/boardType.js";
import type { ConnectionRecord, ReadingRecord, UnparsedRecord } from "../sinks/sink.js";
import { validPlantId } from "../sinks/sink.js";

export type RecoveryEvent =
  | { id: string; type: "reading"; record: ReadingRecord }
  | { id: string; type: "unparsed"; record: UnparsedRecord }
  | { id: string; type: "connection"; record: ConnectionRecord };

function object(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function timestamp(value: unknown): Date
{
  if(typeof value !== "string") throw new Error("Invalid recovery timestamp");
  const date = new Date(value);
  if(!Number.isFinite(date.getTime()) || date.toISOString() !== value) throw new Error("Invalid recovery timestamp");
  return date;
}

function text(value: unknown): value is string
{
  return typeof value === "string";
}

function nonnegative(value: unknown): value is number
{
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function decodeRecoveryEvent(serialized: string): RecoveryEvent
{
  const value: unknown = JSON.parse(serialized);
  if(!object(value) || typeof value.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value.id) ||
    !object(value.record))
    throw new Error("Invalid recovery event");
  const record = value.record;
  if(!text(record.device)) throw new Error("Invalid recovery device");
  if(value.type === "reading")
  {
    if(!text(record.key) || !text(record.kind) || !text(record.line) || !object(record.message))
      throw new Error("Invalid recovery reading");
    const line = record.line;
    const legacyCfgok = line === "cfgok" && record.key === "ready" && record.kind === "ready" &&
      record.message.kind === "ready" && Object.keys(record.message).length === 1;
    const boardTypes: (BoardType | undefined)[] = [undefined, "plant", "environment", "window"];
    const expected = JSON.stringify(record.message);
    const message = [...boardTypes.map((type) => parseMessage(line, type)), parseLegacyZoneInfo(line)]
      .find((candidate) => candidate !== null && (legacyCfgok
        ? candidate.kind === "configurationComplete"
        : JSON.stringify(candidate) === expected));
    if(!message || (!legacyCfgok && message.kind !== record.kind) ||
      (!legacyCfgok && messageKey(message) !== record.key) ||
      message.kind === "unknown" || message.kind === "acknowledged" ||
      message.kind === "configurationRequested")
      throw new Error("Recovery reading no longer matches the protocol");
    if(record.plantId !== undefined && (message.kind !== "plantMoisture" || !validPlantId(record.plantId)))
      throw new Error("Invalid recovery plant identity");
    const receivedAt = timestamp(record.receivedAt);
    return {
      id: value.id, type: "reading",
      record: { ...record, device: record.device, key: messageKey(message), kind: message.kind, line: record.line, message, receivedAt },
    };
  }
  if(value.type === "unparsed")
  {
    if(!text(record.path) || !text(record.line) || !text(record.reason) ||
      !nonnegative(record.gapMs) || !nonnegative(record.chunkBytes) || !Number.isInteger(record.chunkBytes))
      throw new Error("Invalid recovery diagnostic");
    const receivedAt = timestamp(record.receivedAt);
    return {
      id: value.id, type: "unparsed",
      record: { ...record, device: record.device, path: record.path, line: record.line, reason: record.reason,
        receivedAt, gapMs: record.gapMs, chunkBytes: record.chunkBytes },
    };
  }
  if(value.type === "connection")
  {
    if(!text(record.path) || (record.event !== "connected" && record.event !== "disconnected"))
      throw new Error("Invalid recovery connection");
    const at = timestamp(record.at);
    return { id: value.id, type: "connection", record: { ...record, device: record.device, path: record.path, event: record.event, at } };
  }
  throw new Error("Invalid recovery event type");
}
