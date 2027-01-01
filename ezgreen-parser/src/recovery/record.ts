import { ENVIRONMENT_ERRORS, messageKey, parseLegacyTypedZoneInfo, parseLegacyZoneHeat, parseLegacyZoneInfo, parseMessage,
  type ErrorMessage, type ParsedMessage } from "../serial/serialProtocol.js";
import type { BoardType } from "../serial/boardType.js";
import type { CommandOutcomeRecord, ConnectionRecord, ReadingRecord, UnparsedRecord } from "../sinks/sink.js";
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
  | { id: string; type: "commandOutcome"; record: CommandOutcomeRecord }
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

function parsedMessage(value: unknown): value is ParsedMessage
{
  if(!object(value)) return false;
  switch(value.kind)
  {
    case "plantMoisture": case "sensorTest": case "waterLevel": case "humidity": case "light": case "temperature":
    case "zoneTemperature": case "zoneHumidity": case "zoneLight": case "zoneFan": case "zoneHeat":
    case "zoneHumidifier": case "zoneLightState": case "windowState": case "windowAutomatic": case "deviceInfo":
    case "acknowledged": case "configurationRequested": case "configurationComplete": case "defaultConfiguration":
    case "error": case "unknown":
      return true;
    default:
      return false;
  }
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

const legacyPlantDescriptions: Record<string, string> = {
  P001: "Plant not found",
  P003: "Water pump not found",
  P004: "Plant does not have the specified water pump assigned",
  P005: "Moisture sensor for plant not found",
  P006: "Moisture sensor reading failed its range check",
  P007: "Moisture sensor is disconnected or open",
  P008: "Moisture sensor voltage is high or shorted to voltage",
  P009: "Moisture sensor voltage is low or shorted to ground",
  P010: "Watering attempts exceeded the threshold; watering is disabled for the plant",
  P011: "Unable to add plant; maximum plant count reached",
  P012: "Unable to add plant; plant number already exists",
  P014: "Unable to add water-level sensor; sensor number already exists",
  P016: "Unable to add water pump; pump number already exists",
  P017: "Unable to update plant; plant not found",
  P018: "Unable to assign water valve; plant not found",
};

const legacyEnvironmentDescriptions: Record<string, string> = {
  E003: "Unable to add zone; zone number already exists",
  E004: "Fan not found",
  E005: "Unable to add fan; maximum fan count reached",
  E006: "Unable to add fan; fan number already exists",
  E007: "Heater not found",
  E008: "Unable to add heater; maximum heater count reached",
  E009: "Unable to add heater; heater number already exists",
  E010: "Humidifier not found",
  E011: "Unable to add humidifier; maximum humidifier count reached",
  E012: "Unable to add humidifier; humidifier number already exists",
  E014: "Unable to add humidity/temperature sensor; maximum sensor count reached",
  E015: "Unable to add humidity/temperature sensor; sensor number already exists",
  E016: "Luminosity sensor not found",
  E017: "Unable to add luminosity sensor; maximum sensor count reached",
  E018: "Unable to add luminosity sensor; sensor number already exists",
  E019: "Light not found",
  E020: "Unable to add light; maximum light count reached",
  E021: "Unable to add light; light number already exists",
  E025: "Unable to read luminosity sensor",
  E026: "Automatic heating, cooling, or humidity control was disabled because no valid sensor reading was available",
};

function legacyErrorDescription(line: string, board: BoardType, descriptions: Record<string, string>): ErrorMessage | null
{
  const message = parseMessage(line, board);
  if(message.kind !== "error" || !Object.hasOwn(descriptions, message.code)) return null;
  return { ...message, description: descriptions[message.code] };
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
      parseLegacyTypedZoneInfo(line), parseLegacyZoneHeat(line), legacyTemperatureError(line), legacyLightingError(line),
      legacyErrorDescription(line, "plant", legacyPlantDescriptions),
      legacyErrorDescription(line, "environment", legacyEnvironmentDescriptions)]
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
  if(value.type === "commandOutcome")
  {
    const outcomes = ["written", "writeFailed", "reply", "boardError", "timeout", "disconnected"];
    const message = record.message;
    if(!record.device || record.device.includes("\0") ||
      (record.boardId !== undefined && !validPlantId(record.boardId)) ||
      (record.operation !== "write" && record.operation !== "test") ||
      !text(record.command) || !record.command || /[\r\n\0]/.test(record.command) ||
      !outcomes.includes(String(record.outcome)) ||
      (record.operation === "write" && record.outcome !== "written" && record.outcome !== "writeFailed") ||
      (record.operation === "test" && (record.outcome === "written" || record.outcome === "writeFailed")) ||
      (record.outcome === "reply" && (!parsedMessage(message) || message.kind === "error")) ||
      (record.outcome === "boardError" && (!parsedMessage(message) || message.kind !== "error")) ||
      (record.outcome !== "reply" && record.outcome !== "boardError" && message !== undefined) ||
      (message !== undefined && (!parsedMessage(message) || message.kind === "unknown" ||
        message.kind === "acknowledged" || message.kind === "configurationRequested")) ||
      Object.keys(record).some((key) => !["device", "boardId", "operation", "command", "outcome", "message", "at"].includes(key)))
      throw new Error("Invalid recovery command outcome");
    const at = timestamp(record.at);
    const normalized = { ...record, at } as CommandOutcomeRecord;
    return {
      id: value.id, type: "commandOutcome",
      record: normalized,
    };
  }
  throw new Error("Invalid recovery event type");
}
