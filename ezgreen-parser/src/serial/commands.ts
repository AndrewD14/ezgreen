import type { BoardType } from "./boardType.js";

type Field =
  | "int" | "uint" | "float" | "char" | "bool" | "plantState"
  | "year" | "month" | "day" | "hour" | "minute" | "second" | "interval" | "stage"
  | { readonly fixed: string }
  | { readonly choices: readonly string[] };

type CommandSpec = { readonly prefix: string; readonly fields: readonly Field[] };

const clock = ["year", "month", "day", "hour", "minute", "second"] as const;
const schedule = ["int", "hour", "minute", "hour", "minute"] as const;
const location = ["int", "int", "int"] as const;

export const COMMANDS = {
  "plant.addPlant": { prefix: "ap", fields: ["uint", ...location, "float", "float", "float", "float"] },
  "plant.addWaterLevelSensor": { prefix: "aw", fields: ["int", ...location] },
  "plant.addPump": { prefix: "aW", fields: ["int", ...location] },
  "plant.actuator": { prefix: "ca", fields: [...location, "plantState"] },
  "plant.calibrateMoisture": { prefix: "cs", fields: [{ fixed: "m" }, ...location, "int"] },
  "plant.calibrateWaterLevel": { prefix: "cs", fields: [{ fixed: "w" }, ...location, "int"] },
  "plant.clearError": { prefix: "ce", fields: ["int"] },
  "plant.deviceInfo": { prefix: "di", fields: [{ choices: ["p", "s", "v", "V", "w", "W"] }, "int"] },
  "plant.done": { prefix: "dn", fields: [] },
  "plant.initialize": { prefix: "ip", fields: [] },
  "plant.watering": { prefix: "pe", fields: ["int", "bool"] },
  "plant.interval": { prefix: "pt", fields: ["int"] },
  "plant.valve": { prefix: "pv", fields: ["int", "int", "int", "int", "int", "int"] },
  "plant.removePlant": { prefix: "rd", fields: [{ fixed: "p" }, "int"] },
  "plant.removeValve": { prefix: "rd", fields: [{ fixed: "v" }, "int"] },
  "plant.removeWaterLevelSensor": { prefix: "rd", fields: [{ fixed: "w" }, "int"] },
  "plant.removePump": { prefix: "rd", fields: [{ fixed: "W" }, "int"] },
  "plant.relayExpanders": { prefix: "re", fields: ["int", "int", "int"] },
  "plant.readPlant": { prefix: "sp", fields: ["int"] },
  "plant.readWaterLevel": { prefix: "sw", fields: ["int"] },
  "plant.clock": { prefix: "ts", fields: clock },
  "plant.updatePlant": { prefix: "up", fields: ["int", { fixed: "p" }, ...location, "float", "float", "float", "float"] },
  "plant.updateValve": { prefix: "up", fields: ["int", { fixed: "v" }, "int", "int", "int", "int"] },
  "plant.updatePump": { prefix: "up", fields: ["int", { fixed: "w" }, "int"] },

  "environment.addFan": { prefix: "aF", fields: ["int", "int", ...location] },
  "environment.addDht22": { prefix: "ah", fields: ["int", { fixed: "d" }, "int", ...location] },
  "environment.addCht832x": { prefix: "ah", fields: ["int", { fixed: "c" }, "int", ...location, "char", "char"] },
  "environment.addSht45": { prefix: "ah", fields: ["int", { fixed: "s" }, "int", ...location, "char", "char"] },
  "environment.addHumidifier": { prefix: "aH", fields: ["int", "int", ...location] },
  "environment.addLuminositySensor": { prefix: "al", fields: ["int", "int", ...location, "char", "char"] },
  "environment.addLight": { prefix: "aL", fields: ["int", "int", ...location] },
  "environment.addHeater": { prefix: "aT", fields: ["int", "int", "int", ...location, ...location] },
  "environment.addZone": { prefix: "az", fields: ["int"] },
  "environment.actuator": { prefix: "ca", fields: [...location, "bool"] },
  "environment.cooling": { prefix: "cC", fields: ["int", "bool"] },
  "environment.clearError": { prefix: "ce", fields: [{ choices: ["F", "H", "h", "L", "l", "T"] }, "int"] },
  "environment.heating": { prefix: "cH", fields: ["int", "stage"] },
  "environment.humidifiers": { prefix: "cM", fields: ["int", "bool"] },
  "environment.deviceInfo": { prefix: "di", fields: [{ choices: ["F", "H", "h", "L", "l", "T", "z"] }, "int"] },
  "environment.done": { prefix: "dn", fields: [] },
  "environment.autoCooling": { prefix: "ec", fields: ["int", "bool"] },
  "environment.autoHeating": { prefix: "eh", fields: ["int", "bool"] },
  "environment.autoHumidity": { prefix: "eH", fields: ["int", "bool"] },
  "environment.autoLighting": { prefix: "eL", fields: ["int", "bool"] },
  "environment.humiditySchedule": { prefix: "Ht", fields: schedule },
  "environment.removeFan": { prefix: "rd", fields: [{ fixed: "F" }, "int"] },
  "environment.removeHumiditySensor": { prefix: "rd", fields: [{ fixed: "h" }, "int"] },
  "environment.removeHumidifier": { prefix: "rd", fields: [{ fixed: "H" }, "int"] },
  "environment.removeLuminositySensor": { prefix: "rd", fields: [{ fixed: "l" }, "int"] },
  "environment.removeLight": { prefix: "rd", fields: [{ fixed: "L" }, "int"] },
  "environment.removeHeater": { prefix: "rd", fields: [{ fixed: "T" }, "int"] },
  "environment.removeZone": { prefix: "rd", fields: [{ fixed: "z" }, "int"] },
  "environment.relayExpanders": { prefix: "re", fields: ["int", "int", "int"] },
  "environment.coolingTemperatures": { prefix: "sC", fields: ["int", "float", "float", "float", "float"] },
  "environment.lightThreshold": { prefix: "sD", fields: ["int", "float"] },
  "environment.readHumidity": { prefix: "sh", fields: ["int", "int"] },
  "environment.heatingTemperatures": { prefix: "sH", fields: ["int", "float", "float", "float", "float", "float", "int"] },
  "environment.readLuminosity": { prefix: "sl", fields: ["int", "int"] },
  "environment.lightSchedule": { prefix: "sL", fields: schedule },
  "environment.humidityTargets": { prefix: "sM", fields: ["int", "float", "float"] },
  "environment.readTemperature": { prefix: "st", fields: ["int", "int"] },
  "environment.clock": { prefix: "ts", fields: clock },
  "environment.temperatureSchedule": { prefix: "Tt", fields: schedule },
  "environment.lightInterval": { prefix: "zl", fields: ["int", "interval"] },
  "environment.climateInterval": { prefix: "zt", fields: ["int", "interval"] },

  "window.automatic": { prefix: "am", fields: [{ choices: ["f", "s", "t"] }, { choices: ["o", "c"] }, "bool"] },
  "window.control": { prefix: "cw", fields: [{ choices: ["a", "f", "s", "t"] }, { choices: ["o", "c", "s"] }] },
  "window.readAutomatic": { prefix: "sa", fields: [] },
  "window.temperatures": { prefix: "st", fields: [{ choices: ["f", "s", "t"] }, "float", "float"] },
  "window.zone": { prefix: "sz", fields: ["int"] },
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
        hour: [0, 23], minute: [0, 59], second: [0, 59], interval: [0, 4294967296], stage: [0, 2],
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
