import type { BoardType } from "../serial/boardType.js";
import type { RecoveryEvent } from "../recovery/record.js";
import { validPlantId } from "../sinks/sink.js";
import type { ControllerEventResult } from "../sinks/sink.js";
import { parseCommand, type CommandName } from "../serial/commands.js";

export class ControllerTransportError extends Error
{
  constructor(cause: unknown)
  {
    super("Controller API is unreachable", { cause });
  }
}

export interface ControllerBoard
{
  id: string;
  name: string;
  type: BoardType;
  portPath: string;
  baudRate: number;
  enabled: boolean;
  maintenanceDisabled: boolean;
}

export interface BoardConfigurationSnapshot
{
  boardId: string;
  boardType: BoardType;
  commands: string[];
  notices: string[];
  moistureIdentities: { plant: number; plantId: string }[];
  zoneIdentities: { zone: number; zoneId: string }[];
  plannedDay: string;
  staleSchedule: boolean;
}

export interface DailySchedulePlan
{
  boardId: string;
  plannedDay: string;
  commands: string[];
  zoneIdentities: { zone: number; zoneId: string }[];
  notices: { zone: number; type: "temperature" | "humidity" | "light"; message: string }[];
}

const configurationCommands: ReadonlySet<CommandName> = new Set([
  "plant.addPlant", "plant.addWaterLevelSensor", "plant.addPump", "plant.updatePump", "plant.valve", "plant.watering",
  "plant.interval", "plant.relayExpanders",
  "environment.addFan", "environment.addDht22", "environment.addCht832x", "environment.addSht45",
  "environment.addHumidifier", "environment.addLuminositySensor", "environment.addLight", "environment.addHeater",
  "environment.addZone", "environment.autoCooling", "environment.autoHeating", "environment.autoHumidity",
  "environment.autoLighting", "environment.humiditySchedule", "environment.relayExpanders",
  "environment.coolingTemperatures", "environment.lightThreshold", "environment.heatingTemperatures",
  "environment.lightSchedule", "environment.humidityTargets", "environment.temperatureSchedule",
  "environment.lightInterval", "environment.climateInterval",
  "window.automatic", "window.temperatures", "window.zone",
]);

function isRecord(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoard(value: unknown): value is ControllerBoard
{
  if(!isRecord(value)) return false;
  return validDatabaseId(value.id) &&
    typeof value.name === "string" && value.name.length > 0 &&
    (value.type === "plant" || value.type === "environment" || value.type === "window") &&
    typeof value.portPath === "string" && value.portPath.length > 0 &&
    typeof value.baudRate === "number" && Number.isSafeInteger(value.baudRate) && value.baudRate > 0 &&
    typeof value.enabled === "boolean" && typeof value.maintenanceDisabled === "boolean";
}

function validDatabaseId(value: unknown): value is string
{
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

function validDay(value: unknown): value is string
{
  if(typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function validatePlantWateringPlan(commands: readonly string[]): void
{
  const plants = new Set<number>();
  const pumps = new Set<number>();
  const pumpAssignments = new Set<number>();
  const disabledWatering = new Set<number>();
  const enabledWatering = new Set<number>();
  const valveAssignments = new Set<number>();
  const valves = new Set<number>();
  for(const line of commands)
  {
    const command = parseCommand("plant", line);
    if(!command) continue;
    const sensor = command.args[0];
    if(command.name === "plant.addPlant" || command.name === "plant.addPump")
    {
      const targets = command.name === "plant.addPlant" ? plants : pumps;
      if(typeof sensor !== "number" || sensor <= 0 || targets.has(sensor))
        throw new Error("Controller returned invalid plant or pump configuration");
      targets.add(sensor);
    }
    else if(command.name === "plant.updatePump")
    {
      const pump = command.args[1];
      if(typeof sensor !== "number" || typeof pump !== "number" ||
        !plants.has(sensor) || !pumps.has(pump) || pumpAssignments.has(sensor) || enabledWatering.has(sensor))
        throw new Error("Controller returned invalid water-pump assignment");
      pumpAssignments.add(sensor);
    }
    else if(command.name === "plant.valve")
    {
      const valve = command.args[5];
      if(typeof sensor !== "number" || typeof valve !== "number" || valve <= 0 ||
        !disabledWatering.has(sensor) || valveAssignments.has(sensor) || valves.has(valve) || enabledWatering.has(sensor))
        throw new Error("Controller returned invalid water-valve assignment");
      valveAssignments.add(sensor);
      valves.add(valve);
    }
    else if(command.name === "plant.watering")
    {
      const enabled = command.args[1];
      if(typeof sensor !== "number" || typeof enabled !== "boolean" || !plants.has(sensor))
        throw new Error("Controller returned invalid watering configuration");
      if(!enabled)
      {
        if(disabledWatering.has(sensor)) throw new Error("Controller returned duplicate watering configuration");
        disabledWatering.add(sensor);
      }
      else
      {
        if(!disabledWatering.has(sensor) || !pumpAssignments.has(sensor) ||
          !valveAssignments.has(sensor) || enabledWatering.has(sensor))
          throw new Error("Controller returned unsafe watering configuration");
        enabledWatering.add(sensor);
      }
    }
  }
  if([...plants].some((sensor) => !disabledWatering.has(sensor)))
    throw new Error("Controller returned plant configuration without explicitly disabling watering");
}

export class ParserControllerClient
{
  private readonly url: URL;
  private readonly eventsUrl: URL;
  private readonly secret: string;

  constructor(address: string, secret: string | undefined, private readonly timeoutMs = 3000)
  {
    let url: URL;
    try { url = new URL(address); }
    catch(error)
    {
      if(error instanceof TypeError) throw new Error("Controller API URL must be a valid HTTP loopback URL");
      throw error;
    }
    if(url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash)
      throw new Error("Controller API URL must be an HTTP loopback URL without credentials, query, or fragment");
    if(!secret || !/^[\x21-\x7e]{32,256}$/.test(secret))
      throw new Error("PARSER_NOTIFICATION_SECRET must contain 32 to 256 printable ASCII characters without spaces");
    if(!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("Controller API timeout must be a positive integer");
    if(url.hostname === "localhost") url.hostname = "127.0.0.1";
    this.url = new URL("/internal/parser/boards", url);
    this.eventsUrl = new URL("/internal/parser/events", url);
    this.secret = secret;
  }

  async boards(): Promise<ControllerBoard[]>
  {
    const response = await fetch(this.url, {
      headers: { "x-ezgreen-parser-secret": this.secret },
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if(!response.ok)
    {
      if(response.body) await response.body.cancel();
      throw new Error(`Controller board registry request failed with HTTP ${response.status}`);
    }
    let body: unknown;
    try { body = await response.json(); }
    catch(error)
    {
      if(error instanceof SyntaxError) throw new Error("Controller returned invalid board registry JSON");
      throw error;
    }
    if(!isRecord(body) || !Array.isArray(body.boards) || !body.boards.every(isBoard))
      throw new Error("Controller returned an invalid board registry");
    return body.boards;
  }

  async dailySchedules(boardId: string): Promise<DailySchedulePlan>
  {
    if(!validDatabaseId(boardId)) throw new Error("Invalid board ID");
    const url = new URL(`/internal/parser/boards/${boardId}/daily-schedules`, this.url);
    const response = await fetch(url, {
      headers: { "x-ezgreen-parser-secret": this.secret },
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if(!response.ok)
    {
      if(response.body) await response.body.cancel();
      throw new Error(`Controller daily schedules request failed with HTTP ${response.status}`);
    }
    let body: unknown;
    try { body = await response.json(); }
    catch(error)
    {
      if(error instanceof SyntaxError) throw new Error("Controller returned invalid daily schedule JSON");
      throw error;
    }
    if(!isRecord(body) || body.boardId !== boardId || !validDay(body.plannedDay) ||
      !Array.isArray(body.commands) || !Array.isArray(body.notices) || !Array.isArray(body.zoneIdentities))
      throw new Error("Controller returned an invalid daily schedule plan");
    const zones = new Set<number>();
    const zoneIds = new Set<string>();
    const zoneIdentities: DailySchedulePlan["zoneIdentities"] = [];
    const rawZoneIdentities: unknown[] = body.zoneIdentities;
    for(const identity of rawZoneIdentities)
    {
      if(!isRecord(identity) || typeof identity.zone !== "number" || !Number.isSafeInteger(identity.zone) ||
        identity.zone < 0 || !validDatabaseId(identity.zoneId) || zones.has(identity.zone) || zoneIds.has(identity.zoneId))
        throw new Error("Controller returned invalid daily schedule identities");
      zones.add(identity.zone);
      zoneIds.add(identity.zoneId);
      zoneIdentities.push({ zone: identity.zone, zoneId: identity.zoneId });
    }
    const commands: string[] = [];
    const rawCommands: unknown[] = body.commands;
    for(const line of rawCommands)
    {
      if(typeof line !== "string" || !line.endsWith("\n") || /[\r\0]/.test(line) ||
        line.slice(0, -1).includes("\n")) throw new Error("Controller returned an invalid daily schedule command");
      const command = parseCommand("environment", line);
      if(!command || !["environment.temperatureSchedule", "environment.humiditySchedule", "environment.lightSchedule"]
        .includes(command.name)) throw new Error("Controller returned an invalid daily schedule command");
      if(typeof command.args[0] !== "number" || !zones.has(command.args[0]))
        throw new Error("Controller returned an invalid daily schedule identity");
      commands.push(line);
    }
    const notices: DailySchedulePlan["notices"] = [];
    const rawNotices: unknown[] = body.notices;
    for(const notice of rawNotices)
    {
      if(!isRecord(notice) || typeof notice.zone !== "number" || !Number.isSafeInteger(notice.zone) || notice.zone < 0 ||
        (notice.type !== "temperature" && notice.type !== "humidity" && notice.type !== "light") ||
        typeof notice.message !== "string") throw new Error("Controller returned an invalid daily schedule notice");
      notices.push({ zone: notice.zone, type: notice.type, message: notice.message });
    }
    return { boardId, plannedDay: body.plannedDay, commands, zoneIdentities, notices };
  }

  async configuration(boardId: string, boardType: BoardType): Promise<BoardConfigurationSnapshot>
  {
    if(!validDatabaseId(boardId)) throw new Error("Invalid board ID");
    const url = new URL(`/internal/parser/boards/${boardId}/configuration`, this.url);
    const response = await fetch(url, {
      headers: { "x-ezgreen-parser-secret": this.secret },
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if(!response.ok)
    {
      if(response.body) await response.body.cancel();
      throw new Error(`Controller board configuration request failed with HTTP ${response.status}`);
    }
    let body: unknown;
    try { body = await response.json(); }
    catch(error)
    {
      if(error instanceof SyntaxError) throw new Error("Controller returned invalid board configuration JSON");
      throw error;
    }
    if(!isRecord(body) || body.boardId !== boardId || body.boardType !== boardType ||
      !Array.isArray(body.commands) || !Array.isArray(body.notices) ||
      !Array.isArray(body.moistureIdentities) || !Array.isArray(body.zoneIdentities) || typeof body.plannedDay !== "string" ||
      !/^\d{4}-\d{2}-\d{2}$/.test(body.plannedDay) || typeof body.staleSchedule !== "boolean" ||
      (body.staleSchedule && boardType !== "environment"))
      throw new Error("Controller returned an invalid board configuration");
    const plannedDay = new Date(`${body.plannedDay}T00:00:00.000Z`);
    if(!Number.isFinite(plannedDay.getTime()) || plannedDay.toISOString().slice(0, 10) !== body.plannedDay)
      throw new Error("Controller returned an invalid board configuration date");
    const notices: string[] = [];
    const rawNotices: unknown[] = body.notices;
    for(const notice of rawNotices)
    {
      if(typeof notice !== "string") throw new Error("Controller returned an invalid board configuration notice");
      notices.push(notice);
    }
    const plants = new Set<number>();
    const waterSensors = new Set<number>();
    const pumps = new Set<number>();
    const zones = new Set<number>();
    const commands: string[] = [];
    const rawCommands: unknown[] = body.commands;
    for(const line of rawCommands)
    {
      if(typeof line !== "string" || !line.endsWith("\n") || /[\r\0]/.test(line) ||
        line.slice(0, -1).includes("\n")) throw new Error("Controller returned an invalid board configuration command");
      const command = parseCommand(boardType, line);
      if(!command || !configurationCommands.has(command.name))
        throw new Error("Controller returned an invalid board configuration command");
      commands.push(line);
      if(command.name === "plant.addPlant")
      {
        const plant = command.args[0];
        if(typeof plant !== "number" || plant <= 0 || plants.has(plant)) throw new Error("Controller returned invalid plant configuration");
        plants.add(plant);
      }
      if(command.name === "plant.addWaterLevelSensor")
      {
        const sensor = command.args[0];
        if(typeof sensor !== "number" || sensor <= 0 || waterSensors.has(sensor))
          throw new Error("Controller returned invalid water-level sensor configuration");
        waterSensors.add(sensor);
      }
      if(command.name === "plant.addPump")
      {
        const pump = command.args[0];
        if(typeof pump !== "number" || pump <= 0 || pumps.has(pump))
          throw new Error("Controller returned invalid water-pump configuration");
        pumps.add(pump);
      }
      if(command.name === "environment.addZone")
      {
        const zone = command.args[0];
        if(typeof zone !== "number" || zones.has(zone)) throw new Error("Controller returned duplicate zone configuration");
        zones.add(zone);
      }
    }
    if(boardType === "plant") validatePlantWateringPlan(commands);
    const identities = new Set<number>();
    const plantIds = new Set<string>();
    const moistureIdentities: BoardConfigurationSnapshot["moistureIdentities"] = [];
    const rawIdentities: unknown[] = body.moistureIdentities;
    for(const identity of rawIdentities)
    {
      if(!isRecord(identity) || typeof identity.plant !== "number" || !Number.isSafeInteger(identity.plant) ||
        !validPlantId(identity.plantId) || !plants.has(identity.plant) || identities.has(identity.plant) ||
        plantIds.has(identity.plantId))
        throw new Error("Controller returned invalid moisture identities");
      identities.add(identity.plant);
      plantIds.add(identity.plantId);
      moistureIdentities.push({ plant: identity.plant, plantId: identity.plantId });
    }
    if(identities.size !== plants.size) throw new Error("Controller returned incomplete moisture identities");
    const zoneNumbers = new Set<number>();
    const zoneIds = new Set<string>();
    const zoneIdentities: BoardConfigurationSnapshot["zoneIdentities"] = [];
    const rawZones: unknown[] = body.zoneIdentities;
    for(const identity of rawZones)
    {
      if(!isRecord(identity) || typeof identity.zone !== "number" || !Number.isSafeInteger(identity.zone) ||
        !validDatabaseId(identity.zoneId) || !zones.has(identity.zone) || zoneNumbers.has(identity.zone) ||
        zoneIds.has(identity.zoneId))
        throw new Error("Controller returned invalid zone identities");
      zoneNumbers.add(identity.zone);
      zoneIds.add(identity.zoneId);
      zoneIdentities.push({ zone: identity.zone, zoneId: identity.zoneId });
    }
    if(zoneNumbers.size !== zones.size) throw new Error("Controller returned incomplete zone identities");
    return {
      boardId, boardType, commands, notices,
      moistureIdentities, zoneIdentities, plannedDay: body.plannedDay, staleSchedule: body.staleSchedule,
    };
  }

  async submitEvent(event: RecoveryEvent): Promise<boolean | ControllerEventResult>
  {
    let response: Response;
    try
    {
      response = await fetch(this.eventsUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ezgreen-parser-secret": this.secret },
        body: JSON.stringify({ eventId: event.id, type: event.type, record: event.record }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    }
    catch(error)
    {
      throw new ControllerTransportError(error);
    }
    if(!response.ok)
    {
      if(response.body) await response.body.cancel();
      throw new Error(`Controller parser event request failed with HTTP ${response.status}`);
    }

    let body: unknown;
    try { body = await response.json(); }
    catch(error)
    {
      if(error instanceof SyntaxError) throw new Error("Controller returned invalid parser event JSON");
      throw error;
    }
    if(!isRecord(body) || body.accepted !== true || typeof body.changed !== "boolean" ||
      (body.notificationsHandled !== undefined && body.notificationsHandled !== true) ||
      (body.persistence !== undefined && body.persistence !== "committed" && body.persistence !== "staged") ||
      (body.persistence === "staged" && (body.changed || body.notificationsHandled !== true)))
      throw new Error("Controller returned an invalid parser event result");
    if(body.notificationsHandled === true) return { changed: body.changed, notificationsHandled: true,
      ...(body.persistence === undefined ? {} : { persistence: body.persistence }) };
    return body.changed;
  }
}
