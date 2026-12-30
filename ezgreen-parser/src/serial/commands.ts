import { createHash } from "node:crypto";
import type { BoardType } from "./boardType.js";

type Field =
  | "int" | "uint" | "float" | "char" | "bool" | "plantState"
  | "year" | "month" | "day" | "hour" | "minute" | "second" | "interval" | "stage"
  | { readonly fixed: string }
  | { readonly choices: readonly string[] };

type CommandSpec = { readonly prefix: string; readonly fields: readonly Field[] };

const clock = ["year", "month", "day", "hour", "minute", "second"] as const;
const schedule = ["uint", "hour", "minute", "hour", "minute"] as const;
const location = ["uint", "uint", "uint"] as const;

export const COMMANDS = {
  "plant.addPlant": { prefix: "ap", fields: ["uint", ...location, "float", "float", "float", "float"] },
  "plant.addWaterLevelSensor": { prefix: "aw", fields: ["uint", ...location, "float", "float"] },
  "plant.addPump": { prefix: "aW", fields: ["uint", ...location] },
  "plant.actuator": { prefix: "ca", fields: [...location, "plantState"] },
  "plant.testMoistureSensor": { prefix: "cs", fields: [{ fixed: "m" }, ...location, "uint"] },
  "plant.testWaterLevelSensor": { prefix: "cs", fields: [{ fixed: "w" }, ...location, "uint"] },
  "plant.clearError": { prefix: "ce", fields: ["uint"] },
  "plant.deviceInfo": { prefix: "di", fields: [{ choices: ["p", "s", "v", "V", "w", "W"] }, "uint"] },
  "plant.done": { prefix: "dn", fields: [] },
  "plant.initialize": { prefix: "ip", fields: [] },
  "plant.watering": { prefix: "pe", fields: ["uint", "bool"] },
  "plant.interval": { prefix: "pt", fields: ["uint"] },
  "plant.valve": { prefix: "pv", fields: ["uint", "uint", "uint", "uint", "uint", "uint"] },
  "plant.removePlant": { prefix: "rd", fields: [{ fixed: "p" }, "uint"] },
  "plant.removeValve": { prefix: "rd", fields: [{ fixed: "v" }, "uint"] },
  "plant.removeWaterLevelSensor": { prefix: "rd", fields: [{ fixed: "w" }, "uint"] },
  "plant.removePump": { prefix: "rd", fields: [{ fixed: "W" }, "uint"] },
  "plant.relayExpanders": { prefix: "re", fields: ["uint", "uint", "uint"] },
  "plant.readPlant": { prefix: "sp", fields: ["uint"] },
  "plant.readWaterLevel": { prefix: "sw", fields: ["uint"] },
  "plant.clock": { prefix: "ts", fields: clock },
  "plant.updatePlant": { prefix: "up", fields: ["uint", { fixed: "p" }, ...location, "float", "float", "float", "float"] },
  "plant.updateValve": { prefix: "up", fields: ["uint", { fixed: "v" }, "uint", "uint", "uint", "uint"] },
  "plant.updatePump": { prefix: "up", fields: ["uint", { fixed: "w" }, "uint"] },

  "environment.addFan": { prefix: "aF", fields: ["uint", "uint", ...location] },
  "environment.addDht22": { prefix: "ah", fields: ["uint", { fixed: "d" }, "uint", ...location] },
  "environment.addCht832x": { prefix: "ah", fields: ["uint", { fixed: "c" }, "uint", ...location, "char", "char"] },
  "environment.addSht45": { prefix: "ah", fields: ["uint", { fixed: "s" }, "uint", ...location, "char", "char"] },
  "environment.addHumidifier": { prefix: "aH", fields: ["uint", "uint", ...location] },
  "environment.addLuminositySensor": { prefix: "al", fields: ["uint", "uint", ...location, "char", "char"] },
  "environment.addLight": { prefix: "aL", fields: ["uint", "uint", ...location] },
  "environment.addHeater": { prefix: "aT", fields: ["uint", "uint", "uint", ...location, ...location] },
  "environment.addZone": { prefix: "az", fields: ["uint"] },
  "environment.actuator": { prefix: "ca", fields: [...location, "bool"] },
  "environment.cooling": { prefix: "cC", fields: ["uint", "bool"] },
  "environment.clearError": { prefix: "ce", fields: [{ choices: ["F", "H", "h", "L", "l", "T"] }, "uint"] },
  "environment.heating": { prefix: "cH", fields: ["uint", "stage"] },
  "environment.humidifiers": { prefix: "cM", fields: ["uint", "bool"] },
  "environment.deviceInfo": { prefix: "di", fields: [{ choices: ["F", "H", "h", "L", "l", "T", "z"] }, "uint"] },
  "environment.done": { prefix: "dn", fields: [] },
  "environment.autoCooling": { prefix: "ec", fields: ["uint", "bool"] },
  "environment.autoHeating": { prefix: "eh", fields: ["uint", "bool"] },
  "environment.autoHumidity": { prefix: "eH", fields: ["uint", "bool"] },
  "environment.autoLighting": { prefix: "eL", fields: ["uint", "bool"] },
  "environment.humiditySchedule": { prefix: "Ht", fields: schedule },
  "environment.removeFan": { prefix: "rd", fields: [{ fixed: "F" }, "uint"] },
  "environment.removeHumiditySensor": { prefix: "rd", fields: [{ fixed: "h" }, "uint"] },
  "environment.removeHumidifier": { prefix: "rd", fields: [{ fixed: "H" }, "uint"] },
  "environment.removeLuminositySensor": { prefix: "rd", fields: [{ fixed: "l" }, "uint"] },
  "environment.removeLight": { prefix: "rd", fields: [{ fixed: "L" }, "uint"] },
  "environment.removeHeater": { prefix: "rd", fields: [{ fixed: "T" }, "uint"] },
  "environment.removeZone": { prefix: "rd", fields: [{ fixed: "z" }, "uint"] },
  "environment.relayExpanders": { prefix: "re", fields: ["uint", "uint", "uint"] },
  "environment.coolingTemperatures": { prefix: "sC", fields: ["uint", "float", "float", "float", "float"] },
  "environment.lightThreshold": { prefix: "sD", fields: ["uint", "float"] },
  "environment.readHumidity": { prefix: "sh", fields: ["uint"] },
  "environment.heatingTemperatures": { prefix: "sH", fields: ["uint", "float", "float", "float", "float", "float", "uint"] },
  "environment.readLuminosity": { prefix: "sl", fields: ["uint"] },
  "environment.lightSchedule": { prefix: "sL", fields: schedule },
  "environment.humidityTargets": { prefix: "sM", fields: ["uint", "float", "float"] },
  "environment.readTemperature": { prefix: "st", fields: ["uint"] },
  "environment.clock": { prefix: "ts", fields: clock },
  "environment.temperatureSchedule": { prefix: "Tt", fields: schedule },
  "environment.lightInterval": { prefix: "zl", fields: ["uint", "interval"] },
  "environment.climateInterval": { prefix: "zt", fields: ["uint", "interval"] },

  "window.automatic": { prefix: "am", fields: [{ choices: ["f", "s", "t"] }, { choices: ["o", "c"] }, "bool"] },
  "window.control": { prefix: "cw", fields: [{ choices: ["a", "f", "s", "t"] }, { choices: ["o", "c", "s"] }] },
  "window.readAutomatic": { prefix: "sa", fields: [] },
  "window.temperatures": { prefix: "st", fields: [{ choices: ["f", "s", "t"] }, "float", "float"] },
  "window.zone": { prefix: "sz", fields: ["uint"] },
  "window.clock": { prefix: "ts", fields: clock },
} as const satisfies Record<string, CommandSpec>;

type Argument<F> =
  F extends { readonly choices: readonly (infer C extends string)[] } ? C :
  F extends "bool" | "plantState" ? boolean :
  F extends "char" ? string :
  number;
type Arguments<F extends readonly Field[]> =
  F extends readonly [infer Head extends Field, ...infer Tail extends readonly Field[]]
    ? Head extends { readonly fixed: string } ? Arguments<Tail> : [Argument<Head>, ...Arguments<Tail>]
    : [];
export type CommandName = keyof typeof COMMANDS;
export class CommandFormatError extends Error {}

export function formatCommand<K extends CommandName>(name: K, ...args: Arguments<(typeof COMMANDS)[K]["fields"]>): string
{
  if(!Object.hasOwn(COMMANDS, name)) throw new CommandFormatError(`Unknown command: ${String(name)}`);
  const spec: CommandSpec = COMMANDS[name];
  const fields: string[] = [spec.prefix];
  let index = 0;

  for(const field of spec.fields)
  {
    if(typeof field === "object" && "fixed" in field)
    {
      fields.push(field.fixed);
      continue;
    }

    const value: unknown = args[index++];

    if(typeof field === "object")
    {
      if(typeof value !== "string" || !field.choices.includes(value)) throw new CommandFormatError(`${name}: invalid choice`);
      fields.push(value);
    }
    else if(field === "bool" || field === "plantState")
    {
      if(typeof value !== "boolean") throw new CommandFormatError(`${name}: expected boolean`);
      fields.push(field === "plantState" ? (value ? "o" : "f") : (value ? "1" : "0"));
    }
    else if(field === "char")
    {
      if(typeof value !== "string" || !/^[\x20-\x3a\x3c-\x7e]$/.test(value)) throw new CommandFormatError(`${name}: expected a printable character other than semicolon`);
      fields.push(value);
    }
    else
    {
      if(typeof value !== "number" || !Number.isFinite(value)) throw new CommandFormatError(`${name}: expected a finite number`);
      if(field !== "float" && !Number.isSafeInteger(value)) throw new CommandFormatError(`${name}: expected an integer`);
      const bounds: Partial<Record<Field & string, readonly [number, number]>> = {
        uint: [0, Number.MAX_SAFE_INTEGER], year: [1000, 9999], month: [1, 12], day: [1, 31],
        hour: [0, 23], minute: [0, 59], second: [0, 59], interval: [0, 4294967295], stage: [0, 2],
      };
      const range = bounds[field];

      if(range && (value < range[0] || value > range[1])) throw new CommandFormatError(`${name}: ${field} is out of range`);
      fields.push(String(value));
    }
  }

  if(index !== args.length) throw new CommandFormatError(`${name}: unexpected arguments`);
  if(name.endsWith(".clock"))
  {
    const [year, month, day] = fields.slice(1, 4).map(Number);
    const date = new Date(Date.UTC(year, month - 1, day));

    if(date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day)
    {
      throw new CommandFormatError(`${name}: invalid calendar date`);
    }
  }
  return `${fields.join(";")}\n`;
}

export interface ParsedCommand
{
  name: CommandName;
  args: (string | number | boolean)[];
}

export function wateringConfigurationFingerprint(commands: readonly string[]): string
{
  const configuration = commands.filter((line) => parseCommand("plant", line)?.name !== "plant.watering");
  return createHash("sha256").update(JSON.stringify(configuration)).digest("hex");
}

/** Recognizes canonical commands produced by formatCommand for a specific board. */
export function parseCommand(board: BoardType, line: string): ParsedCommand | null
{
  const text = line.endsWith("\n") ? line.slice(0, -1) : line;
  const tokens = text.split(";");

  for(const name of Object.keys(COMMANDS) as CommandName[])
  {
    if(!name.startsWith(`${board}.`)) continue;
    const spec: CommandSpec = COMMANDS[name];

    if(tokens[0] !== spec.prefix || tokens.length !== spec.fields.length + 1) continue;
    const args: (string | number | boolean)[] = [];
    let matches = true;

    for(let i = 0; i < spec.fields.length; i++)
    {
      const field = spec.fields[i];
      const token = tokens[i + 1];

      if(typeof field === "object" && "fixed" in field)
      {
        if(token !== field.fixed) matches = false;
      }
      else if(typeof field === "object" || field === "char") args.push(token);
      else if(field === "bool" || field === "plantState")
      {
        const on = field === "bool" ? "1" : "o";
        const off = field === "bool" ? "0" : "f";

        if(token !== on && token !== off) matches = false;
        args.push(token === on);
      }
      else
      {
        if(token === "") matches = false;
        args.push(Number(token));
      }
    }

    if(!matches) continue;
    try
    {
      const formatted: unknown = Reflect.apply(formatCommand, undefined, [name, ...args]);

      if(formatted === `${text}\n`) return { name, args };
    }
    catch(error)
    {
      if(!(error instanceof CommandFormatError)) throw error;
    }
  }
  return null;
}
