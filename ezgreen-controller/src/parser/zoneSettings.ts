import type { CommandName } from "ezgreen-parser/protocol";

type Column = "day_cool_on" | "day_cool_off" | "night_cool_on" | "night_cool_off" |
  "day_heat_on" | "day_heat_off" | "night_heat_on" | "night_heat_off" |
  "stage2_temperature_differential" | "stage2_delay_seconds" | "day_humidity_target" |
  "night_humidity_target" | "light_threshold" | "light_interval_ms" | "climate_interval_ms" |
  "automatic_cooling" | "automatic_heating" | "automatic_humidity" | "automatic_lighting";

export interface ZoneSettingChange
{
  updates: [Column, number | boolean][];
  command: CommandName;
}

function exact(value: Record<string, unknown>, fields: string[]): boolean
{
  return Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function real(value: unknown): number | null
{
  if(typeof value !== "number" || !Number.isFinite(value)) return null;
  const rounded = Math.fround(value);
  return Number.isFinite(rounded) ? rounded : null;
}

export function parseZoneSettings(value: unknown): ZoneSettingChange | null
{
  if(!isRecord(value)) return null;
  const body = value;
  if(body.target === "cooling" || body.target === "heating")
  {
    const heating = body.target === "heating";
    const fields = ["target", "dayOn", "dayOff", "nightOn", "nightOff",
      ...(heating ? ["stage2Differential", "stage2DelaySeconds"] : [])];
    if(!exact(body, fields)) return null;
    const dayOn = real(body.dayOn);
    const dayOff = real(body.dayOff);
    const nightOn = real(body.nightOn);
    const nightOff = real(body.nightOff);
    if(dayOn === null || dayOff === null || nightOn === null || nightOff === null ||
      (heating ? dayOn >= dayOff || nightOn >= nightOff : dayOn <= dayOff || nightOn <= nightOff)) return null;
    if(!heating) return { command: "environment.coolingTemperatures", updates: [
      ["day_cool_on", dayOn], ["day_cool_off", dayOff], ["night_cool_on", nightOn], ["night_cool_off", nightOff],
    ] };
    const differential = real(body.stage2Differential);
    const delay = body.stage2DelaySeconds;
    if(differential === null || typeof body.stage2Differential !== "number" || body.stage2Differential < 0 ||
      typeof delay !== "number" || !Number.isInteger(delay) || delay < 0 || delay > 2147483647) return null;
    return { command: "environment.heatingTemperatures", updates: [
      ["day_heat_on", dayOn], ["day_heat_off", dayOff], ["night_heat_on", nightOn], ["night_heat_off", nightOff],
      ["stage2_temperature_differential", differential], ["stage2_delay_seconds", delay],
    ] };
  }
  if(body.target === "humidity")
  {
    if(!exact(body, ["target", "day", "night"]) ||
      typeof body.day !== "number" || body.day < 0 || body.day > 100 ||
      typeof body.night !== "number" || body.night < 0 || body.night > 100) return null;
    const day = real(body.day);
    const night = real(body.night);
    return day === null || night === null ? null : { command: "environment.humidityTargets",
      updates: [["day_humidity_target", day], ["night_humidity_target", night]] };
  }
  if(body.target === "lightThreshold")
  {
    if(!exact(body, ["target", "value"]) || typeof body.value !== "number" || body.value < 0) return null;
    const threshold = real(body.value);
    return threshold === null ? null : { command: "environment.lightThreshold", updates: [["light_threshold", threshold]] };
  }
  if(body.target === "lightInterval" || body.target === "climateInterval")
  {
    if(!exact(body, ["target", "milliseconds"]) || typeof body.milliseconds !== "number" ||
      !Number.isSafeInteger(body.milliseconds) || body.milliseconds < 0 || body.milliseconds > 4294967296) return null;
    return body.target === "lightInterval"
      ? { command: "environment.lightInterval", updates: [["light_interval_ms", body.milliseconds]] }
      : { command: "environment.climateInterval", updates: [["climate_interval_ms", body.milliseconds]] };
  }
  return null;
}
