// Parses replies from the greenhouse Arduinos ("Greenhouse Serial Message Formatting").
// Outgoing commands are not handled here.

import type { BoardType } from "./boardType.js";

export type OnOff = "on" | "off";
export type WindowPosition = "front" | "side" | "top";
export type WindowState = "open" | "closed";
export type ErrorScope = "plant" | "environment" | "window" | "board";

export type DeviceInfoType =
  | "fan"
  | "heater"
  | "humidifier"
  | "humidityTempSensor"
  | "light"
  | "luminositySensor"
  | "zone"
  | "plantSettings"
  | "plantSensor"
  | "plantValve"
  | "plantPumpAssignment"
  | "waterLevelSensor"
  | "waterPump";

export type ParsedMessage =
  | { kind: "plantMoisture"; plant: number; value: number; wateringAttempt: number; timestamp: number }
  | { kind: "sensorTest"; sensor: number; value: number }
  | { kind: "waterLevel"; sensor: number; value: number; timestamp: number }
  | { kind: "humidity"; sensor: number; value: number; timestamp: number }
  | { kind: "light"; sensor: number; value: number; timestamp: number }
  | { kind: "temperature"; sensor: number; value: number; timestamp: number }
  | { kind: "zoneTemperature"; zone: number; value: number; timestamp: number }
  | { kind: "zoneHumidity"; zone: number; value: number; timestamp: number }
  | { kind: "zoneLight"; zone: number; value: number; timestamp: number }
  | { kind: "zoneFan"; zone: number; state: OnOff; timestamp: number }
  | { kind: "zoneHeat"; zone: number; state: OnOff; stage: number | null; timestamp: number }
  | { kind: "zoneHumidifier"; zone: number; state: OnOff; timestamp: number }
  | { kind: "zoneLightState"; zone: number; state: OnOff; timestamp: number }
  | { kind: "windowState"; position: WindowPosition; state: WindowState; timestamp: number }
  | { kind: "windowAutomatic"; frontOpen: boolean; frontClose: boolean; sideOpen: boolean; sideClose: boolean; topOpen: boolean; topClose: boolean }
  | { kind: "deviceInfo"; device: DeviceInfoType; id: number; fields: (string | number | boolean)[] }
  | { kind: "acknowledged" }
  | { kind: "configurationRequested" }
  | { kind: "configurationComplete" }
  | { kind: "defaultConfiguration" }
  | ErrorMessage
  | { kind: "unknown"; reason: string };

export interface ErrorMessage
{
  kind: "error";
  scope: ErrorScope;
  code: string;
  description: string;
  plant: number | null;
  pump: number | null;
  /** Any other device or sensor the code refers to (zone, fan, water-level sensor, ...). */
  target: ErrorParam | null;
  targetId: number | null;
  /** Text after the code for codes without numeric parameters, e.g. the message echoed by U101–U104. */
  detail: string | null;
}

export type MessageKind = ParsedMessage["kind"];

export type ErrorParam =
  | "plant"
  | "pump"
  | "waterLevelSensor"
  | "zone"
  | "fan"
  | "heater"
  | "humidifier"
  | "humidityTempSensor"
  | "luminositySensor"
  | "light";

export interface ErrorCode
{
  description: string;
  /** Fields that follow the code on the wire, in order (the "Parameters" column of the command reference). */
  params: ErrorParam[];
}

// Codes and parameters follow GreenhouseCommands.md (.specs) exactly.
export const PLANT_ERRORS: Record<string, ErrorCode> = {
  P001: { description: "Plant moisture sensor not found", params: ["plant"] },
  P002: { description: "Water-level sensor not found", params: ["waterLevelSensor"] },
  P003: { description: "Water pump actuator not found", params: ["pump"] },
  P004: { description: "Plant moisture sensor does not have the specified water pump assigned", params: ["plant", "pump"] },
  P005: { description: "Plant moisture sensor not found", params: ["plant"] },
  P006: { description: "Plant moisture sensor reading failed its range check", params: ["plant"] },
  P007: { description: "Plant moisture sensor is disconnected or open", params: ["plant"] },
  P008: { description: "Plant moisture sensor voltage is high or shorted to voltage", params: ["plant"] },
  P009: { description: "Plant moisture sensor voltage is low or shorted to ground", params: ["plant"] },
  P010: { description: "Watering attempts exceeded the threshold; watering is disabled for the plant moisture sensor", params: ["plant"] },
  P011: { description: "Unable to add plant moisture sensor; maximum plant moisture sensor count reached", params: [] },
  P012: { description: "Unable to add plant moisture sensor; plant moisture sensor ID already exists", params: ["plant"] },
  P013: { description: "Unable to add water-level sensor; maximum sensor count reached", params: ["waterLevelSensor"] },
  P014: { description: "Unable to add water-level sensor; sensor ID already exists", params: ["waterLevelSensor"] },
  P015: { description: "Unable to add water pump; maximum pump count reached", params: ["pump"] },
  P016: { description: "Unable to add water pump; pump ID already exists", params: ["pump"] },
  P017: { description: "Unable to update plant moisture sensor; plant moisture sensor not found", params: ["plant"] },
  P018: { description: "Unable to assign water valve; plant moisture sensor not found", params: ["plant"] },
};

export const ENVIRONMENT_ERRORS: Record<string, ErrorCode> = {
  E001: { description: "Zone not found", params: ["zone"] },
  E002: { description: "Unable to add zone; maximum zone count reached", params: ["zone"] },
  E003: { description: "Unable to add zone; zone ID already exists", params: ["zone"] },
  E004: { description: "Fan actuator not found", params: ["fan"] },
  E005: { description: "Unable to add fan actuator; maximum fan actuator count reached", params: ["fan"] },
  E006: { description: "Unable to add fan actuator; fan actuator ID already exists", params: ["fan"] },
  E007: { description: "Heater actuator not found", params: ["heater"] },
  E008: { description: "Unable to add heater actuator; maximum heater actuator count reached", params: ["heater"] },
  E009: { description: "Unable to add heater actuator; heater actuator ID already exists", params: ["heater"] },
  E010: { description: "Humidifier actuator not found", params: ["humidifier"] },
  E011: { description: "Unable to add humidifier actuator; maximum humidifier actuator count reached", params: ["humidifier"] },
  E012: { description: "Unable to add humidifier actuator; humidifier actuator ID already exists", params: ["humidifier"] },
  E013: { description: "Humidity/temperature sensor not found", params: ["humidityTempSensor"] },
  E014: { description: "Unable to add humidity/temperature sensor; maximum humidity/temperature sensor count reached", params: ["humidityTempSensor"] },
  E015: { description: "Unable to add humidity/temperature sensor; humidity/temperature sensor ID already exists", params: ["humidityTempSensor"] },
  E016: { description: "Light sensor not found", params: ["luminositySensor"] },
  E017: { description: "Unable to add light sensor; maximum sensor count reached", params: ["luminositySensor"] },
  E018: { description: "Unable to add light sensor; sensor ID already exists", params: ["luminositySensor"] },
  E019: { description: "Light actuator not found", params: ["light"] },
  E020: { description: "Unable to add light actuator; maximum light actuator count reached", params: ["light"] },
  E021: { description: "Unable to add light actuator; light actuator ID already exists", params: ["light"] },
  E022: { description: "Heating temperature not set; heat-on temperature must be lower than heat-off temperature", params: ["zone"] },
  E023: { description: "Cooling temperature not set; cooling-on temperature must be greater than cooling-off temperature", params: ["zone"] },
  E024: { description: "Unable to read humidity/temperature sensor", params: ["humidityTempSensor"] },
  E025: { description: "Unable to read light sensor", params: ["luminositySensor"] },
  E026: { description: "Automatic heating, cooling, or humidity control was disabled because no valid sensor reading was available for the zone; clear the affected sensor error to re-enable it", params: ["zone"] },
  E027: { description: "Automatically switched to timer mode; clear the sensor error and use eL to re-enable sensor-and-timer automatic lighting", params: ["zone"] },
  E028: { description: "Unable to add humidity/temperature sensor; sensor type is invalid", params: ["humidityTempSensor"] },
};

export const WINDOW_ERRORS: Record<string, ErrorCode> = {
  W001: { description: "Window open temperature must be greater than close temperature", params: [] },
};

// Shared by every board type. U101–U104 echo the original message after the code.
export const BOARD_ERRORS: Record<string, ErrorCode> = {
  U100: { description: "Message timed out because no newline was received", params: [] },
  U101: { description: "Invalid command; the original message is returned", params: [] },
  U102: { description: "Invalid parsed data; the original message is returned", params: [] },
  U103: { description: "Invalid date while setting time; the original message is returned", params: [] },
  U104: { description: "Invalid time while setting time; the original message is returned", params: [] },
};

const ERROR_TABLES: Record<string, { scope: ErrorScope; table: Record<string, ErrorCode> }> = {
  P: { scope: "plant", table: PLANT_ERRORS },
  E: { scope: "environment", table: ENVIRONMENT_ERRORS },
  W: { scope: "window", table: WINDOW_ERRORS },
  U: { scope: "board", table: BOARD_ERRORS },
};

type InfoField = "integer" | "scaled" | "char" | "i2c";

const DEVICE_INFO: Record<string, { device: DeviceInfoType; fields: InfoField[] }> = {
  dp: { device: "plantSettings", fields: ["scaled", "scaled"] },
  ds: { device: "plantSensor", fields: ["integer", "integer", "integer", "scaled", "scaled"] },
  dv: { device: "plantValve", fields: ["integer", "integer", "integer", "integer", "integer"] },
  dw: { device: "plantPumpAssignment", fields: ["integer"] },
  dW: { device: "waterPump", fields: ["integer", "integer", "integer"] },
  dF: { device: "fan", fields: ["integer", "integer", "integer", "integer"] },
  dT: { device: "heater", fields: ["integer", "integer", "integer", "integer", "integer", "integer", "integer", "integer"] },
  dH: { device: "humidifier", fields: ["integer", "integer", "integer", "integer"] },
  dh: { device: "humidityTempSensor", fields: ["char", "integer", "integer", "integer", "integer", "i2c"] },
  dL: { device: "light", fields: ["integer", "integer", "integer", "integer"] },
};

const WATER_LEVEL_INFO: { device: DeviceInfoType; fields: InfoField[] } = {
  device: "waterLevelSensor", fields: ["integer", "integer", "integer", "scaled", "scaled"],
};
const LUMINOSITY_INFO: { device: DeviceInfoType; fields: InfoField[] } = {
  device: "luminositySensor", fields: ["integer", "integer", "integer", "integer", "i2c"],
};

const WINDOW_POSITION: Record<string, WindowPosition> = { f: "front", s: "side", t: "top" };
const WINDOW_STATE: Record<string, WindowState> = { o: "open", c: "closed" };
const READING_FIELD_COUNTS: Record<string, number> = {
  cs: 3, pm: 5, gw: 4, gh: 4, gl: 4, gt: 4, gZ: 4, gH: 4, gL: 4, zF: 4, zH: 4, zL: 4,
};

class FieldError extends Error {}

function int(fields: string[], index: number, label: string): number
{
  const raw = fields[index];

  if(raw === undefined || raw === "") throw new FieldError(`missing ${label}`);

  if(!/^-?\d+$/.test(raw)) throw new FieldError(`${label} is not an integer: "${raw}"`);
  const n = Number(raw);

  if(!Number.isSafeInteger(n)) throw new FieldError(`${label} is outside the safe integer range: "${raw}"`);

  return n;
}

function uint(fields: string[], index: number, label: string): number
{
  const value = int(fields, index, label);
  if(value < 0) throw new FieldError(`${label} must be unsigned: "${fields[index]}"`);
  return value;
}

// Arduino sends floats as int(float * 100).
function scaled(fields: string[], index: number, label: string): number
{
  return int(fields, index, label) / 100;
}

function onOff(fields: string[], index: number, label: string): OnOff
{
  const raw = fields[index];

  if(raw === "on" || raw === "off") return raw;

  throw new FieldError(`${label} must be on/off: "${raw}"`);
}

function boolean(fields: string[], index: number, label: string): boolean
{
  const raw = fields[index];

  if(raw === "1" || raw === "true") return true;
  if(raw === "0" || raw === "false") return false;
  throw new FieldError(`${label} must be 0/1 or false/true: "${raw}"`);
}

function lookup<T>(table: Record<string, T>, fields: string[], index: number, label: string): T
{
  const raw = fields[index];
  const value = raw === undefined || !Object.hasOwn(table, raw) ? undefined : table[raw];

  if(value === undefined) throw new FieldError(`invalid ${label}: "${raw}"`);

  return value;
}

function parseError(code: string, fields: string[]): ParsedMessage
{
  const { scope, table } = ERROR_TABLES[code[0]];
  const known = table[code];
  const message: ErrorMessage = {
    kind: "error",
    scope,
    code,
    description: known?.description ?? "Unknown error code",
    plant: null,
    pump: null,
    target: null,
    targetId: null,
    detail: null,
  };

  // Unknown codes and U101–U104 echoes keep whatever followed the code as text.
  if(!known || ["U101", "U102", "U103", "U104"].includes(code))
  {
    message.detail = fields.length > 1 ? fields.slice(1).join(";") : null;

    return message;
  }

  if(fields.length !== known.params.length + 1)
  {
    throw new FieldError(`expected ${known.params.length} parameter(s), got ${fields.length - 1}`);
  }

  known.params.forEach((param, i) =>
  {
    const index = i + 1;

    const value = uint(fields, index, param);

    if(param === "plant") message.plant = value;
    else if(param === "pump") message.pump = value;
    else
    {
      message.target = param;
      message.targetId = value;
    }
  });

  return message;
}

function parseDeviceInfo(prefix: string, f: string[], boardType?: BoardType, legacyZone = false): ParsedMessage | null
{
  if(prefix === "dZ")
  {
    if(boardType !== undefined && boardType !== "environment")
      throw new FieldError("zone information is only documented for environmental boards");
    if(f.length !== 32) throw new FieldError("expected 30 zone information fields");
    const id = uint(f, 1, "id");
    if(!legacyZone && id <= 0) throw new FieldError("zone id must be positive");
    const values: (number | boolean)[] = [];
    for(let i = 2; i < 32; i++)
    {
      const label = `field ${i - 1}`;
      if(i <= 13)
      {
        const value = int(f, i, label);
        const maximum = i % 2 === 0 ? 23 : 59;
        if(value < 0 || value > maximum) throw new FieldError(`${label} is outside 0-${maximum}`);
        values.push(value);
      }
      else if((i >= 14 && i <= 23) || i === 25 || i === 26)
      {
        const value = int(f, i, label);
        if(!legacyZone && i >= 15 && i <= 22 && value < 0) throw new FieldError(`${label} must be unsigned`);
        values.push(value / 100);
      }
      else if(i === 27 || i === 28 || i === 29 || i === 31)
      {
        if(f[i] !== "0" && f[i] !== "1") throw new FieldError(`${label} must be 0 or 1`);
        values.push(f[i] === "1");
      }
      else
      {
        const value = uint(f, i, label);
        if(i === 30 && (value < 0 || value > 2)) throw new FieldError(`${label} must be 0, 1, or 2`);
        values.push(value);
      }
    }
    return { kind: "deviceInfo", device: "zone", id, fields: values };
  }
  let info = Object.hasOwn(DEVICE_INFO, prefix) ? DEVICE_INFO[prefix] : undefined;

  if(prefix === "dl")
  {
    if(boardType === "plant") info = WATER_LEVEL_INFO;
    else if(boardType === "environment") info = LUMINOSITY_INFO;
    else throw new FieldError("board type is required to interpret dl");
  }

  if(!info) return null;
  if(f.length !== info.fields.length + 2) throw new FieldError(`expected ${info.fields.length} information field(s)`);
  const fields = info.fields.map((type, index) => {
    const field = index + 2;
    const label = `field ${index + 1}`;

    if(type === "integer") return uint(f, field, label);
    if(type === "scaled") return scaled(f, field, label);
    if(type === "i2c")
    {
      if(!/^(?:[0-9a-fA-F]{2})?$/.test(f[field]))
        throw new FieldError(`${label} must be a two-character hexadecimal I2C address or blank`);
      return f[field];
    }
    if(!/^[\x20-\x7e]$/.test(f[field])) throw new FieldError(`${label} must be a printable character`);
    return f[field];
  });
  return { kind: "deviceInfo", device: info.device, id: uint(f, 1, "id"), fields };
}

function parseFields(prefix: string, f: string[], boardType?: BoardType): ParsedMessage
{
  const expected = Object.hasOwn(READING_FIELD_COUNTS, prefix) ? READING_FIELD_COUNTS[prefix] : undefined;

  if(expected !== undefined && f.length !== expected) throw new FieldError(`expected ${expected - 1} field(s)`);
  switch(prefix)
  {
    case "ok":
      if(f.length !== 1) throw new FieldError("unexpected acknowledgement fields");
      return { kind: "acknowledged" };

    case "cs":
      return { kind: "sensorTest", value: scaled(f, 1, "value"), sensor: uint(f, 2, "sensor") };

    case "ready":
      if(f.length !== 1) throw new FieldError("unexpected ready fields");
      return { kind: "configurationRequested" };

    case "dfcfg":
      if(f.length !== 1) throw new FieldError("unexpected default configuration fields");
      if(boardType !== undefined && boardType !== "environment")
        throw new FieldError("default configuration is only documented for environmental boards");
      return { kind: "defaultConfiguration" };

    case "cfgok":
      if(f.length !== 1) throw new FieldError("unexpected acknowledgement fields");
      return { kind: "configurationComplete" };

    case "pm":
      return {
        kind: "plantMoisture",
        plant: uint(f, 1, "plant"),
        value: scaled(f, 2, "value"),
        wateringAttempt: uint(f, 3, "wateringAttempt"),
        timestamp: uint(f, 4, "timestamp"),
      };

    case "gw":
      return { kind: "waterLevel", sensor: uint(f, 1, "sensor"), value: scaled(f, 2, "value"), timestamp: uint(f, 3, "timestamp") };

    case "gh":
      return { kind: "humidity", sensor: uint(f, 1, "sensor"), value: scaled(f, 2, "value"), timestamp: uint(f, 3, "timestamp") };

    case "gl":
      return { kind: "light", sensor: uint(f, 1, "sensor"), value: scaled(f, 2, "value"), timestamp: uint(f, 3, "timestamp") };

    case "gt":
      return { kind: "temperature", sensor: uint(f, 1, "sensor"), value: scaled(f, 2, "value"), timestamp: uint(f, 3, "timestamp") };

    case "gZ":
      return { kind: "zoneTemperature", zone: uint(f, 1, "zone"), value: scaled(f, 2, "value"), timestamp: uint(f, 3, "timestamp") };

    case "gH":
      return { kind: "zoneHumidity", zone: uint(f, 1, "zone"), value: scaled(f, 2, "value"), timestamp: uint(f, 3, "timestamp") };

    case "gL":
      return { kind: "zoneLight", zone: uint(f, 1, "zone"), value: scaled(f, 2, "value"), timestamp: uint(f, 3, "timestamp") };

    case "zF":
      return { kind: "zoneFan", zone: uint(f, 1, "zone"), state: onOff(f, 2, "state"), timestamp: uint(f, 3, "timestamp") };

    case "zH":
      return { kind: "zoneHumidifier", zone: uint(f, 1, "zone"), state: onOff(f, 2, "state"), timestamp: uint(f, 3, "timestamp") };

    case "zL":
      return { kind: "zoneLightState", zone: uint(f, 1, "zone"), state: onOff(f, 2, "state"), timestamp: uint(f, 3, "timestamp") };

    case "zT":
    {
      if(f.length !== 4) throw new FieldError("expected heater stage fields");
      const stage = uint(f, 2, "stage");
      if(stage !== 0 && stage !== 1 && stage !== 2) throw new FieldError("stage must be 0, 1, or 2");

      return {
        kind: "zoneHeat",
        zone: uint(f, 1, "zone"),
        state: stage === 0 ? "off" : "on",
        stage: stage === 0 ? null : stage,
        timestamp: uint(f, 3, "timestamp"),
      };
    }

    case "wc":
      if(f.length === 7)
      {
        return {
          kind: "windowAutomatic",
          frontOpen: boolean(f, 1, "frontOpen"),
          frontClose: boolean(f, 2, "frontClose"),
          sideOpen: boolean(f, 3, "sideOpen"),
          sideClose: boolean(f, 4, "sideClose"),
          topOpen: boolean(f, 5, "topOpen"),
          topClose: boolean(f, 6, "topClose"),
        };
      }
      if(f.length !== 4) throw new FieldError("expected window position or automatic configuration fields");
      return {
        kind: "windowState",
        position: lookup(WINDOW_POSITION, f, 1, "position"),
        state: lookup(WINDOW_STATE, f, 2, "state"),
        timestamp: uint(f, 3, "timestamp"),
      };

    default:
    {
      const info = parseDeviceInfo(prefix, f, boardType);

      if(info) return info;

      return { kind: "unknown", reason: `unrecognized prefix "${prefix}"` };
    }
  }
}

/** Grouping key: message kind + the zone/sensor/plant it refers to, so the latest of each can be kept. */
export function messageKey(message: ParsedMessage): string
{
  switch(message.kind)
  {
    case "plantMoisture": return `${message.kind}:${message.plant}`;
    case "sensorTest": return `${message.kind}:${message.sensor}`;
    case "waterLevel":
    case "humidity":
    case "light":
    case "temperature": return `${message.kind}:${message.sensor}`;
    case "zoneTemperature":
    case "zoneHumidity":
    case "zoneLight":
    case "zoneFan":
    case "zoneHeat":
    case "zoneHumidifier":
    case "zoneLightState": return `${message.kind}:${message.zone}`;
    case "windowState": return `${message.kind}:${message.position}`;
    case "windowAutomatic": return message.kind;
    case "deviceInfo": return `${message.kind}:${message.device}:${message.id}`;
    case "error": return `${message.kind}:${message.code}`;
    case "acknowledged":
    case "configurationRequested":
    case "configurationComplete":
    case "defaultConfiguration":
    case "unknown": return message.kind;
  }
}

export function parseMessage(line: string, boardType?: BoardType): ParsedMessage
{
  if(line.includes("\0")) return { kind: "unknown", reason: "NUL character in message" };

  const fields = messageFields(line);
  if(fields.length === 0) return { kind: "unknown", reason: "empty line" };
  const prefix = fields[0];

  try
  {
    if(/^[PEWU]\d{3}$/.test(prefix)) return parseError(prefix, fields);

    return parseFields(prefix, fields, boardType);
  }
  catch(err)
  {
    if(err instanceof FieldError) return { kind: "unknown", reason: `${prefix}: ${err.message}` };

    throw err;
  }
}

function messageFields(line: string): string[]
{
  // Some replies are documented wrapped in parens or with ':' after the prefix; normalize both.
  const normalized = line.trim().replace(/^\((.*)\)$/, "$1").replace(/^([A-Za-z]{2}):/, "$1;");
  if(normalized.length === 0) return [];

  const fields = normalized.split(";").map((s) => s.trim());

  if(fields.at(-1) === "" && fields[0] !== "dh") fields.pop();
  return fields;
}

/** Reads the previous raw dZ representation only when validating existing recovery records. */
export function parseLegacyZoneInfo(line: string): ParsedMessage | null
{
  if(line.includes("\0")) return null;
  const fields = messageFields(line);
  if(fields[0] !== "dZ") return null;
  try
  {
    return { kind: "deviceInfo", device: "zone", id: uint(fields, 1, "id"), fields: fields.slice(2) };
  }

  catch(err)
  {
    if(err instanceof FieldError) return null;
    throw err;
  }
}

/** Reads the previous typed dZ representation only when validating existing recovery records. */
export function parseLegacyTypedZoneInfo(line: string): ParsedMessage | null
{
  if(line.includes("\0")) return null;
  const fields = messageFields(line);
  if(fields[0] !== "dZ") return null;
  try { return parseDeviceInfo("dZ", fields, undefined, true); }
  catch(err)
  {
    if(err instanceof FieldError) return null;
    throw err;
  }
}

/** Reads previous heater replies only when validating existing recovery records. */
export function parseLegacyZoneHeat(line: string): ParsedMessage | null
{
  if(line.includes("\0")) return null;
  const fields = messageFields(line);
  if(fields[0] !== "zT") return null;
  try
  {
    const zone = uint(fields, 1, "zone");
    if(fields.length === 4 && fields[2] === "off")
      return { kind: "zoneHeat", zone, state: "off", stage: null, timestamp: uint(fields, 3, "timestamp") };
    if(fields.length !== 5 || fields[3] !== "on") return null;
    const stage = uint(fields, 2, "stage");
    if(stage !== 1 && stage !== 2) return null;
    return { kind: "zoneHeat", zone, state: "on", stage, timestamp: uint(fields, 4, "timestamp") };
  }
  catch(err)
  {
    if(err instanceof FieldError) return null;
    throw err;
  }
}
