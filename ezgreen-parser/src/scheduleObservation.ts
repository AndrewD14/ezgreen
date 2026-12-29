import { parseCommand } from "./serial/commands.js";
import { validPlantId } from "./sinks/sink.js";

export interface TemperatureScheduleObservation
{
  boardId: string;
  temperatures: { zone: number; zoneId: string; dayStart: number; nightStart: number }[];
}

export function validTemperatureScheduleObservation(value: unknown): value is TemperatureScheduleObservation
{
  if(!value || typeof value !== "object" || Array.isArray(value) ||
    !("boardId" in value) || !validPlantId(value.boardId) ||
    !("temperatures" in value) || !Array.isArray(value.temperatures) ||
    Object.keys(value).some((key) => key !== "boardId" && key !== "temperatures")) return false;
  const zones = new Set<number>();
  const identities = new Set<string>();
  const temperatures: unknown[] = value.temperatures;
  for(const item of temperatures)
  {
    if(!item || typeof item !== "object" || Array.isArray(item) ||
      !("zone" in item) || typeof item.zone !== "number" || !Number.isInteger(item.zone) ||
      item.zone < 0 || item.zone > 2147483647 || !("zoneId" in item) || !validPlantId(item.zoneId) ||
      !("dayStart" in item) || typeof item.dayStart !== "number" || !Number.isInteger(item.dayStart) ||
      item.dayStart < 0 || item.dayStart >= 1440 ||
      !("nightStart" in item) || typeof item.nightStart !== "number" || !Number.isInteger(item.nightStart) ||
      item.nightStart < 0 || item.nightStart >= 1440 || zones.has(item.zone) || identities.has(item.zoneId) ||
      Object.keys(item).some((key) => !["zone", "zoneId", "dayStart", "nightStart"].includes(key))) return false;
    zones.add(item.zone);
    identities.add(item.zoneId);
  }
  return true;
}

export function temperatureScheduleObservation(
  boardId: string, commands: readonly string[], zoneIdentities: readonly { zone: number; zoneId: string }[],
): TemperatureScheduleObservation
{
  const temperatures: TemperatureScheduleObservation["temperatures"] = [];
  for(const line of commands)
  {
    const command = parseCommand("environment", line);
    if(command?.name !== "environment.temperatureSchedule") continue;
    const [zone, dayHour, dayMinute, nightHour, nightMinute] = command.args;
    const identity = zoneIdentities.find((item) => item.zone === zone);
    if(typeof zone !== "number" || !identity || typeof dayHour !== "number" || typeof dayMinute !== "number" ||
      typeof nightHour !== "number" || typeof nightMinute !== "number")
      throw new Error("Temperature schedule identity is unavailable");
    temperatures.push({ zone, zoneId: identity.zoneId, dayStart: dayHour * 60 + dayMinute,
      nightStart: nightHour * 60 + nightMinute });
  }
  const observation = { boardId, temperatures };
  if(!validTemperatureScheduleObservation(observation)) throw new Error("Invalid temperature schedule observation");
  return observation;
}
