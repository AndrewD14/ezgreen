import type pg from "pg";
import { validDatabaseId } from "../authorization.ts";

export type ManagedDeviceType = "moisture_sensor" | "water_level_sensor" | "humidity_temperature_sensor" |
  "luminosity_sensor" | "water_pump" | "valve" | "fan" | "heater" | "humidifier" | "light";

export interface DeviceConfiguration
{
  name: string;
  type: ManagedDeviceType;
  boardId: string;
  serialBus: number;
  expanderBoard: number;
  port: number | null;
  relay: number | null;
  sensorModel: "dht22" | "cht832x" | "sht45" | null;
  i2cAddress: string | null;
  heaterStageCount: 1 | 2 | null;
  stage2SerialBus: number | null;
  stage2ExpanderBoard: number | null;
  stage2Relay: number | null;
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseDeviceConfiguration(value: unknown): DeviceConfiguration | null
{
  const keys = ["name", "type", "boardId", "serialBus", "expanderBoard", "port", "relay", "sensorModel",
    "i2cAddress", "heaterStageCount", "stage2SerialBus", "stage2ExpanderBoard", "stage2Relay"];
  if(!isRecord(value) || Object.keys(value).some((key) => !keys.includes(key)) ||
    typeof value.name !== "string" || !value.name.trim() || value.name.length > 128 ||
    /[\0\r\n]/.test(value.name) || !validDatabaseId(value.boardId) ||
    !Number.isSafeInteger(Number(value.boardId)) ||
    !["moisture_sensor", "water_level_sensor", "humidity_temperature_sensor", "luminosity_sensor",
      "water_pump", "valve", "fan", "heater", "humidifier", "light"].includes(String(value.type)))
    return null;
  const type = value.type as ManagedDeviceType;
  const integer = (item: unknown): item is number =>
    typeof item === "number" && Number.isSafeInteger(item) && item >= 0 && item <= 2147483647;
  if(!integer(value.serialBus) || !integer(value.expanderBoard)) return null;
  const analog = ["moisture_sensor", "water_level_sensor", "humidity_temperature_sensor", "luminosity_sensor"].includes(type);
  if(analog)
  {
    if(!integer(value.port) || value.relay !== null && value.relay !== undefined ||
      value.heaterStageCount !== null && value.heaterStageCount !== undefined ||
      value.stage2SerialBus !== null && value.stage2SerialBus !== undefined ||
      value.stage2ExpanderBoard !== null && value.stage2ExpanderBoard !== undefined ||
      value.stage2Relay !== null && value.stage2Relay !== undefined) return null;
  }
  else if(!integer(value.relay) || value.port !== null && value.port !== undefined) return null;
  const hasSensorModel = type === "humidity_temperature_sensor";
  const model = value.sensorModel === undefined || value.sensorModel === null ? null : value.sensorModel;
  if(hasSensorModel
    ? model !== "dht22" && model !== "cht832x" && model !== "sht45"
    : model !== null) return null;
  const address = value.i2cAddress === undefined || value.i2cAddress === null ? null : value.i2cAddress;
  const addressRequired = type === "luminosity_sensor" ||
    (type === "humidity_temperature_sensor" && model !== "dht22");
  if(addressRequired
    ? typeof address !== "string" || !/^(?:0x)?[0-9a-f]{2}$/i.test(address)
    : address !== null) return null;
  const stages = type === "heater" ? value.heaterStageCount : null;
  if(type === "heater")
  {
    if(stages !== 1 && stages !== 2) return null;
    if(stages === 2)
    {
      if(!integer(value.stage2SerialBus) || !integer(value.stage2ExpanderBoard) || !integer(value.stage2Relay) ||
        (value.serialBus === value.stage2SerialBus && value.expanderBoard === value.stage2ExpanderBoard &&
          value.relay === value.stage2Relay)) return null;
    }
    else if(value.stage2SerialBus !== null && value.stage2SerialBus !== undefined ||
      value.stage2ExpanderBoard !== null && value.stage2ExpanderBoard !== undefined ||
      value.stage2Relay !== null && value.stage2Relay !== undefined) return null;
  }
  else if(value.heaterStageCount !== null && value.heaterStageCount !== undefined ||
    value.stage2SerialBus !== null && value.stage2SerialBus !== undefined ||
    value.stage2ExpanderBoard !== null && value.stage2ExpanderBoard !== undefined ||
    value.stage2Relay !== null && value.stage2Relay !== undefined) return null;
  return {
    name: value.name.trim(), type, boardId: value.boardId,
    serialBus: value.serialBus, expanderBoard: value.expanderBoard,
    port: analog ? value.port as number : null, relay: analog ? null : value.relay as number,
    sensorModel: model as DeviceConfiguration["sensorModel"],
    i2cAddress: address as string | null, heaterStageCount: stages as 1 | 2 | null,
    stage2SerialBus: stages === 2 ? value.stage2SerialBus as number : null,
    stage2ExpanderBoard: stages === 2 ? value.stage2ExpanderBoard as number : null,
    stage2Relay: stages === 2 ? value.stage2Relay as number : null,
  };
}

export async function deviceLocationAvailable(
  client: pg.PoolClient, input: DeviceConfiguration, excludeId?: string,
): Promise<boolean>
{
  const board = (await client.query<{ type: string; enabled: boolean; maintenance_disabled: boolean }>(`
    SELECT board_type AS type, enabled, maintenance_disabled FROM boards
    WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
  `, [input.boardId])).rows[0];
  if(!board || !board.enabled || board.maintenance_disabled) return false;
  const compatible = board.type === "plant"
    ? ["moisture_sensor", "water_level_sensor", "water_pump", "valve"].includes(input.type)
    : board.type === "environment" &&
      ["humidity_temperature_sensor", "luminosity_sensor", "fan", "heater", "humidifier", "light"].includes(input.type);
  if(!compatible) return false;
  const devices = await client.query<{
    id: string; device_type: string; serial_bus: number | null; expander_board: number | null;
    port: number | null; relay: number | null; stage2_serial_bus: number | null;
    stage2_expander_board: number | null; stage2_relay: number | null;
  }>(`
    SELECT id::text, device_type, serial_bus, expander_board, port, relay,
      stage2_serial_bus, stage2_expander_board, stage2_relay
    FROM devices WHERE board_id = $1::bigint AND deleted_at IS NULL AND id IS DISTINCT FROM $2::bigint
    ORDER BY id FOR UPDATE
  `, [input.boardId, excludeId ?? null]);
  const portTypes = new Set(["moisture_sensor", "water_level_sensor", "humidity_temperature_sensor", "luminosity_sensor"]);
  const inputIsPort = portTypes.has(input.type);
  const conflicts = (a: { bus: number | null; expander: number | null; port: number | null },
    b: { bus: number | null; expander: number | null; port: number | null }): boolean =>
    a.bus === b.bus && a.expander === b.expander && a.port === b.port;
  if(inputIsPort && devices.rows.some((device) => portTypes.has(device.device_type) &&
    conflicts({ bus: input.serialBus, expander: input.expanderBoard, port: input.port },
      { bus: device.serial_bus, expander: device.expander_board, port: device.port }))) return false;
  if(!inputIsPort)
  {
    const outputs: { bus: number | null; expander: number | null; port: number | null }[] =
      [{ bus: input.serialBus, expander: input.expanderBoard, port: input.relay }];
    if(input.heaterStageCount === 2)
      outputs.push({ bus: input.stage2SerialBus, expander: input.stage2ExpanderBoard, port: input.stage2Relay });
    for(const device of devices.rows)
    {
      const existing = [{ bus: device.serial_bus, expander: device.expander_board, port: device.relay }];
      if(device.stage2_serial_bus !== null)
        existing.push({ bus: device.stage2_serial_bus, expander: device.stage2_expander_board, port: device.stage2_relay });
      if(outputs.some((output) => existing.some((location) => conflicts(output, location)))) return false;
    }
  }
  return true;
}
