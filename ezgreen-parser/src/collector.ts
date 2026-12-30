import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { messageKey, parseMessage, type ErrorMessage, type ParsedMessage } from "./serial/serialProtocol.js";
import { CommandSequencer } from "./serial/commandSequencer.js";
import { formatCommand, parseCommand, wateringConfigurationFingerprint, type ParsedCommand } from "./serial/commands.js";
import {
  listPorts,
  SerialDevice,
  type PortInfo,
  type SerialDeviceConfig,
  type SerialDeviceStatus,
  type BoardType,
} from "./serial/serialUsb.js";
import type { CommandOutcomeRecord, ConnectionEventKind, ConnectionRecord, ReadingRecord, UnparsedRecord } from "./sinks/sink.js";
import { hasZoneIdentity, validMoistureCalibration } from "./sinks/sink.js";
import type { BoardConfigurationSnapshot, DailySchedulePlan } from "./controller/client.js";
import { validatePlantWateringPlan } from "./controller/client.js";
import { temperatureScheduleObservation, type TemperatureScheduleObservation } from "./scheduleObservation.js";

export interface DeviceStatusEvent
{
  device: string;
  path: string;
  status: SerialDeviceStatus;
  /** True once the device has reached "connected" at least once since the parser started. */
  wasConnected: boolean;
}

export interface DeviceErrorEvent
{
  device: string;
  path: string;
  error: Error;
}

export type BoardTestResult =
  | { status: "reply"; message: Exclude<ParsedMessage, ErrorMessage> }
  | { status: "boardError"; message: ErrorMessage }
  | { status: "timeout" }
  | { status: "disconnected" };

export type WindowModeResult =
  | { status: "confirmed"; message: Extract<ParsedMessage, { kind: "windowAutomatic" }> }
  | { status: "unconfirmed"; written: number; writeUncertain: boolean;
      reason: "operation_failed" | "ack_timeout" | "timeout" | "boardError" | "disconnected" | "unexpected_reply" | "mismatch";
      boardError?: ErrorMessage };

export type WindowMoveResult =
  | { status: "accepted"; message: Extract<ParsedMessage, { kind: "windowAutomatic" }> }
  | { status: "unconfirmed"; phase: "mode"; mode: Extract<WindowModeResult, { status: "unconfirmed" }> }
  | { status: "unconfirmed"; phase: "movement"; writeUncertain: boolean };

export interface ScheduleGuard
{
  board: string;
  boardId: string;
  generation: string;
}

class BoardReceiptTimeout extends Error {}

export class ParserApiRequestError extends Error
{
  constructor(readonly code: "unavailable" | "busy" | "invalid-command" | "schedule-guard-rejected", message: string)
  {
    super(message);
  }
}

// Named "deviceError" (not "error") so an unhandled one never throws out of the emitter.
export interface CollectorEvents
{
  reading: [record: ReadingRecord];
  unparsed: [record: UnparsedRecord];
  connection: [record: ConnectionRecord];
  commandOutcome: [record: CommandOutcomeRecord];
  status: [event: DeviceStatusEvent];
  deviceError: [event: DeviceErrorEvent];
  dailyScheduleStatus: [event: { device: string; state: "updated" | "failed"; message: string | null; notices: string[];
    boardId?: string; scheduleObservation?: TemperatureScheduleObservation }];
  outputStatus: [event: { device: string; state: "normal" | "warning" | "alert" | null }];
  initializationIssue: [event: { device: string; message: string }];
  initializationStatus: [event: { device: string; state: "initialized" | "failed"; message: string | null; notices: string[];
    boardId?: string; scheduleObservation?: TemperatureScheduleObservation }];
}

export interface CollectorOptions
{
  configs?: SerialDeviceConfig[];
  loadConfigs?: () => Promise<SerialDeviceConfig[]>;
  simulatorEnabled?: boolean;
  clockSyncOnConnect?: boolean;
  loadConfiguration?: (boardId: string, boardType: BoardType) => Promise<BoardConfigurationSnapshot>;
  loadDailySchedules?: (boardId: string) => Promise<DailySchedulePlan>;
  initializationTimeoutMs?: number;
  /** How often to re-scan ports and (re)open configured devices. */
  discoveryIntervalMs?: number;
}

export interface DeviceSnapshot
{
  device: string;
  boardId?: string | null;
  path: string;
  status: SerialDeviceStatus;
  wasConnected: boolean;
  connectedAt?: Date | null;
  maintenanceDisabled: boolean;
  initialization: "waiting" | "initializing" | "initialized" | "failed" | null;
  scheduleGeneration: string | null;
  outputStatus: "normal" | "warning" | "alert" | null;
  /** Latest non-error reading per key, most recent first. */
  readings: ReadingRecord[];
  /** Latest reported errors that have not been explicitly cleared. */
  errors: ReadingRecord[];
}

export interface PlantWateringSetup
{
  pump?: number;
  valve?: { id: number; potSize: number; plantType: number; expander: number; relay: number };
}

export function validPlantWateringSetup(value: unknown): value is PlantWateringSetup
{
  if(!value || typeof value !== "object" || Array.isArray(value)) return false;
  const setup = value as Record<string, unknown>;
  const uint = (item: unknown): item is number => typeof item === "number" && Number.isSafeInteger(item) && item >= 0;
  if(Object.keys(setup).some((key) => key !== "pump" && key !== "valve") ||
    (setup.pump !== undefined && (!uint(setup.pump) || setup.pump === 0))) return false;
  if(setup.valve === undefined) return true;
  if(!setup.valve || typeof setup.valve !== "object" || Array.isArray(setup.valve)) return false;
  const valve = setup.valve as Record<string, unknown>;
  return Object.keys(valve).length === 5 &&
    uint(valve.id) && valve.id > 0 && uint(valve.potSize) && uint(valve.plantType) &&
    uint(valve.expander) && uint(valve.relay);
}

interface InitializationState
{
  device: SerialDevice;
  boardId: string;
  status: "waiting" | "initializing" | "initialized" | "failed";
  readyTimer: NodeJS.Timeout | null;
  waiter: { expected: "acknowledged" | "configurationComplete"; final: boolean; acknowledged: boolean;
    resolve: () => void; reject: (error: Error) => void } | null;
  identities: Map<number, string>;
  moistureCalibrations: Map<number, { dry: number; wet: number }>;
  moistureLocations: Map<number, { bus: number; expander: number; port: number }>;
  wateringConfiguration: string | null;
  wateringReady: Set<number>;
  zoneIdentities: Map<number, string>;
  outputSensorIds: Set<string>;
  scheduleGeneration: string | null;
  knownTemperatureSchedules: TemperatureScheduleObservation["temperatures"];
  confirmed: boolean;
  pendingReadings: { line: string; receivedAt: Date }[];
}

interface CommandReceipt
{
  expected: "acknowledged" | "configurationComplete";
  matches: ((message: ParsedMessage) => boolean) | null;
  acknowledged: boolean;
  timer: NodeJS.Timeout | null;
}

interface ReceiptState
{
  device: SerialDevice;
  pending: CommandReceipt[];
  uncertain: boolean;
  changed: Set<() => void>;
}

interface OutputWatchdog
{
  device: SerialDevice;
  state: "normal" | "warning" | "alert";
  timer: NodeJS.Timeout | null;
}

/** Owns serial ports and emits every parsed reading. */
export class Collector extends EventEmitter<CollectorEvents>
{
  private configs: SerialDeviceConfig[];
  private readonly loadConfigs?: () => Promise<SerialDeviceConfig[]>;
  private readonly discoveryIntervalMs: number;
  private readonly simulatorEnabled: boolean;
  private readonly clockSyncOnConnect: boolean;
  private readonly loadConfiguration?: CollectorOptions["loadConfiguration"];
  private readonly loadDailySchedules?: CollectorOptions["loadDailySchedules"];
  private readonly initializationTimeoutMs: number;
  private readonly initialization = new Map<string, InitializationState>();
  private readonly wateringOperation = Symbol("watering");
  private readonly receipts = new Map<string, ReceiptState>();
  private readonly dailyUpdates = new Map<string, { done: Promise<void> }>();
  private readonly windowOperations = new Map<string, { token: symbol; done: Promise<void> }>();
  private readonly scheduleGuards = new Map<string, { token: symbol; done: Promise<void> }>();
  private readonly outputWatchdogs = new Map<string, OutputWatchdog>();
  private readonly devices = new Map<string, SerialDevice>();
  private readonly latestByDevice = new Map<string, Map<string, ReadingRecord>>();
  private readonly errorsByDevice = new Map<string, Map<string, ReadingRecord>>();
  private readonly maintenanceDisabled = new Set<string>();
  private readonly maintenanceQueues = new Map<string, CommandSequencer>();
  private readonly maintenanceRequests = new Map<string, symbol>();
  private readonly maintenancePending = new Set<Promise<void>>();
  private readonly tests = new Map<string, {
    acknowledged: boolean;
    matches: (message: ParsedMessage) => boolean;
    finish: (result: BoardTestResult) => void;
    done: Promise<BoardTestResult>;
    timer: NodeJS.Timeout;
  }>();
  private readonly everConnected = new Set<string>();
  private readonly connectedNow = new Set<string>();
  private readonly connectedAt = new Map<string, Date>();
  private discoveryTimer: NodeJS.Timeout | null = null;
  private syncing: Promise<void> | null = null;
  private running = false;

  constructor(options: CollectorOptions = {})
  {
    super();

    this.configs = options.configs ?? [];
    this.loadConfigs = options.loadConfigs;
    this.discoveryIntervalMs = options.discoveryIntervalMs ?? 5000;
    this.simulatorEnabled = options.simulatorEnabled ?? false;
    this.clockSyncOnConnect = options.clockSyncOnConnect ?? false;
    this.loadConfiguration = options.loadConfiguration;
    this.loadDailySchedules = options.loadDailySchedules;
    this.initializationTimeoutMs = options.initializationTimeoutMs ?? 30000;
    if(!Number.isSafeInteger(this.initializationTimeoutMs) || this.initializationTimeoutMs < 1)
      throw new Error("Invalid initialization timeout");
    for(const config of this.configs)
      if(config.maintenanceDisabled) this.maintenanceDisabled.add(config.name);
    this.setMaxListeners(0);
  }

  get isRunning(): boolean
  {
    return this.running;
  }

  async start(): Promise<void>
  {
    if(this.running) return;

    this.running = true;

    await this.sync();

    this.discoveryTimer = setInterval(() => {
      void this.sync();
    }, this.discoveryIntervalMs);
  }

  async stop(): Promise<void>
  {
    this.running = false;

    if(this.discoveryTimer)
    {
      clearInterval(this.discoveryTimer);

      this.discoveryTimer = null;
    }

    // In-flight maintenance or discovery must finish before ports are closed.
    await Promise.allSettled([...this.maintenancePending]);
    await this.syncing;

    await Promise.allSettled(
      [...this.devices.values()].map((device) => device.close()),
    );
    this.devices.clear();
  }

  /** Re-scan ports; open configured devices that are present, drop ones that vanished. */
  sync(): Promise<void>
  {
    if(this.syncing) return this.syncing;

    this.syncing = this.runSync().finally(() => {
      this.syncing = null;
    });

    return this.syncing;
  }

  send(name: string, command: string, expectedBoardId?: string, expectedZoneId?: string, operation?: symbol,
    guard?: () => boolean, expectedPlantId?: string): Promise<void>
  {
    if(expectedBoardId !== undefined && this.configs.find((config) => config.name === name)?.boardId !== expectedBoardId)
      return Promise.reject(new ParserApiRequestError("unavailable", "Board identity does not match"));
    if(this.configs.find((config) => config.name === name)?.enabled === false)
      return Promise.reject(new Error(`Device disabled in board registry: ${name}`));
    if(this.maintenanceDisabled.has(name)) return Promise.reject(new Error(`Device disabled for maintenance: ${name}`));
    if(this.loadConfiguration && this.initialization.get(name)?.status !== "initialized")
      return Promise.reject(new ParserApiRequestError("unavailable", "Board is not initialized"));
    if(this.tests.has(name)) return Promise.reject(new ParserApiRequestError("busy", "A test request is in progress for this device"));
    if(this.dailyUpdates.has(name)) return Promise.reject(new ParserApiRequestError("busy", "A daily schedule update is in progress"));
    if(this.scheduleGuards.has(name)) return Promise.reject(new ParserApiRequestError("busy", "A schedule-guarded operation is in progress"));
    if(this.windowOperations.has(name) && this.windowOperations.get(name)?.token !== operation)
      return Promise.reject(new ParserApiRequestError("busy", "A window operation is in progress"));
    const device = this.devices.get(name);

    if(!device) return Promise.reject(new Error(`Unknown or disconnected device: ${name}`));
    const config = this.configs.find((item) => item.name === name);
    if(!config?.boardType) return Promise.reject(new ParserApiRequestError("unavailable", "Device board type is not configured"));
    const parsed = parseCommand(config.boardType, command);
    if(/[\r\n\0]/.test(command) || !parsed)
      return Promise.reject(new ParserApiRequestError("invalid-command", "Command does not match the board protocol"));
    if(parsed && deferredWateringCommand(parsed) &&
      !(parsed.name === "plant.watering" && operation === this.wateringOperation))
      return Promise.reject(new ParserApiRequestError("unavailable", "Watering and tank-level controls are not available"));
    const zone = parsed.args[0];
    const matchesZone = (): boolean => {
      if(expectedZoneId === undefined) return true;
      const state = this.initialization.get(name);
      return expectedBoardId !== undefined && state?.device === device && state.status === "initialized" &&
        (parsed.name === "environment.cooling" || parsed.name === "environment.heating" ||
          parsed.name === "environment.humidifiers" || parsed.name === "environment.autoCooling" ||
          parsed.name === "environment.autoHeating" || parsed.name === "environment.autoHumidity" ||
          parsed.name === "environment.autoLighting" || parsed.name === "environment.coolingTemperatures" ||
          parsed.name === "environment.heatingTemperatures" || parsed.name === "environment.humidityTargets" ||
          parsed.name === "environment.lightThreshold" || parsed.name === "environment.lightInterval" ||
          parsed.name === "environment.climateInterval") &&
        typeof zone === "number" && state.zoneIdentities.get(zone) === expectedZoneId;
    };
    if(!matchesZone()) return Promise.reject(new ParserApiRequestError("unavailable", "Zone identity does not match"));
    const initialization = this.initialization.get(name);
    const matchesPlant = (): boolean => {
      if(expectedPlantId === undefined) return true;
      const state = this.initialization.get(name);
      const location = typeof zone === "number" ? state?.moistureLocations.get(zone) : undefined;
      const calibration = typeof zone === "number" ? state?.moistureCalibrations.get(zone) : undefined;
      if(expectedBoardId === undefined || typeof zone !== "number" || state !== initialization ||
        state?.device !== device || state.status !== "initialized" || state.identities.get(zone) !== expectedPlantId)
        return false;
      if(parsed.name === "plant.watering") return operation === this.wateringOperation;
      return parsed.name === "plant.updatePlant" && location?.bus === parsed.args[1] &&
        location.expander === parsed.args[2] && location.port === parsed.args[3] &&
        calibration?.dry === parsed.args[4] && calibration.wet === parsed.args[5];
    };
    if(!matchesPlant()) return Promise.reject(new ParserApiRequestError("unavailable", "Initialized plant configuration does not match"));
    if(initialization?.device === device)
    {
      if(parsed.name === "environment.temperatureSchedule" || parsed.name === "environment.addZone" ||
        parsed.name === "environment.removeZone")
      {
        initialization.scheduleGeneration = null;
        initialization.knownTemperatureSchedules = [];
      }
      if(parsed.name === "plant.initialize")
      {
        initialization.wateringConfiguration = null;
        initialization.identities.clear();
        initialization.moistureCalibrations.clear();
        initialization.moistureLocations.clear();
      }
      else if(parsed.name === "plant.addPlant" || (parsed.name === "plant.updatePlant" && expectedPlantId === undefined) ||
        parsed.name === "plant.removePlant")
      {
        initialization.wateringConfiguration = null;
        const plant = parsed.args[0];
        if(typeof plant === "number")
        {
          initialization.identities.delete(plant);
          initialization.moistureCalibrations.delete(plant);
          initialization.moistureLocations.delete(plant);
        }
      }
      else if(parsed.name === "plant.updatePlant" || parsed.name === "plant.interval" ||
        parsed.name === "plant.relayExpanders") initialization.wateringConfiguration = null;
      else if((parsed.name === "environment.addZone" || parsed.name === "environment.removeZone") && typeof zone === "number")
        initialization.zoneIdentities.delete(zone);
    }
    const receipt = this.trackCommand(name, device, parsed);
    let plantWriteStarted = false;
    let writeStarted = false;
    return device.writeLine(command, () => {
      const allowed = this.running && !this.maintenanceDisabled.has(name) &&
        (expectedBoardId === undefined || (this.devices.get(name) === device &&
          this.configs.find((item) => item.name === name)?.boardId === expectedBoardId)) &&
        matchesZone() && matchesPlant() && (!guard || guard());
      if(allowed && expectedPlantId !== undefined && typeof zone === "number")
        plantWriteStarted = true;
      if(allowed && initialization?.device === device)
      {
        if(parsed.name === "plant.addPlant" && typeof zone === "number")
          initialization.outputSensorIds.add(`plant:${zone}`);
        if(parsed.name === "plant.removePlant" && typeof zone === "number")
          initialization.outputSensorIds.delete(`plant:${zone}`);
        if(["environment.addDht22", "environment.addCht832x", "environment.addSht45",
          "environment.addLuminositySensor"].includes(parsed.name) && typeof zone === "number")
          initialization.outputSensorIds.add(`environment:${zone}`);
        if(["environment.removeHumiditySensor", "environment.removeLuminositySensor"].includes(parsed.name) &&
          typeof zone === "number")
          initialization.outputSensorIds.delete(`environment:${zone}`);
        this.refreshOutputWatchdogEligibility(name, initialization);
      }
      if(allowed && receipt?.entry && this.receipts.get(name) === receipt.state && !receipt.state.uncertain)
      {
        receipt.entry.timer = setTimeout(() => {
          if(this.receipts.get(name) !== receipt.state) return;
          this.invalidateReceipts(name, receipt.state);
          console.error(`[${name}] Board command response timed out; test requests require a reconnect`);
        }, 30000);
      }
      writeStarted = allowed;
      return allowed;
    }).then(() => {
      this.emitCommandOutcome(config, "write", command, "written");
    }).catch((error: unknown) => {
      if(writeStarted) this.emitCommandOutcome(config, "write", command, "writeFailed");
      if(receipt) this.invalidateReceipts(name, receipt.state);
      if(!matchesZone()) throw new ParserApiRequestError("unavailable", "Zone identity does not match");
      if(expectedPlantId !== undefined && !plantWriteStarted && !matchesPlant())
        throw new ParserApiRequestError("unavailable", "Initialized plant configuration does not match");
      throw error;
    });
  }

  async test(name: string, commandLine: string, expectedBoardId?: string, expectedPlantId?: string, operation?: symbol): Promise<BoardTestResult>
  {
    if(this.loadConfiguration && this.initialization.get(name)?.status !== "initialized")
      throw new ParserApiRequestError("unavailable", "Board is not initialized");
    if(this.maintenanceDisabled.has(name)) throw new ParserApiRequestError("unavailable", "Device disabled for maintenance");
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    if(!config || config.enabled === false || !device || !device.isOpen || !this.running)
      throw new ParserApiRequestError("unavailable", "Unknown or disconnected device");
    const matchesBoard = (): boolean => expectedBoardId === undefined ||
      (this.devices.get(name) === device && this.configs.find((item) => item.name === name)?.boardId === expectedBoardId);
    if(!matchesBoard()) throw new ParserApiRequestError("unavailable", "Board identity does not match");
    if(this.tests.has(name)) throw new ParserApiRequestError("busy", "A test request is already in progress for this device");
    if(this.dailyUpdates.has(name)) throw new ParserApiRequestError("busy", "A daily schedule update is in progress");
    if(this.scheduleGuards.has(name)) throw new ParserApiRequestError("busy", "A schedule-guarded operation is in progress");
    if(this.windowOperations.has(name) && this.windowOperations.get(name)?.token !== operation)
      throw new ParserApiRequestError("busy", "A window operation is in progress");
    const receipt = this.receipts.get(name);
    if(receipt?.device === device && receipt.uncertain)
      throw new ParserApiRequestError("unavailable", "Earlier board responses are uncertain; reconnect the board before testing");
    if(receipt?.device === device && receipt.pending.length)
      throw new ParserApiRequestError("busy", "Waiting for earlier board responses");
    if(!config.boardType) throw new ParserApiRequestError("invalid-command", "Device board type is not configured");
    if(/[\r\n\0]/.test(commandLine)) throw new ParserApiRequestError("invalid-command", "Command must be one line");
    const parsed = parseCommand(config.boardType, commandLine);
    if(parsed && deferredWateringCommand(parsed))
      throw new ParserApiRequestError("unavailable", "Watering and tank-level controls are not available");
    const matches = parsed && testReplyMatcher(parsed);
    if(!parsed || !matches) throw new ParserApiRequestError("invalid-command", "Command is not a supported test request");
    const matchesPlant = (): boolean => {
      if(expectedPlantId === undefined) return true;
      const state = this.initialization.get(name);
      return expectedBoardId !== undefined && parsed.name === "plant.readPlant" &&
        typeof parsed.args[0] === "number" && state?.device === device && state.status === "initialized" &&
        state.identities.get(parsed.args[0]) === expectedPlantId;
    };
    if(!matchesPlant()) throw new ParserApiRequestError("unavailable", "Plant identity does not match");

    let finish!: (result: BoardTestResult) => void;
    let outcome: BoardTestResult | null = null;
    const result = new Promise<BoardTestResult>((resolve) => { finish = resolve; });
    const pending = {
      acknowledged: false,
      matches,
      done: result,
      finish: (value: BoardTestResult): void => {
        outcome = value;
        clearTimeout(pending.timer);
        if(this.tests.get(name) === pending) this.tests.delete(name);
        this.resetOutputWatchdog(name);
        finish(value);
      },
      timer: setTimeout(() => pending.finish({ status: "timeout" }), 30000),
    };
    this.tests.set(name, pending);
    this.resetOutputWatchdog(name);
    try
    {
      await device.writeLine(commandLine, () =>
      {
        const allowed = this.running && !this.maintenanceDisabled.has(name) &&
          this.tests.get(name) === pending && matchesBoard() && matchesPlant();
        return allowed;
      });
    }
    catch(error)
    {
      if(!matchesBoard() || !matchesPlant())
      {
        if(!outcome) pending.finish({ status: "disconnected" });
        this.emitTestOutcome(config, commandLine, outcome ?? { status: "disconnected" });
        throw new ParserApiRequestError("unavailable", "Board or plant identity does not match");
      }
      if(outcome)
      {
        const completed = await result;
        this.emitTestOutcome(config, commandLine, completed);
        return completed;
      }
      if(!device.isOpen)
      {
        pending.finish({ status: "disconnected" });
        const completed = await result;
        this.emitTestOutcome(config, commandLine, completed);
        return completed;
      }
      pending.finish({ status: "disconnected" });
      this.emitTestOutcome(config, commandLine, { status: "disconnected" });
      throw error;
    }
    const completed = await result;
    this.emitTestOutcome(config, commandLine, completed);
    if(!matchesBoard() || !matchesPlant()) throw new ParserApiRequestError("unavailable", "Board or plant identity does not match");
    return completed;
  }

  private emitCommandOutcome(
    config: SerialDeviceConfig, operation: CommandOutcomeRecord["operation"], command: string,
    outcome: CommandOutcomeRecord["outcome"], message?: CommandOutcomeRecord["message"],
  ): void
  {
    this.emit("commandOutcome", {
      device: config.name, operation, command, outcome, at: new Date(),
      ...(config.boardId ? { boardId: config.boardId } : {}),
      ...(message ? { message } : {}),
    });
  }

  private emitTestOutcome(config: SerialDeviceConfig, command: string, result: BoardTestResult): void
  {
    if(result.status === "reply" || result.status === "boardError")
      this.emitCommandOutcome(config, "test", command, result.status, result.message);
    else this.emitCommandOutcome(config, "test", command, result.status);
  }

  async windowMode(
    name: string, expectedBoardId: string, position: "f" | "s" | "t", automatic: boolean, guard?: ScheduleGuard,
  ): Promise<WindowModeResult>
  {
    if(!guard) return this.windowOperation(name, expectedBoardId, position, automatic, undefined);
    if(!automatic) throw new ParserApiRequestError("invalid-command", "Schedule guards require automatic mode");
    const config = this.configs.find((item) => item.name === guard.board);
    const device = this.devices.get(guard.board);
    const state = this.initialization.get(guard.board);
    const matches = (): boolean => this.running && config?.boardId === guard.boardId &&
      config.boardType === "environment" && config.enabled !== false && !!device?.isOpen &&
      this.configs.some((item) => item.name === guard.board && item.boardId === guard.boardId &&
        item.boardType === "environment" && item.enabled !== false) &&
      this.devices.get(guard.board) === device && this.initialization.get(guard.board) === state &&
      state?.device === device && state.status === "initialized" && state.scheduleGeneration === guard.generation &&
      !this.maintenanceDisabled.has(guard.board);
    if(!matches()) throw new ParserApiRequestError("schedule-guard-rejected", "Schedule generation is unavailable or changed");
    if(this.scheduleGuards.has(guard.board) || this.dailyUpdates.has(guard.board) || this.tests.has(guard.board))
      throw new ParserApiRequestError("schedule-guard-rejected", "A schedule-board operation is in progress");
    const receipt = this.receipts.get(guard.board);
    if(!receipt || receipt.device !== device || receipt.uncertain)
      throw new ParserApiRequestError("schedule-guard-rejected", "Earlier schedule-board responses are unavailable");
    if(receipt.pending.length)
      throw new ParserApiRequestError("schedule-guard-rejected", "Waiting for earlier schedule-board responses");
    const token = Symbol(guard.board);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    this.scheduleGuards.set(guard.board, { token, done });
    try { return await this.windowOperation(name, expectedBoardId, position, automatic, undefined, matches); }
    finally
    {
      if(this.scheduleGuards.get(guard.board)?.token === token) this.scheduleGuards.delete(guard.board);
      finish();
    }
  }

  windowMove(name: string, expectedBoardId: string, position: "f" | "s" | "t", action: "o" | "c" | "s"): Promise<WindowMoveResult>
  {
    return this.windowOperation(name, expectedBoardId, position, false, action);
  }

  private windowOperation(
    name: string, expectedBoardId: string, position: "f" | "s" | "t", automatic: boolean, action: undefined,
    guard?: () => boolean,
  ): Promise<WindowModeResult>;
  private windowOperation(
    name: string, expectedBoardId: string, position: "f" | "s" | "t", automatic: boolean, action: "o" | "c" | "s",
    guard?: () => boolean,
  ): Promise<WindowMoveResult>;
  private async windowOperation(
    name: string, expectedBoardId: string, position: "f" | "s" | "t", automatic: boolean, action: "o" | "c" | "s" | undefined,
    guard?: () => boolean,
  ): Promise<WindowModeResult | WindowMoveResult>
  {
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    const initialization = this.initialization.get(name);
    if(!this.running || !config || config.boardId !== expectedBoardId || config.boardType !== "window" ||
      config.enabled === false || !device?.isOpen || this.maintenanceDisabled.has(name) ||
      (this.loadConfiguration && (initialization?.device !== device || initialization.status !== "initialized")))
      throw new ParserApiRequestError("unavailable", "Window board is unavailable");
    if(this.windowOperations.has(name) || this.tests.has(name) || this.dailyUpdates.has(name))
      throw new ParserApiRequestError("busy", "A board operation is in progress");
    const receipt = this.receipts.get(name);
    if(!receipt || receipt.device !== device || receipt.uncertain)
      throw new ParserApiRequestError("unavailable", "Earlier board responses are unavailable");
    const token = Symbol(name);
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = resolve; });
    this.windowOperations.set(name, { token, done });
    let written = 0;
    let writing = false;
    let phase: "mode" | "movement" = "mode";
    const unconfirmed = (mode: Extract<WindowModeResult, { status: "unconfirmed" }>):
      Extract<WindowModeResult, { status: "unconfirmed" }> | Extract<WindowMoveResult, { phase: "mode" }> =>
      action === undefined ? mode : { status: "unconfirmed", phase: "mode", mode };
    try
    {
      await this.waitForReceipts(name, receipt);
      for(const action of ["o", "c"] as const)
      {
        if(guard && !guard()) throw new Error("Schedule generation changed during window operation");
        writing = true;
        await this.send(name, formatCommand("window.automatic", position, action, automatic).trimEnd(),
          expectedBoardId, undefined, token, guard);
        written++;
        writing = false;
        await this.waitForReceipts(name, receipt);
      }
      if(guard && !guard()) throw new Error("Schedule generation changed during window operation");
      const result = await this.test(name, "sa", expectedBoardId, undefined, token);
      if(guard && !guard()) throw new Error("Schedule generation changed during window operation");
      if(result.status !== "reply")
      {
        this.invalidateReceipts(name, receipt);
        return unconfirmed({ status: "unconfirmed", written, writeUncertain: false, reason: result.status,
          ...(result.status === "boardError" ? { boardError: result.message } : {}) });
      }
      if(result.message.kind !== "windowAutomatic")
      {
        this.invalidateReceipts(name, receipt);
        return unconfirmed({ status: "unconfirmed", written, writeUncertain: false, reason: "unexpected_reply" });
      }
      const message = result.message;
      const [open, close] = position === "f" ? [message.frontOpen, message.frontClose] :
        position === "s" ? [message.sideOpen, message.sideClose] : [message.topOpen, message.topClose];
      if(open !== automatic || close !== automatic)
        return unconfirmed({ status: "unconfirmed", written, writeUncertain: false, reason: "mismatch" });
      if(action === undefined) return { status: "confirmed", message };
      await this.waitForReceipts(name, receipt);
      phase = "movement";
      writing = true;
      await this.send(name, formatCommand("window.control", position, action).trimEnd(),
        expectedBoardId, undefined, token);
      writing = false;
      await this.waitForReceipts(name, receipt);
      return { status: "accepted", message };
    }
    catch(error)
    {
      this.invalidateReceipts(name, receipt);
      this.emit("deviceError", {
        device: name, path: device.path, error: error instanceof Error ? error : new Error(String(error)),
      });
      if(phase === "movement") return { status: "unconfirmed", phase, writeUncertain: writing };
      return unconfirmed({ status: "unconfirmed", written, writeUncertain: writing,
        reason: error instanceof BoardReceiptTimeout ? "ack_timeout" : "operation_failed" });
    }
    finally
    {
      if(this.windowOperations.get(name)?.token === token) this.windowOperations.delete(name);
      finish();
    }
  }

  async command(name: string, commandLine: string, expectedBoardId?: string, expectedZoneId?: string, expectedPlantId?: string): Promise<void>
  {
    if(this.loadConfiguration && this.initialization.get(name)?.status !== "initialized")
      throw new ParserApiRequestError("unavailable", "Board is not initialized");
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    if(!config || config.enabled === false || !device || !device.isOpen || !this.running || this.maintenanceDisabled.has(name))
      throw new ParserApiRequestError("unavailable", "Unknown, disconnected, or maintenance-disabled device");
    if(expectedBoardId !== undefined && config.boardId !== expectedBoardId)
      throw new ParserApiRequestError("unavailable", "Board identity does not match");
    if(this.tests.has(name)) throw new ParserApiRequestError("busy", "A test request is in progress for this device");
    if(!config.boardType) throw new ParserApiRequestError("invalid-command", "Device board type is not configured");
    if(/[\r\n\0]/.test(commandLine) || !parseCommand(config.boardType, commandLine))
      throw new ParserApiRequestError("invalid-command", "Command does not match the board protocol");
    try { await this.send(name, commandLine, expectedBoardId, expectedZoneId, undefined, undefined, expectedPlantId); }
    catch(error)
    {
      if(!device.isOpen || this.maintenanceDisabled.has(name) ||
        (expectedBoardId !== undefined && (this.devices.get(name) !== device ||
          this.configs.find((item) => item.name === name)?.boardId !== expectedBoardId)))
        throw new ParserApiRequestError("unavailable", "Device disconnected or disabled before command was sent");
      throw error;
    }
  }

  async setWatering(
    name: string, boardId: string, plant: number, plantId: string, enabled: boolean, fingerprint?: string,
  ): Promise<void>
  {
    const state = this.initialization.get(name);
    if(!Number.isSafeInteger(plant) || plant <= 0 || !state?.device.isOpen ||
      state.boardId !== boardId || state.identities.get(plant) !== plantId ||
      (enabled && (!fingerprint || !/^[0-9a-f]{64}$/.test(fingerprint) ||
        state.wateringConfiguration !== fingerprint || !state.wateringReady.has(plant))))
      throw new ParserApiRequestError("unavailable", "Initialized watering configuration does not match");
    const guard = (): boolean => this.initialization.get(name) === state &&
      (!enabled || state.wateringConfiguration === fingerprint);
    await this.send(name, formatCommand("plant.watering", plant, enabled).slice(0, -1), boardId, undefined,
      this.wateringOperation, guard, plantId);
  }

  async maintenance(name: string, disabled: boolean, expectedBoardId?: string): Promise<void>
  {
    if(!this.configs.some((config) => config.name === name) || !this.running)
      throw new ParserApiRequestError("unavailable", "Unknown device or collector is stopped");
    try { await this.setMaintenance(name, disabled, expectedBoardId); }
    catch(error)
    {
      if(error instanceof Error && error.message.includes("superseded"))
        throw new ParserApiRequestError("busy", "A newer maintenance request superseded this one");
      throw error;
    }
  }

  /**
   * Re-applies the Controller's committed configuration to a connected board by
   * closing and reopening its port. The board resets, emits `ready`, and the
   * normal initialization path fetches the fresh snapshot. Resolves once the port
   * has been reopened; initialization completion or failure is reported through
   * the usual initialization status events, not by this call.
   */
  async reinitialize(name: string, expectedBoardId: string): Promise<void>
  {
    const config = this.configs.find((item) => item.name === name);
    if(!config || !this.running)
      throw new ParserApiRequestError("unavailable", "Unknown device or collector is stopped");
    if(config.boardId !== expectedBoardId)
      throw new ParserApiRequestError("unavailable", "Board identity does not match");
    if(config.enabled === false || this.maintenanceDisabled.has(name))
      throw new ParserApiRequestError("unavailable", "Board is disabled or in maintenance");
    if(!this.devices.get(name)?.isOpen)
      throw new ParserApiRequestError("unavailable", "Board is not connected");
    if(this.tests.has(name)) throw new ParserApiRequestError("busy", "A test request is in progress for this device");
    if(!this.loadConfiguration) throw new ParserApiRequestError("unavailable", "Board configuration loading is not enabled");
    let queue = this.maintenanceQueues.get(name);
    if(!queue)
    {
      queue = new CommandSequencer();
      this.maintenanceQueues.set(name, queue);
    }
    const operation = queue.enqueue(async () => {
      if(!this.running) throw new ParserApiRequestError("unavailable", "Collector is not running");
      if(this.maintenanceDisabled.has(name) || this.configs.find((item) => item.name === name)?.boardId !== expectedBoardId)
        throw new ParserApiRequestError("unavailable", "Board changed before reinitialization");
      await this.syncing;
      if(!await this.closeDevice(name)) throw new Error("Board port could not be closed for reinitialization");
      await this.sync();
      if(!this.devices.get(name)?.isOpen) throw new Error("Board port could not be reopened for reinitialization");
    });
    this.maintenancePending.add(operation);
    void operation.then(() => this.maintenancePending.delete(operation), () => this.maintenancePending.delete(operation));
    await operation;
  }

  async syncClocks(): Promise<void>
  {
    await Promise.all(this.configs.map(async (config) => {
      const device = this.devices.get(config.name);
      if(config.enabled === false || this.maintenanceDisabled.has(config.name) ||
        !config.boardType || !device?.isOpen ||
        (this.loadConfiguration && this.initialization.get(config.name)?.status !== "initialized")) return;
      await this.writeClock(config, device);
    }));
  }

  async syncDailySchedules(): Promise<void>
  {
    const loadDailySchedules = this.loadDailySchedules;
    if(!loadDailySchedules) return;
    await Promise.all(this.configs.map(async (config) => {
      while(this.scheduleGuards.has(config.name) || this.dailyUpdates.has(config.name))
      {
        const pending = this.scheduleGuards.get(config.name)?.done ?? this.dailyUpdates.get(config.name)?.done;
        if(pending) await pending;
      }
      const device = this.devices.get(config.name);
      const state = this.initialization.get(config.name);
      if(config.boardType !== "environment" || !config.boardId || config.enabled === false ||
        this.maintenanceDisabled.has(config.name) || !device?.isOpen || state?.status !== "initialized" ||
        state.device !== device) return;
      let finish!: () => void;
      const update = { done: new Promise<void>((resolve) => { finish = resolve; }) };
      this.dailyUpdates.set(config.name, update);
      let sending = false;
      let applied = false;
      try
      {
        const test = this.tests.get(config.name);
        if(test)
        {
          const result = await test.done;
          if(result.status === "timeout" || result.status === "disconnected")
            throw new Error("Cannot update daily schedules after an incomplete board test");
        }
        const receipts = this.receipts.get(config.name);
        if(!receipts || receipts.device !== device) throw new Error("Board disconnected before the daily schedule update");
        await this.waitForReceipts(config.name, receipts);
        const plan = await loadDailySchedules(config.boardId);
        if(plan.boardId !== config.boardId || plan.plannedDay !== utcDay(new Date()))
          throw new Error("Controller returned a daily schedule for a different board or day");
        for(const command of plan.commands)
        {
          const parsed = parseCommand("environment", command);
          if(!command.endsWith("\n") || /[\r\0]/.test(command) || command.slice(0, -1).includes("\n") ||
            !parsed || !["environment.temperatureSchedule", "environment.humiditySchedule", "environment.lightSchedule"]
              .includes(parsed.name)) throw new Error("Controller returned an invalid daily schedule command");
          const zone = parsed.args[0];
          const identity = plan.zoneIdentities.find((item) => item.zone === zone);
          if(!identity || state.zoneIdentities.get(identity.zone) !== identity.zoneId)
            throw new Error("Daily schedule zone identity does not match the initialized board");
        }
        const scheduleObservation = temperatureScheduleObservation(config.boardId, plan.commands, plan.zoneIdentities);
        const previousGeneration = state.scheduleGeneration;
        const previousSchedules = state.knownTemperatureSchedules;
        if(scheduleObservation.temperatures.length) state.scheduleGeneration = null;
        const notices = plan.notices.map((notice) => `Zone ${notice.zone} ${notice.type}: ${notice.message}`);
        for(const command of plan.commands)
        {
          if(!this.running || this.devices.get(config.name) !== device || this.initialization.get(config.name) !== state ||
            state.status !== "initialized" || this.maintenanceDisabled.has(config.name))
            throw new Error("Board disconnected or was disabled during the daily schedule update");
          if(plan.plannedDay !== utcDay(new Date()))
            throw new Error("Daily schedule plan is no longer for today");
          const zone = parseCommand("environment", command)?.args[0];
          const identity = plan.zoneIdentities.find((item) => item.zone === zone);
          if(!identity || state.zoneIdentities.get(identity.zone) !== identity.zoneId)
            throw new Error("Daily schedule zone identity changed during the update");
          sending = true;
          await this.initializationExchange(config.name, state, command, "acknowledged", false,
            () => this.devices.get(config.name) === device && state.zoneIdentities.get(identity.zone) === identity.zoneId &&
              plan.plannedDay === utcDay(new Date()));
          sending = false;
          applied = true;
        }
        if(previousGeneration)
        {
          const current = new Map(previousSchedules.map((schedule) => [schedule.zoneId, schedule]));
          for(const schedule of scheduleObservation.temperatures) current.set(schedule.zoneId, schedule);
          state.knownTemperatureSchedules = [...current.values()];
          state.scheduleGeneration = scheduleObservation.temperatures.length ? randomUUID() : previousGeneration;
          scheduleObservation.generation = state.scheduleGeneration;
          scheduleObservation.currentTemperatures = state.knownTemperatureSchedules.map((schedule) => ({ ...schedule }));
        }
        this.emit("dailyScheduleStatus", { device: config.name, boardId: config.boardId,
          state: "updated", message: null, notices, scheduleObservation });
      }
      catch(error)
      {
        if(sending || applied) this.failInitialization(config.name, state, error);
        const message = error instanceof Error ? error.message : String(error);
        this.emit("dailyScheduleStatus", {
          device: config.name, boardId: config.boardId, state: "failed", message: message || "Daily schedule update failed", notices: [],
        });
      }
      finally
      {
        if(this.dailyUpdates.get(config.name) === update) this.dailyUpdates.delete(config.name);
        finish();
      }
    }));
  }

  async setZoneSchedule(name: string, boardId: string, zoneId: string, command: string, day: string): Promise<void>
  {
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    const state = this.initialization.get(name);
    const parsed = parseCommand("environment", command);
    const zone = parsed?.args[0];
    if(/[\r\n\0]/.test(command) || !parsed ||
      !["environment.temperatureSchedule", "environment.humiditySchedule", "environment.lightSchedule"].includes(parsed.name) ||
      typeof zone !== "number" || day !== utcDay(new Date()))
      throw new ParserApiRequestError("invalid-command", "Invalid zone schedule");
    const matches = (): boolean => this.running && this.devices.get(name) === device &&
      this.initialization.get(name) === state && state?.status === "initialized" &&
      state.device === device && state.boardId === boardId && state.zoneIdentities.get(zone) === zoneId &&
      this.configs.find((item) => item.name === name)?.boardId === boardId &&
      !this.maintenanceDisabled.has(name) && day === utcDay(new Date());
    if(config?.boardType !== "environment" || !device?.isOpen || !state || !matches())
      throw new ParserApiRequestError("unavailable", "Initialized zone schedule target is unavailable");
    if(this.dailyUpdates.has(name) || this.scheduleGuards.has(name) || this.tests.has(name))
      throw new ParserApiRequestError("busy", "Another board operation is in progress");
    let finish!: () => void;
    const update = { done: new Promise<void>((resolve) => { finish = resolve; }) };
    this.dailyUpdates.set(name, update);
    let sending = false;
    try
    {
      const receipts = this.receipts.get(name);
      if(!receipts || receipts.device !== device) throw new Error("Board command receipts are unavailable");
      await this.waitForReceipts(name, receipts);
      if(!matches()) throw new Error("Zone identity or schedule day changed");
      const observation = temperatureScheduleObservation(boardId, [`${command}\n`], [{ zone, zoneId }]);
      const previousGeneration = state.scheduleGeneration;
      if(observation.temperatures.length) state.scheduleGeneration = null;
      sending = true;
      await this.initializationExchange(name, state, `${command}\n`, "acknowledged", false, matches);
      sending = false;
      if(!matches()) throw new Error("Zone identity or schedule day changed after the write");
      if(previousGeneration)
      {
        const current = new Map(state.knownTemperatureSchedules.map((schedule) => [schedule.zoneId, schedule]));
        for(const schedule of observation.temperatures) current.set(schedule.zoneId, schedule);
        state.knownTemperatureSchedules = [...current.values()];
        state.scheduleGeneration = observation.temperatures.length ? randomUUID() : previousGeneration;
        observation.generation = state.scheduleGeneration;
        observation.currentTemperatures = state.knownTemperatureSchedules.map((schedule) => ({ ...schedule }));
      }
      this.emit("dailyScheduleStatus", { device: name, boardId, state: "updated", message: null,
        notices: [], scheduleObservation: observation });
    }
    catch(error)
    {
      if(sending) this.failInitialization(name, state, error);
      const message = error instanceof Error ? error.message : String(error);
      this.emit("dailyScheduleStatus", { device: name, boardId, state: "failed",
        message: message || "Zone schedule update failed", notices: [] });
      throw error;
    }
    finally
    {
      if(this.dailyUpdates.get(name) === update) this.dailyUpdates.delete(name);
      finish();
    }
  }

  async clearBoardError(
    name: string, boardId: string, command: string, plantId?: string, zone?: number, zoneId?: string,
  ): Promise<void>
  {
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    const state = this.initialization.get(name);
    const parsed = config?.boardType ? parseCommand(config.boardType, command) : null;
    const plant = parsed?.name === "plant.clearError" ? parsed.args[0] : undefined;
    const sensorType = parsed?.name === "environment.clearError" ? parsed.args[0] : undefined;
    const sensor = parsed?.name === "environment.clearError" ? parsed.args[1] : undefined;
    const validPlant = config?.boardType === "plant" && typeof plant === "number" &&
      plantId !== undefined && zone === undefined && zoneId === undefined;
    const validEnvironment = config?.boardType === "environment" &&
      (sensorType === "F" || sensorType === "H" || sensorType === "h" || sensorType === "L" ||
        sensorType === "l" || sensorType === "T") && typeof sensor === "number" &&
      typeof zone === "number" && zoneId !== undefined && plantId === undefined;
    if(/[\r\n\0]/.test(command) || (!validPlant && !validEnvironment))
      throw new ParserApiRequestError("invalid-command", "Invalid board error clear command");
    const matchesTarget = (): boolean => {
      if(validPlant && typeof plant === "number" && plantId !== undefined)
        return state?.identities.get(plant) === plantId;
      if(validEnvironment && typeof zone === "number" && zoneId !== undefined)
        return state?.zoneIdentities.get(zone) === zoneId;
      return false;
    };
    const matches = (): boolean => this.running && this.devices.get(name) === device &&
      this.initialization.get(name) === state && state?.status === "initialized" && state.device === device &&
      state.boardId === boardId && this.configs.find((item) => item.name === name)?.boardId === boardId &&
      !this.maintenanceDisabled.has(name) && matchesTarget();
    if(!device?.isOpen || !state || !matches())
      throw new ParserApiRequestError("unavailable", "Initialized error target is unavailable");
    if(this.dailyUpdates.has(name) || this.scheduleGuards.has(name) || this.tests.has(name))
      throw new ParserApiRequestError("busy", "Another board operation is in progress");
    let finish!: () => void;
    const update = { done: new Promise<void>((resolve) => { finish = resolve; }) };
    this.dailyUpdates.set(name, update);
    let sending = false;
    try
    {
      const receipts = this.receipts.get(name);
      if(!receipts || receipts.device !== device) throw new Error("Board command receipts are unavailable");
      await this.waitForReceipts(name, receipts);
      if(!matches()) throw new Error("Board or error target identity changed");
      sending = true;
      await this.initializationExchange(name, state, `${command}\n`, "acknowledged", false, matches);
      const errors = this.errorsByDevice.get(name);
      const errorTarget = sensorType === "F" ? "fan" : sensorType === "H" ? "humidifier" :
        sensorType === "h" ? "humidityTempSensor" : sensorType === "L" ? "light" :
          sensorType === "l" ? "luminositySensor" : sensorType === "T" ? "heater" : null;
      for(const [key, record] of errors ?? [])
      {
        if(record.message.kind !== "error") continue;
        const cleared = validPlant
          ? record.message.scope === "plant" && record.message.plant === plant
          : validEnvironment && errorTarget !== null && record.message.scope === "environment" &&
            record.message.targetId === sensor && record.message.target === errorTarget;
        if(cleared) errors?.delete(key);
      }
    }
    catch(error)
    {
      if(sending) this.failInitialization(name, state, error);
      throw error;
    }
    finally
    {
      if(this.dailyUpdates.get(name) === update) this.dailyUpdates.delete(name);
      finish();
    }
  }

  async removePlant(name: string, boardId: string, plant: number, plantId: string): Promise<void>
  {
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    const state = this.initialization.get(name);
    const matches = (): boolean => this.running && config?.boardType === "plant" &&
      Number.isSafeInteger(plant) && plant > 0 && plantId.length > 0 &&
      this.devices.get(name) === device && this.initialization.get(name) === state &&
      state?.status === "initialized" && state.device === device && state.boardId === boardId &&
      this.configs.find((item) => item.name === name)?.boardId === boardId &&
      state.identities.get(plant) === plantId && !this.maintenanceDisabled.has(name);
    if(!device?.isOpen || !state || !matches())
      throw new ParserApiRequestError("unavailable", "Initialized plant target is unavailable");
    if(this.dailyUpdates.has(name) || this.scheduleGuards.has(name) || this.tests.has(name))
      throw new ParserApiRequestError("busy", "Another board operation is in progress");
    let finish!: () => void;
    const update = { done: new Promise<void>((resolve) => { finish = resolve; }) };
    this.dailyUpdates.set(name, update);
    let sending = false;
    try
    {
      const receipts = this.receipts.get(name);
      if(!receipts || receipts.device !== device) throw new Error("Board command receipts are unavailable");
      await this.waitForReceipts(name, receipts);
      if(!matches()) throw new Error("Board or plant identity changed");
      state.wateringConfiguration = null;
      sending = true;
      await this.initializationExchange(name, state,
        `${formatCommand("plant.removePlant", plant)}`, "acknowledged", false, matches);
      state.identities.delete(plant);
      state.moistureCalibrations.delete(plant);
      state.moistureLocations.delete(plant);
      state.outputSensorIds.delete(`plant:${plant}`);
      this.refreshOutputWatchdogEligibility(name, state);
      const errors = this.errorsByDevice.get(name);
      for(const [key, record] of errors ?? [])
        if(record.message.kind === "error" && record.message.scope === "plant" && record.message.plant === plant)
          errors?.delete(key);
    }
    catch(error)
    {
      if(sending) this.failInitialization(name, state, error);
      throw error;
    }
    finally
    {
      if(this.dailyUpdates.get(name) === update) this.dailyUpdates.delete(name);
      finish();
    }
  }

  async addPlant(
    name: string, boardId: string, plant: number, plantId: string, bus: number, expander: number, port: number,
    dry: number, wet: number, low: number, high: number, setup?: PlantWateringSetup,
  ): Promise<void>
  {
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    const state = this.initialization.get(name);
    const validValues = Number.isSafeInteger(plant) && plant > 0 && plantId.length > 0 &&
      [bus, expander, port].every((value) => Number.isSafeInteger(value) && value >= 0) &&
      validMoistureCalibration({ dry, wet }) && Number.isFinite(low) && Number.isFinite(high) &&
      low >= 0 && high <= 100 && low < high && (setup === undefined || validPlantWateringSetup(setup));
    const matches = (): boolean => this.running && config?.boardType === "plant" && validValues &&
      this.devices.get(name) === device && this.initialization.get(name) === state &&
      state?.status === "initialized" && state.device === device && state.boardId === boardId &&
      this.configs.find((item) => item.name === name)?.boardId === boardId &&
      (!state.identities.has(plant) || state.identities.get(plant) === plantId) &&
      !this.maintenanceDisabled.has(name);
    if(!device?.isOpen || !state || !matches())
      throw new ParserApiRequestError("unavailable", "Initialized plant target is unavailable");
    if(this.dailyUpdates.has(name) || this.scheduleGuards.has(name) || this.tests.has(name))
      throw new ParserApiRequestError("busy", "Another board operation is in progress");
    let finish!: () => void;
    const update = { done: new Promise<void>((resolve) => { finish = resolve; }) };
    this.dailyUpdates.set(name, update);
    let sending = false;
    try
    {
      const receipts = this.receipts.get(name);
      if(!receipts || receipts.device !== device) throw new Error("Board command receipts are unavailable");
      await this.waitForReceipts(name, receipts);
      if(!matches()) throw new Error("Board or plant identity changed");
      const existing = state.identities.has(plant);
      const command = existing
        ? formatCommand("plant.updatePlant", plant, bus, expander, port, dry, wet, low, high)
        : formatCommand("plant.addPlant", plant, bus, expander, port, dry, wet, low, high);
      state.wateringConfiguration = null;
      sending = true;
      if(existing && setup !== undefined)
        await this.initializationExchange(name, state, formatCommand("plant.watering", plant, false), "acknowledged", false, matches);
      await this.initializationExchange(name, state, command, "acknowledged", false, matches);
      if(!existing)
        await this.initializationExchange(name, state, formatCommand("plant.watering", plant, false), "acknowledged", false, matches);
      if(setup?.pump !== undefined)
        await this.initializationExchange(name, state, formatCommand("plant.updatePump", plant, setup.pump), "acknowledged", false, matches);
      if(setup?.valve)
        await this.initializationExchange(name, state, formatCommand("plant.valve", plant, setup.valve.potSize,
          setup.valve.plantType, setup.valve.expander, setup.valve.relay, setup.valve.id), "acknowledged", false, matches);
      state.identities.set(plant, plantId);
      state.moistureCalibrations.set(plant, { dry, wet });
      state.moistureLocations.set(plant, { bus, expander, port });
      state.outputSensorIds.add(`plant:${plant}`);
      this.refreshOutputWatchdogEligibility(name, state);
      const errors = this.errorsByDevice.get(name);
      for(const [key, record] of errors ?? [])
        if(record.message.kind === "error" && record.message.scope === "plant" && record.message.plant === plant)
          errors?.delete(key);
    }
    catch(error)
    {
      if(sending) this.failInitialization(name, state, error);
      throw error;
    }
    finally
    {
      if(this.dailyUpdates.get(name) === update) this.dailyUpdates.delete(name);
      finish();
    }
  }

  setMaintenance(name: string, disabled: boolean, expectedBoardId?: string): Promise<void>
  {
    if(!this.configs.some((config) => config.name === name))
      return Promise.reject(new Error(`Unknown device: ${name}`));
    if(!this.running) return Promise.reject(new Error("Collector is not running"));
    if(expectedBoardId !== undefined && this.configs.find((config) => config.name === name)?.boardId !== expectedBoardId)
      return Promise.reject(new ParserApiRequestError("unavailable", "Board identity does not match"));
    const request = Symbol(name);
    this.maintenanceRequests.set(name, request);
    if(disabled)
    {
      this.maintenanceDisabled.add(name);
      this.latestByDevice.delete(name);
    }
    let queue = this.maintenanceQueues.get(name);
    if(!queue)
    {
      queue = new CommandSequencer();
      this.maintenanceQueues.set(name, queue);
    }
    const operation = queue.enqueue(async () => {
      const ensureCurrent = (): void => {
        if(!this.running) throw new Error("Collector is not running");
        if(this.maintenanceRequests.get(name) !== request)
          throw new Error(`Maintenance request superseded: ${name}`);
        if(expectedBoardId !== undefined && this.configs.find((config) => config.name === name)?.boardId !== expectedBoardId)
          throw new ParserApiRequestError("unavailable", "Board identity does not match");
      };
      ensureCurrent();
      if(disabled)
      {
        await this.syncing;
        ensureCurrent();
        const device = this.devices.get(name);
        if(device)
        {
          await device.close();
          this.devices.delete(name);
        }
      }
      else
      {
        this.maintenanceDisabled.delete(name);
        await this.syncing;
        ensureCurrent();
        await this.sync();
        ensureCurrent();
      }
    });
    this.maintenancePending.add(operation);
    void operation.then(() => this.maintenancePending.delete(operation), () => this.maintenancePending.delete(operation));
    return operation;
  }

  /** Current status and latest readings for every configured device. */
  snapshot(): DeviceSnapshot[]
  {
    return this.configs.map((config) => {
      const device = this.devices.get(config.name);
      const readings = [...(this.latestByDevice.get(config.name)?.values() ?? [])]
        .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());
      const errors = [...(this.errorsByDevice.get(config.name)?.values() ?? [])]
        .sort((a, b) => b.receivedAt.getTime() - a.receivedAt.getTime());

      return {
        device: config.name,
        boardId: config.boardId ?? null,
        path: device?.path ?? config.port,
        status: device?.status ?? "disconnected",
        wasConnected: this.everConnected.has(config.name),
        connectedAt: this.connectedAt.get(config.name) ?? null,
        maintenanceDisabled: this.maintenanceDisabled.has(config.name),
        initialization: this.initialization.get(config.name)?.status ?? null,
        scheduleGeneration: this.initialization.get(config.name)?.scheduleGeneration ?? null,
        outputStatus: this.outputWatchdogs.get(config.name)?.state ?? null,
        readings,
        errors,
      };
    });
  }

  private async runSync(): Promise<void>
  {
    if(!this.running) return;

    await this.refreshConfigs();
    if(!this.running) return;

    let ports: PortInfo[] | null = [];

    if(this.configs.some((config) => !config.port.startsWith("sim://")))
    {
      try
      {
        ports = await listPorts();
      }
      catch(error)
      {
        ports = null;
        this.emit("deviceError", {
          device: "serial-discovery", path: "",
          error: error instanceof Error ? error : new Error(String(error)),
        });
      }
    }

    for(const config of this.configs)
    {
      if(!this.running) return;
      const existing = this.devices.get(config.name);
      if(config.enabled === false || this.maintenanceDisabled.has(config.name))
      {
        if(existing) await this.closeDevice(config.name);
        continue;
      }

      if(!config.port.startsWith("sim://") && !ports) continue;
      const resolvedPath = resolvePath(config, ports);

      if(!resolvedPath)
      {
        if(existing) await this.closeDevice(config.name);

        continue;
      }

      if(existing && existing.path !== resolvedPath)
      {
        // Same board re-enumerated on a different path; drop and reopen below.
        if(!await this.closeDevice(config.name)) continue;
      }

      if(this.maintenanceDisabled.has(config.name)) continue;
      const current = this.devices.get(config.name);

      if(!current)
      {
        await this.openDevice({ ...config, port: resolvedPath });
      }
      else if(!current.isOpen)
      {
        await this.tryOpen(current);
      }
    }
  }

  private async refreshConfigs(): Promise<void>
  {
    if(!this.loadConfigs) return;

    try
    {
      const next = await this.loadConfigs();
      validateConfigs(next);
      const nextByName = new Map(next.map((config) => [config.name, config]));

      for(const current of this.configs)
      {
        const replacement = nextByName.get(current.name);
        if(replacement && !configurationChanged(current, replacement)) continue;

        const device = this.devices.get(current.name);
        if(device && !await this.closeDevice(current.name)) return;

        if(!replacement || current.boardId !== replacement.boardId)
          this.clearBoardState(current.name);
      }

      for(const config of next)
      {
        if(config.maintenanceDisabled) this.maintenanceDisabled.add(config.name);
        else this.maintenanceDisabled.delete(config.name);
      }

      this.configs = next;
    }
    catch(error)
    {
      this.emit("deviceError", {
        device: "board-registry",
        path: "",
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  private async closeDevice(name: string): Promise<boolean>
  {
    const device = this.devices.get(name);
    if(!device) return true;

    try
    {
      await device.close();
    }
    catch(error)
    {
      this.emit("deviceError", {
        device: name,
        path: device.path,
        error: error instanceof Error ? error : new Error(String(error)),
      });
      return false;
    }

    if(this.devices.get(name) === device) this.devices.delete(name);
    return true;
  }

  private clearBoardState(name: string): void
  {
    this.latestByDevice.delete(name);
    this.errorsByDevice.delete(name);
    this.everConnected.delete(name);
    this.connectedNow.delete(name);
    this.connectedAt.delete(name);
    this.maintenanceDisabled.delete(name);
    this.initialization.delete(name);
    this.stopOutputWatchdog(name);
  }

  private async openDevice(config: SerialDeviceConfig): Promise<void>
  {
    const device = new SerialDevice(config, this.simulatorEnabled);

    this.devices.set(config.name, device);

    device.on("activity", () => {
      if(this.devices.get(config.name) === device) this.resetOutputWatchdog(config.name);
    });
    device.on("data", (line) => {
      this.handleLine(config.name, device, line, config.boardType);
    });

    device.on("status", (status) => {
      if(status === "connected")
      {
        this.receipts.set(config.name, { device, pending: [], uncertain: false, changed: new Set() });
        this.everConnected.add(config.name);
        if(this.loadConfiguration) this.startInitialization(config, device);
        else if(this.clockSyncOnConnect) void this.writeClock(config, device);
      }
      else
      {
        this.tests.get(config.name)?.finish({ status: "disconnected" });
        this.stopOutputWatchdog(config.name);
        const receipts = this.receipts.get(config.name);
        if(receipts?.device === device)
        {
          for(const pending of receipts.pending) if(pending.timer) clearTimeout(pending.timer);
          this.receipts.delete(config.name);
          for(const notify of receipts.changed) notify();
        }
        const state = this.initialization.get(config.name);
        if(state?.device === device)
        {
          if(state.readyTimer) clearTimeout(state.readyTimer);
          state.waiter?.reject(new Error("Board disconnected during initialization"));
          this.initialization.delete(config.name);
        }
      }

      this.recordConnection(config.name, device.path, status);
      this.emit("status", {
        device: config.name,
        path: device.path,
        status,
        wasConnected: this.everConnected.has(config.name),
      });
    });

    device.on("error", (error) => {
      this.emit("deviceError", { device: config.name, path: config.port, error });
    });

    await this.tryOpen(device);
  }

  private startInitialization(config: SerialDeviceConfig, device: SerialDevice): void
  {
    if(!config.boardId || !config.boardType)
    {
      const message = "Board identity or type is missing";
      this.emit("initializationIssue", { device: config.name, message });
      this.emit("initializationStatus", { device: config.name, state: "failed", message, notices: [],
        ...(config.boardId ? { boardId: config.boardId } : {}) });
      void device.close().catch((error: unknown) => this.emit("deviceError", {
        device: config.name, path: device.path, error: error instanceof Error ? error : new Error(String(error)),
      }));
      return;
    }
    const state: InitializationState = {
      device, boardId: config.boardId, status: "waiting", readyTimer: null, waiter: null, identities: new Map(), moistureCalibrations: new Map(),
      moistureLocations: new Map(), wateringConfiguration: null, wateringReady: new Set(),
      zoneIdentities: new Map(), outputSensorIds: new Set(),
      scheduleGeneration: null, knownTemperatureSchedules: [],
      confirmed: false, pendingReadings: [],
    };
    this.initialization.set(config.name, state);
    state.readyTimer = setTimeout(() => this.failInitialization(config.name, state, new Error("Board did not request configuration")),
      this.initializationTimeoutMs);
  }

  private async initialize(config: SerialDeviceConfig, state: InitializationState): Promise<void>
  {
    if(!this.loadConfiguration || !config.boardId || !config.boardType) throw new Error("Board configuration is unavailable");
    await this.initializationExchange(config.name, state, this.clockCommand(config.boardType), "acknowledged");
    const snapshot = await this.loadConfiguration(config.boardId, config.boardType);
    if(!this.running || this.initialization.get(config.name) !== state || state.status !== "initializing")
      throw new Error("Board disconnected or initialization failed");
    const notices = [...snapshot.notices];
    if(snapshot.staleSchedule) notices.push(`Using cached schedules from ${snapshot.plannedDay}`);
    for(const notice of notices)
      this.emit("initializationIssue", { device: config.name, message: notice });
    if(config.boardType === "plant") validatePlantWateringPlan(snapshot.commands);
    for(const command of snapshot.commands)
    {
      const parsed = parseCommand(config.boardType, command);
      if(!parsed || (deferredWateringCommand(parsed) &&
        parsed.name !== "plant.addWaterLevelSensor" && parsed.name !== "plant.addPump" &&
        parsed.name !== "plant.updatePump" && parsed.name !== "plant.valve" && parsed.name !== "plant.watering"))
        throw new Error("Board configuration contains an invalid or deferred command");
    }
    const scheduleObservation = config.boardType === "environment"
      ? temperatureScheduleObservation(config.boardId, snapshot.commands, snapshot.zoneIdentities) : undefined;
    for(const [index, command] of snapshot.commands.entries())
    {
      await this.initializationExchange(config.name, state, command, "acknowledged",
        config.boardType === "window" && index === snapshot.commands.length - 1);
    }
    if(config.boardType !== "window")
      await this.initializationExchange(config.name, state, "dn\n", "configurationComplete", true);
    if(!this.running || this.initialization.get(config.name) !== state || state.status !== "initializing")
      throw new Error("Board disconnected or initialization failed");
    state.identities = new Map(snapshot.moistureIdentities.map((identity) => [identity.plant, identity.plantId]));
    if(config.boardType === "plant")
    {
      state.wateringConfiguration = wateringConfigurationFingerprint(snapshot.commands);
      const parsed = snapshot.commands.map((command) => parseCommand("plant", command));
      const pumps = new Set(parsed.filter((command) => command?.name === "plant.updatePump")
        .map((command) => command?.args[0]));
      state.wateringReady = new Set(parsed.filter((command) =>
        command?.name === "plant.valve" && typeof command.args[0] === "number" && pumps.has(command.args[0]))
        .map((command) => command!.args[0]).filter((plant): plant is number => typeof plant === "number"));
    }
    for(const command of snapshot.commands)
    {
      const parsed = parseCommand(config.boardType, command);
      if(parsed?.name !== "plant.addPlant") continue;
      const [plant, bus, expander, port, dry, wet] = parsed.args;
      const calibration = { dry, wet };
      if(typeof plant === "number" && state.identities.has(plant) && validMoistureCalibration(calibration))
        state.moistureCalibrations.set(plant, calibration);
      if(typeof plant === "number" && state.identities.has(plant) &&
        typeof bus === "number" && typeof expander === "number" && typeof port === "number")
        state.moistureLocations.set(plant, { bus, expander, port });
    }
    state.zoneIdentities = new Map(snapshot.zoneIdentities.map((identity) => [identity.zone, identity.zoneId]));
    state.outputSensorIds.clear();
    for(const command of snapshot.commands)
    {
      const parsed = parseCommand(config.boardType, command);
      if(!parsed) continue;
      if(parsed.name === "plant.addPlant" && typeof parsed.args[0] === "number")
        state.outputSensorIds.add(`plant:${parsed.args[0]}`);
      if(["environment.addDht22", "environment.addCht832x", "environment.addSht45",
        "environment.addLuminositySensor"].includes(parsed.name) && typeof parsed.args[0] === "number")
        state.outputSensorIds.add(`environment:${parsed.args[0]}`);
    }
    if(scheduleObservation)
    {
      state.knownTemperatureSchedules = scheduleObservation.temperatures.map((schedule) => ({ ...schedule }));
      state.scheduleGeneration = randomUUID();
      scheduleObservation.generation = state.scheduleGeneration;
      scheduleObservation.currentTemperatures = state.knownTemperatureSchedules.map((schedule) => ({ ...schedule }));
    }
    state.status = "initialized";
    this.refreshOutputWatchdogEligibility(config.name, state);
    for(const pending of state.pendingReadings)
      this.handleLine(config.name, state.device, pending.line, config.boardType, pending.receivedAt);
    state.pendingReadings.length = 0;
    this.emit("initializationStatus", { device: config.name, boardId: config.boardId, state: "initialized", message: null, notices,
      ...(scheduleObservation ? { scheduleObservation } : {}) });
  }

  private initializationExchange(
    name: string, state: InitializationState, command: string, expected: "acknowledged" | "configurationComplete",
    final = false, guard?: () => boolean,
  ): Promise<void>
  {
    if(state.waiter) return Promise.reject(new Error("Board initialization command already pending"));
    let timer: NodeJS.Timeout;
    let waiter: NonNullable<InitializationState["waiter"]>;
    const reply = new Promise<void>((resolve, reject) => {
      waiter = { expected, final, acknowledged: false, resolve, reject };
      state.waiter = waiter;
      timer = setTimeout(() => {
        const missing = expected === "configurationComplete" && !waiter.acknowledged ? "acknowledged" : expected;
        reject(new Error(`Board initialization timed out waiting for ${missing}`));
      }, this.initializationTimeoutMs);
    });
    const write = state.device.write(command, () =>
      this.running && this.initialization.get(name) === state && state.status !== "failed" &&
      !this.maintenanceDisabled.has(name) && (!guard || guard()));
    return Promise.all([write, reply]).then(() => undefined).finally(() => {
      clearTimeout(timer);
      if(state.waiter === waiter) state.waiter = null;
    });
  }

  private failInitialization(name: string, state: InitializationState, error: unknown): void
  {
    if(!this.running || this.initialization.get(name) !== state || state.status === "failed") return;
    state.status = "failed";
    state.scheduleGeneration = null;
    state.knownTemperatureSchedules = [];
    this.stopOutputWatchdog(name);
    if(state.readyTimer) clearTimeout(state.readyTimer);
    state.waiter?.reject(error instanceof Error ? error : new Error(String(error)));
    const message = `Board initialization failed: ${error instanceof Error ? error.message : String(error)}`;
    this.emit("initializationIssue", { device: name, message });
    this.emit("initializationStatus", { device: name, boardId: state.boardId, state: "failed", message, notices: [] });
    void state.device.close().catch((closeError: unknown) => this.emit("deviceError", {
      device: name, path: state.device.path, error: closeError instanceof Error ? closeError : new Error(String(closeError)),
    }));
  }

  private clockCommand(boardType: BoardType): string
  {
    const now = new Date();
    const args = [now.getUTCFullYear(), now.getUTCMonth() + 1, now.getUTCDate(),
      now.getUTCHours(), now.getUTCMinutes(), now.getUTCSeconds()] as const;
    return boardType === "plant" ? formatCommand("plant.clock", ...args) :
      boardType === "environment" ? formatCommand("environment.clock", ...args) :
        formatCommand("window.clock", ...args);
  }

  private refreshOutputWatchdogEligibility(name: string, state: InitializationState): void
  {
    if(state.status !== "initialized" || state.outputSensorIds.size === 0)
    {
      this.stopOutputWatchdog(name);
      return;
    }
    if(!this.outputWatchdogs.has(name))
    {
      this.outputWatchdogs.set(name, { device: state.device, state: "normal", timer: null });
      this.resetOutputWatchdog(name);
    }
  }

  private resetOutputWatchdog(name: string): void
  {
    const watchdog = this.outputWatchdogs.get(name);
    if(!watchdog) return;
    if(watchdog.timer) clearTimeout(watchdog.timer);
    watchdog.timer = null;
    if(watchdog.state !== "normal")
    {
      watchdog.state = "normal";
      this.emit("outputStatus", { device: name, state: "normal" });
    }
    if(this.tests.has(name)) return;
    watchdog.timer = setTimeout(() => {
      if(this.outputWatchdogs.get(name) !== watchdog || this.devices.get(name) !== watchdog.device) return;
      watchdog.state = "warning";
      watchdog.timer = setTimeout(() => {
        if(this.outputWatchdogs.get(name) !== watchdog || this.devices.get(name) !== watchdog.device) return;
        watchdog.state = "alert";
        watchdog.timer = null;
        this.emit("outputStatus", { device: name, state: "alert" });
      }, 30000);
      this.emit("outputStatus", { device: name, state: "warning" });
    }, 30000);
  }

  private stopOutputWatchdog(name: string): void
  {
    const watchdog = this.outputWatchdogs.get(name);
    if(!watchdog) return;
    if(watchdog.timer) clearTimeout(watchdog.timer);
    this.outputWatchdogs.delete(name);
    this.emit("outputStatus", { device: name, state: null });
  }

  private async writeClock(config: SerialDeviceConfig, device: SerialDevice): Promise<void>
  {
    if(!config.boardType) return;
    const command = this.clockCommand(config.boardType);
    try
    {
      while(this.tests.has(config.name) || this.windowOperations.has(config.name) ||
        this.scheduleGuards.has(config.name) || this.dailyUpdates.has(config.name))
      {
        const pending = this.tests.get(config.name)?.done ?? this.windowOperations.get(config.name)?.done ??
          this.scheduleGuards.get(config.name)?.done ?? this.dailyUpdates.get(config.name)?.done;
        if(pending) await pending;
      }
      if(!this.running || this.devices.get(config.name) !== device || config.enabled === false ||
        this.maintenanceDisabled.has(config.name) || !device.isOpen) return;
      await this.send(config.name, command.trimEnd());
    }
    catch(error)
    {
      this.emit("deviceError", {
        device: config.name,
        path: device.path,
        error: error instanceof Error ? error : new Error(String(error)),
      });
    }
  }

  private invalidateReceipts(name: string, state: ReceiptState): void
  {
    if(this.receipts.get(name) !== state) return;
    for(const pending of state.pending) if(pending.timer) clearTimeout(pending.timer);
    state.pending.length = 0;
    state.uncertain = true;
    for(const notify of state.changed) notify();
  }

  private waitForReceipts(name: string, state: ReceiptState): Promise<void>
  {
    return new Promise<void>((resolve, reject) => {
      const check = (): void => {
        if(this.receipts.get(name) !== state || state.uncertain)
          finish(new Error("Earlier board command responses are unavailable"));
        else if(state.pending.length === 0) finish();
      };
      const timer = setTimeout(() => finish(new BoardReceiptTimeout("Timed out waiting for earlier board commands")), this.initializationTimeoutMs);
      const finish = (error?: Error): void => {
        clearTimeout(timer);
        state.changed.delete(check);
        if(error) reject(error);
        else resolve();
      };
      state.changed.add(check);
      check();
    });
  }

  private trackCommand(name: string, device: SerialDevice, command: ParsedCommand | null):
    { state: ReceiptState; entry: CommandReceipt | null } | null
  {
    const state = this.receipts.get(name);
    if(!state || state.device !== device || state.uncertain) return null;
    if(!command || state.pending.length >= 1024)
    {
      this.invalidateReceipts(name, state);
      console.error(`[${name}] Board command responses cannot be correlated; test requests require a reconnect`);
      return { state, entry: null };
    }
    const entry: CommandReceipt = {
      expected: command.name === "plant.done" || command.name === "environment.done" ? "configurationComplete" : "acknowledged",
      matches: testReplyMatcher(command), acknowledged: false,
      timer: null,
    };
    state.pending.push(entry);
    return { state, entry };
  }

  private receiveCommandReply(name: string, state: ReceiptState, message: ParsedMessage): boolean
  {
    const entry = state.pending[0];
    if(!entry?.timer) return false;
    if(message.kind === "error")
    {
      if(entry.matches?.(message))
      {
        if(entry.timer) clearTimeout(entry.timer);
        state.pending.shift();
        for(const notify of state.changed) notify();
      }
      else
      {
        this.invalidateReceipts(name, state);
        console.error(`[${name}] Board error could not be correlated; test requests require a reconnect`);
      }
      return false;
    }
    if(entry.expected === "configurationComplete")
    {
      if(message.kind === "acknowledged") entry.acknowledged = true;
      else if(message.kind === "configurationComplete" && entry.acknowledged)
      {
        clearTimeout(entry.timer);
        state.pending.shift();
        for(const notify of state.changed) notify();
        return true;
      }
      return false;
    }
    if(message.kind === entry.expected && !entry.acknowledged)
    {
      if(entry.matches)
      {
        entry.acknowledged = true;
        return false;
      }
      if(entry.timer) clearTimeout(entry.timer);
      state.pending.shift();
      for(const notify of state.changed) notify();
      return false;
    }
    if(entry.acknowledged && entry.matches?.(message))
    {
      if(entry.timer) clearTimeout(entry.timer);
      state.pending.shift();
      for(const notify of state.changed) notify();
    }
    return false;
  }

  private handleLine(name: string, device: SerialDevice, line: string, boardType?: BoardType, receivedAt = new Date()): void
  {
    if(this.maintenanceDisabled.has(name) || this.configs.find((config) => config.name === name)?.enabled === false) return;
    const message = parseMessage(line, boardType);

    if(message.kind === "unknown")
    {
      const chunk = device.lastChunk;

      this.emit("unparsed", {
        device: name,
        path: device.path,
        line,
        reason: message.reason,
        receivedAt,
        gapMs: Math.round(chunk.gapMs),
        chunkBytes: chunk.bytes,
      });

      return;
    }

    const state = this.initialization.get(name);
    const receipts = this.receipts.get(name);
    const commandCompletion = receipts?.device === device && this.receiveCommandReply(name, receipts, message);
    if(this.loadConfiguration && message.kind === "configurationComplete" &&
      !(state?.device === device && state.status === "initializing" &&
        state.waiter?.expected === "configurationComplete" && state.waiter.acknowledged) &&
      !commandCompletion)
    {
      const chunk = device.lastChunk;
      this.emit("unparsed", {
        device: name, path: device.path, line, reason: "Unexpected configuration completion",
        receivedAt, gapMs: Math.round(chunk.gapMs), chunkBytes: chunk.bytes,
      });
      return;
    }
    if(state?.device === device)
    {
      if(message.kind === "defaultConfiguration" && state.status === "initialized")
      {
        state.identities.clear();
        state.moistureCalibrations.clear();
        state.moistureLocations.clear();
        state.zoneIdentities.clear();
        state.scheduleGeneration = null;
        state.knownTemperatureSchedules = [];
      }
      if(message.kind === "error" && state.waiter)
        state.waiter.reject(new Error(`Board reported ${message.code}: ${message.description}`));
      else if(state.waiter?.expected === "configurationComplete" && message.kind === "acknowledged")
        state.waiter.acknowledged = true;
      else if(state.waiter && message.kind === state.waiter.expected)
      {
        if(state.waiter.final) state.confirmed = true;
        state.waiter.resolve();
      }
      if(message.kind === "configurationRequested")
      {
        if(state.status === "waiting")
        {
          state.status = "initializing";
          if(state.readyTimer) clearTimeout(state.readyTimer);
          state.readyTimer = null;
          const config = this.configs.find((item) => item.name === name);
          if(config) void this.initialize(config, state).catch((error: unknown) => this.failInitialization(name, state, error));
          else this.failInitialization(name, state, new Error("Board registry entry disappeared"));
        }
        else this.failInitialization(name, state, new Error("Board requested configuration unexpectedly"));
      }
    }
    if(this.loadConfiguration && state?.status !== "initialized" &&
      message.kind !== "error" && message.kind !== "defaultConfiguration" &&
      message.kind !== "configurationComplete" && message.kind !== "acknowledged" &&
      message.kind !== "configurationRequested")
    {
      if(state?.device === device && state.confirmed)
      {
        if(state.pendingReadings.length >= 1024)
          this.failInitialization(name, state, new Error("Too many readings received during initialization"));
        else state.pendingReadings.push({ line, receivedAt });
      }
      return;
    }

    const key = messageKey(message);
    const plantId = message.kind === "plantMoisture" ? state?.identities.get(message.plant) : undefined;
    const moistureCalibration = message.kind === "plantMoisture" && plantId
      ? state?.moistureCalibrations.get(message.plant) : undefined;
    const zoneId = hasZoneIdentity(message) ? state?.zoneIdentities.get(message.zone) : undefined;
    const record: ReadingRecord = {
      device: name, key, kind: message.kind, line, message, receivedAt, ...(plantId ? { plantId } : {}),
      ...(moistureCalibration ? { moistureCalibration } : {}),
      ...(zoneId ? { zoneId } : {}),
    };

    const test = this.tests.get(name);
    if(test)
    {
      if(message.kind === "acknowledged") test.acknowledged = true;
      else if(message.kind === "error" && test.matches(message)) test.finish({ status: "boardError", message });
      else if(message.kind !== "error" && test.acknowledged && test.matches(message))
        test.finish({ status: "reply", message });
    }
    if(message.kind !== "acknowledged" && message.kind !== "configurationRequested") this.store(record);
    this.emit("reading", record);
  }

  private store(record: ReadingRecord): void
  {
    if(record.message.kind === "defaultConfiguration" || record.message.kind === "configurationComplete")
    {
      const previous = record.message.kind === "configurationComplete" ? "defaultConfiguration" : "configurationComplete";
      this.latestByDevice.get(record.device)?.delete(previous);
    }
    if(record.message.kind === "error")
    {
      let errors = this.errorsByDevice.get(record.device);
      if(!errors)
      {
        errors = new Map();
        this.errorsByDevice.set(record.device, errors);
      }
      const { scope, code, plant, pump, target, targetId } = record.message;
      errors.set(JSON.stringify([scope, code, plant, pump, target, targetId]), record);
      return;
    }
    let byKey = this.latestByDevice.get(record.device);

    if(!byKey)
    {
      byKey = new Map();
      this.latestByDevice.set(record.device, byKey);
    }

    byKey.set(record.key, record);
  }

  // Only log real transitions: "connecting" and repeated "disconnected"/"error" are noise.
  private recordConnection(name: string, path: string, status: SerialDeviceStatus): void
  {
    let event: ConnectionEventKind;
    const at = new Date();

    if(status === "connected" && !this.connectedNow.has(name))
    {
      this.connectedNow.add(name);
      this.connectedAt.set(name, at);
      event = "connected";
    }
    else if((status === "disconnected" || status === "error") && this.connectedNow.has(name))
    {
      this.connectedNow.delete(name);
      this.connectedAt.delete(name);
      // Forget last values so the first reading after a reconnect is always sent.
      this.latestByDevice.delete(name);
      event = "disconnected";
    }
    else
    {
      return;
    }

    this.emit("connection", { device: name, path, event, at });
  }

  private async tryOpen(device: SerialDevice): Promise<void>
  {
    try
    {
      await device.open();
    }
    catch(err)
    {
      this.emit("deviceError", {
        device: device.name,
        path: device.path,
        error: err instanceof Error ? err : new Error(String(err)),
      });
    }
  }
}

function utcDay(now: Date): string
{
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-${String(now.getUTCDate()).padStart(2, "0")}`;
}

function deferredWateringCommand(command: ParsedCommand): boolean
{
  switch(command.name)
  {
    case "plant.addWaterLevelSensor":
    case "plant.addPump":
    case "plant.actuator":
    case "plant.watering":
    case "plant.valve":
    case "plant.removeValve":
    case "plant.removeWaterLevelSensor":
    case "plant.removePump":
    case "plant.updateValve":
    case "plant.updatePump":
      return true;
    default:
      return false;
  }
}

function testReplyMatcher(command: ParsedCommand): ((message: ParsedMessage) => boolean) | null
{
  const [first, second] = command.args;
  let responseKey: string | null = null;
  let errorMatches: (error: ErrorMessage) => boolean = () => false;
  switch(command.name)
  {
    case "plant.testMoistureSensor":
    case "plant.testWaterLevelSensor":
      responseKey = `sensorTest:${command.args[3]}`;
      errorMatches = (error) => error.scope === "plant" &&
        (command.name === "plant.testMoistureSensor" ? error.plant === command.args[3] :
          error.target === "waterLevelSensor" && error.targetId === command.args[3]);
      break;
    case "plant.readPlant":
      responseKey = `plantMoisture:${first}`;
      errorMatches = (error) => error.scope === "plant" && error.plant === first;
      break;
    case "plant.readWaterLevel":
      responseKey = `waterLevel:${first}`;
      errorMatches = (error) => error.target === "waterLevelSensor" && error.targetId === first;
      break;
    case "environment.readHumidity":
      responseKey = `humidity:${first}`;
      errorMatches = (error) => error.target === "humidityTempSensor" && error.targetId === first;
      break;
    case "environment.readTemperature":
      responseKey = `temperature:${first}`;
      errorMatches = (error) => error.target === "humidityTempSensor" && error.targetId === first;
      break;
    case "environment.readLuminosity":
      responseKey = `light:${first}`;
      errorMatches = (error) => error.target === "luminositySensor" && error.targetId === first;
      break;
    case "window.readAutomatic":
      responseKey = "windowAutomatic";
      errorMatches = (error) => error.scope === "window";
      break;
    case "plant.deviceInfo":
    case "environment.deviceInfo":
    {
      const infoDevice: Record<string, string> = command.name === "plant.deviceInfo"
        ? { p: "plantSettings", s: "plantSensor", v: "plantValve", V: "plantPumpAssignment", w: "waterLevelSensor", W: "waterPump" }
        : { F: "fan", H: "humidifier", h: "humidityTempSensor", L: "light", l: "luminositySensor", T: "heater", z: "zone" };
      const target: Record<string, string> = {
        plantSettings: "plant", plantSensor: "plant", plantPumpAssignment: "plant",
        waterLevelSensor: "waterLevelSensor", waterPump: "pump", fan: "fan", humidifier: "humidifier",
        humidityTempSensor: "humidityTempSensor", light: "light", luminositySensor: "luminositySensor",
        heater: "heater", zone: "zone",
      };
      const device = infoDevice[String(first)];
      if(!device) return null;
      responseKey = `deviceInfo:${device}:${second}`;
      errorMatches = (error) => error.target === target[device] && error.targetId === second ||
        (target[device] === "plant" && error.scope === "plant" && error.plant === second) ||
        (device === "waterPump" && error.scope === "plant" && error.pump === second);
      break;
    }
    default: return null;
  }
  return (message) => message.kind === "error"
    ? errorMatches(message)
    : messageKey(message) === responseKey;
}

function resolvePath(config: SerialDeviceConfig, ports: PortInfo[] | null): string | null
{
  if(config.port.startsWith("sim://")) return config.port;
  if(!ports) return null;
  if(config.serialNumber)
  {
    const bySerial = ports.find((p) => p.serialNumber === config.serialNumber);

    if(bySerial) return bySerial.path;
  }

  // udev symlinks (e.g. /dev/ttyP1MCU) are not reported by list(); match on their target.
  const target = resolveSymlink(config.port);

  return ports.some((p) => p.path === config.port || p.path === target) ? config.port : null;
}

function validateConfigs(configs: SerialDeviceConfig[]): void
{
  if(!Array.isArray(configs)) throw new Error("Board registry did not return a list");

  const names = new Set<string>();
  for(const config of configs)
  {
    if(!config || typeof config.name !== "string" || config.name.length === 0)
      throw new Error("Board registry contains a board without a name");
    if(names.has(config.name)) throw new Error(`Board registry contains duplicate board name: ${config.name}`);
    names.add(config.name);
    if(typeof config.port !== "string" || config.port.length === 0)
      throw new Error(`Board registry contains an invalid port for ${config.name}`);
    if(!Number.isInteger(config.baudRate) || config.baudRate <= 0)
      throw new Error(`Board registry contains an invalid baud rate for ${config.name}`);
  }
}

function configurationChanged(current: SerialDeviceConfig, next: SerialDeviceConfig): boolean
{
  return current.boardId !== next.boardId ||
    current.boardType !== next.boardType ||
    current.port !== next.port ||
    current.baudRate !== next.baudRate ||
    current.serialNumber !== next.serialNumber ||
    current.enabled !== next.enabled ||
    current.maintenanceDisabled !== next.maintenanceDisabled ||
    current.delimiter !== next.delimiter;
}

function resolveSymlink(path: string): string | null
{
  try
  {
    return realpathSync(path);
  }
  catch
  {
    return null;
  }
}
