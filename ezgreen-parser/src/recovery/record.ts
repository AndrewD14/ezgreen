import { ENVIRONMENT_ERRORS, messageKey, parseLegacyTypedZoneInfo, parseLegacyZoneHeat, parseLegacyZoneInfo, parseMessage, type ErrorMessage } from "../serial/serialProtocol.js";
import type { BoardType } from "../serial/boardType.js";
import type { ConnectionRecord, ReadingRecord, UnparsedRecord } from "../sinks/sink.js";
import { hasZoneIdentity, validMoistureCalibration, validPlantId } from "../sinks/sink.js";
import { validTemperatureScheduleObservation, type TemperatureScheduleObservation } from "../scheduleObservation.js";

export type StatusRecord =
  | { device: string; component: "initialization"; state: "initialized" | "failed";
      message: string | null; notices: string[]; at: string; boardId?: string; scheduleObservation?: TemperatureScheduleObservation }
  | { device: string; component: "dailySchedule"; state: "updated" | "failed";
      message: string | null; notices: string[]; at: string; boardId?: string; scheduleObservation?: TemperatureScheduleObservation };

export type RecoveryEvent =
  | { id: string; type: "reading"; record: ReadingRecord }
  | { id: string; type: "unparsed"; record: UnparsedRecord }
  | { id: string; type: "connection"; record: ConnectionRecord }
  | { id: string; type: "status"; record: StatusRecord };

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

function legacyTemperatureError(line: string): ErrorMessage | null
{
  if(line !== "E022" && line !== "E023") return null;
  return { kind: "error", scope: "environment", code: line, description: ENVIRONMENT_ERRORS[line].description,
    plant: null, pump: null, target: null, targetId: null, detail: null };
}

function legacyLightingError(line: string): ErrorMessage | null
{
  const message = parseMessage(line, "environment");
  if(message.kind !== "error" || message.code !== "E027") return null;
  return { ...message, description: "Sensor-based automatic lighting was disabled; set the zone to timer mode" };
}

export function decodeRecoveryEvent(serialized: string): RecoveryEvent
{
  const value: unknown = JSON.parse(serialized);
  if(!object(value) || typeof value.id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value.id) ||
    !object(value.record))
    throw new Error("Invalid recovery event");
  const record = value.record;
  if(!text(record.device)) throw new Error("Invalid recovery device");
  if(value.type === "status")
  {
    if(!record.device || record.device.includes("\0") ||
      (record.component !== "initialization" && record.component !== "dailySchedule") ||
      (record.state !== "failed" && record.state !== (record.component === "initialization" ? "initialized" : "updated")) ||
      (record.message !== null && typeof record.message !== "string") ||
      (record.state === "failed" ? !record.message || record.message.includes("\0") : record.message !== null) ||
      !Array.isArray(record.notices) ||
      !record.notices.every((notice: unknown) => typeof notice === "string" && notice.length > 0 && !notice.includes("\0")) ||
      typeof record.at !== "string" || record.at.startsWith("0000") ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(record.at) ||
      !Number.isFinite(Date.parse(record.at)) ||
      new Date(record.at).toISOString() !== (record.at.length === 20 ? record.at.replace("Z", ".000Z") : record.at) ||
      (record.boardId !== undefined && !validPlantId(record.boardId)) ||
      (record.scheduleObservation !== undefined && (record.state === "failed" ||
        !validTemperatureScheduleObservation(record.scheduleObservation) ||
        (record.boardId !== undefined && record.boardId !== record.scheduleObservation.boardId))) ||
      Object.keys(record).some((key) => !["device", "component", "state", "message", "notices", "at", "boardId", "scheduleObservation"].includes(key)))
      throw new Error("Invalid recovery status");
    const notices: string[] = record.notices;
    const base = { ...record, device: record.device, message: record.message, notices, at: record.at };
    if(record.component === "initialization")
    {
      if(record.state !== "initialized" && record.state !== "failed") throw new Error("Invalid recovery status");
      return { id: value.id, type: "status", record: { ...base, component: record.component, state: record.state } };
    }
    if(record.state !== "updated" && record.state !== "failed") throw new Error("Invalid recovery status");
    return { id: value.id, type: "status", record: { ...base, component: record.component, state: record.state } };
  }
  if(value.type === "reading")
  {
    if(!text(record.key) || !text(record.kind) || !text(record.line) || !object(record.message))
      throw new Error("Invalid recovery reading");
    const line = record.line;
    const legacyCfgok = line === "cfgok" && record.key === "ready" && record.kind === "ready" &&
      record.message.kind === "ready" && Object.keys(record.message).length === 1;
    const boardTypes: (BoardType | undefined)[] = [undefined, "plant", "environment", "window"];
    const expected = JSON.stringify(record.message);
    const message = [...boardTypes.map((type) => parseMessage(line, type)), parseLegacyZoneInfo(line),
      parseLegacyTypedZoneInfo(line), parseLegacyZoneHeat(line), legacyTemperatureError(line), legacyLightingError(line)]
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
    if(record.moistureCalibration !== undefined && (message.kind !== "plantMoisture" ||
      !validPlantId(record.plantId) || !validMoistureCalibration(record.moistureCalibration)))
      throw new Error("Invalid recovery moisture calibration");
    if(record.zoneId !== undefined && (!hasZoneIdentity(message) || !validPlantId(record.zoneId)))
      throw new Error("Invalid recovery zone identity");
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
