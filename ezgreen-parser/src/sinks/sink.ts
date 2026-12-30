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
  /** Plant identity captured when a moisture reading is received, if known. */
  plantId?: string;
  /** Calibration sent to the board for this plant, if still known. */
  moistureCalibration?: { dry: number; wet: number };
  /** Zone identity captured when a zone measurement or equipment state is received, if known. */
  zoneId?: string;
}

export function hasZoneIdentity(message: ParsedMessage): message is Extract<ParsedMessage, { zone: number }>
{
  return message.kind === "zoneTemperature" || message.kind === "zoneHumidity" || message.kind === "zoneLight" ||
    message.kind === "zoneFan" || message.kind === "zoneHeat" || message.kind === "zoneHumidifier" ||
    message.kind === "zoneLightState";
}

export function validMoistureCalibration(value: unknown): value is { dry: number; wet: number }
{
  if(!value || typeof value !== "object" || Array.isArray(value) ||
    !("dry" in value) || !("wet" in value) ||
    typeof value.dry !== "number" || typeof value.wet !== "number" ||
    !Number.isFinite(Math.fround(value.dry)) || !Number.isFinite(Math.fround(value.wet)) ||
    Math.fround(value.dry) === Math.fround(value.wet) ||
    Object.keys(value).some((key) => key !== "dry" && key !== "wet")) return false;
  return true;
}

export function validPlantId(value: unknown): value is string
{
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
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

export interface CommandOutcomeRecord
{
  device: string;
  boardId?: string;
  operation: "write" | "test";
  command: string;
  outcome: "written" | "writeFailed" | "reply" | "boardError" | "timeout" | "disconnected";
  message?: ParsedMessage;
  at: Date;
}

export interface ControllerEventResult
{
  changed: boolean;
  notificationsHandled: true;
  persistence?: "committed" | "staged";
}

/** Return false for an unchanged reading; reject on failure to stop later sinks. */
export interface ReadingSink
{
  reading(record: ReadingRecord, eventId?: string): Promise<void | boolean | ControllerEventResult> | void | boolean | ControllerEventResult;
  unparsed(record: UnparsedRecord, eventId?: string): Promise<void | ControllerEventResult> | void | ControllerEventResult;
  connection(record: ConnectionRecord, eventId?: string): Promise<void | ControllerEventResult> | void | ControllerEventResult;
  commandOutcome?(record: CommandOutcomeRecord, eventId?: string): Promise<void | boolean | ControllerEventResult> |
    void | boolean | ControllerEventResult;
  close(): Promise<void>;
}
