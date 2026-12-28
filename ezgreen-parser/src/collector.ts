import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { messageKey, parseMessage, type ErrorMessage, type ParsedMessage } from "./serial/serialProtocol.js";
import { CommandSequencer } from "./serial/commandSequencer.js";
import { formatCommand, parseCommand, type ParsedCommand } from "./serial/commands.js";
import {
  listPorts,
  SerialDevice,
  type PortInfo,
  type SerialDeviceConfig,
  type SerialDeviceStatus,
  type BoardType,
} from "./serial/serialUsb.js";
import type { ConnectionEventKind, ConnectionRecord, ReadingRecord, UnparsedRecord } from "./sinks/sink.js";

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

export class ParserApiRequestError extends Error
{
  constructor(readonly code: "unavailable" | "busy" | "invalid-command", message: string)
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
  status: [event: DeviceStatusEvent];
  deviceError: [event: DeviceErrorEvent];
}

export interface CollectorOptions
{
  configs?: SerialDeviceConfig[];
  loadConfigs?: () => Promise<SerialDeviceConfig[]>;
  simulatorEnabled?: boolean;
  clockSyncOnConnect?: boolean;
  /** How often to re-scan ports and (re)open configured devices. */
  discoveryIntervalMs?: number;
}

export interface DeviceSnapshot
{
  device: string;
  path: string;
  status: SerialDeviceStatus;
  wasConnected: boolean;
  maintenanceDisabled: boolean;
  /** Latest non-error reading per key, most recent first. */
  readings: ReadingRecord[];
  /** Reported errors, which may have cleared since error-clear handling is not implemented. */
  errors: ReadingRecord[];
}

/** Owns serial ports and emits every parsed reading. */
export class Collector extends EventEmitter<CollectorEvents>
{
  private configs: SerialDeviceConfig[];
  private readonly loadConfigs?: () => Promise<SerialDeviceConfig[]>;
  private readonly discoveryIntervalMs: number;
  private readonly simulatorEnabled: boolean;
  private readonly clockSyncOnConnect: boolean;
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
    timer: NodeJS.Timeout;
  }>();
  private readonly everConnected = new Set<string>();
  private readonly connectedNow = new Set<string>();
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

  send(name: string, command: string): Promise<void>
  {
    if(this.configs.find((config) => config.name === name)?.enabled === false)
      return Promise.reject(new Error(`Device disabled in board registry: ${name}`));
    if(this.maintenanceDisabled.has(name)) return Promise.reject(new Error(`Device disabled for maintenance: ${name}`));
    const device = this.devices.get(name);

    if(!device) return Promise.reject(new Error(`Unknown or disconnected device: ${name}`));

    return device.writeLine(command, () => this.running && !this.maintenanceDisabled.has(name));
  }

  async test(name: string, commandLine: string): Promise<BoardTestResult>
  {
    if(this.maintenanceDisabled.has(name)) throw new ParserApiRequestError("unavailable", "Device disabled for maintenance");
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    if(!config || config.enabled === false || !device || !device.isOpen || !this.running)
      throw new ParserApiRequestError("unavailable", "Unknown or disconnected device");
    if(this.tests.has(name)) throw new ParserApiRequestError("busy", "A test request is already in progress for this device");
    if(!config.boardType) throw new ParserApiRequestError("invalid-command", "Device board type is not configured");
    if(/[\r\n\0]/.test(commandLine)) throw new ParserApiRequestError("invalid-command", "Command must be one line");
    const parsed = parseCommand(config.boardType, commandLine);
    const matches = parsed && testReplyMatcher(parsed);
    if(!parsed || !matches) throw new ParserApiRequestError("invalid-command", "Command is not a supported test request");

    let finish!: (result: BoardTestResult) => void;
    let outcome: BoardTestResult | null = null;
    const result = new Promise<BoardTestResult>((resolve) => { finish = resolve; });
    const pending = {
      acknowledged: false,
      matches,
      finish: (value: BoardTestResult): void => {
        outcome = value;
        clearTimeout(pending.timer);
        if(this.tests.get(name) === pending) this.tests.delete(name);
        finish(value);
      },
      timer: setTimeout(() => pending.finish({ status: "timeout" }), 30000),
    };
    this.tests.set(name, pending);
    try
    {
      await device.writeLine(commandLine, () =>
        this.running && !this.maintenanceDisabled.has(name) && this.tests.get(name) === pending);
    }
    catch(error)
    {
      if(outcome) return result;
      if(!device.isOpen)
      {
        pending.finish({ status: "disconnected" });
        return result;
      }
      pending.finish({ status: "disconnected" });
      throw error;
    }
    return result;
  }

  async command(name: string, commandLine: string): Promise<void>
  {
    const config = this.configs.find((item) => item.name === name);
    const device = this.devices.get(name);
    if(!config || config.enabled === false || !device || !device.isOpen || !this.running || this.maintenanceDisabled.has(name))
      throw new ParserApiRequestError("unavailable", "Unknown, disconnected, or maintenance-disabled device");
    if(this.tests.has(name)) throw new ParserApiRequestError("busy", "A test request is in progress for this device");
    if(!config.boardType) throw new ParserApiRequestError("invalid-command", "Device board type is not configured");
    if(/[\r\n\0]/.test(commandLine) || !parseCommand(config.boardType, commandLine))
      throw new ParserApiRequestError("invalid-command", "Command does not match the board protocol");
    try { await this.send(name, commandLine); }
    catch(error)
    {
      if(!device.isOpen || this.maintenanceDisabled.has(name))
        throw new ParserApiRequestError("unavailable", "Device disconnected or disabled before command was sent");
      throw error;
    }
  }

  async maintenance(name: string, disabled: boolean): Promise<void>
  {
    if(!this.configs.some((config) => config.name === name) || !this.running)
      throw new ParserApiRequestError("unavailable", "Unknown device or collector is stopped");
    try { await this.setMaintenance(name, disabled); }
    catch(error)
    {
      if(error instanceof Error && error.message.includes("superseded"))
        throw new ParserApiRequestError("busy", "A newer maintenance request superseded this one");
      throw error;
    }
  }

  async syncClocks(): Promise<void>
  {
    await Promise.all(this.configs.map(async (config) => {
      const device = this.devices.get(config.name);
      if(config.enabled === false || this.maintenanceDisabled.has(config.name) ||
        !config.boardType || !device?.isOpen) return;
      await this.writeClock(config, device);
    }));
  }

  setMaintenance(name: string, disabled: boolean): Promise<void>
  {
    if(!this.configs.some((config) => config.name === name))
      return Promise.reject(new Error(`Unknown device: ${name}`));
    if(!this.running) return Promise.reject(new Error("Collector is not running"));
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
      };
      ensureCurrent();
      if(disabled)
      {
        await this.syncing;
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
        path: device?.path ?? config.port,
        status: device?.status ?? "disconnected",
        wasConnected: this.everConnected.has(config.name),
        maintenanceDisabled: this.maintenanceDisabled.has(config.name),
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
    this.maintenanceDisabled.delete(name);
  }

  private async openDevice(config: SerialDeviceConfig): Promise<void>
  {
    const device = new SerialDevice(config, this.simulatorEnabled);

    this.devices.set(config.name, device);

    device.on("data", (line) => {
      this.handleLine(config.name, device, line, config.boardType);
    });

    device.on("status", (status) => {
      if(status === "connected")
      {
        this.everConnected.add(config.name);
        if(this.clockSyncOnConnect) void this.writeClock(config, device);
      }
      else this.tests.get(config.name)?.finish({ status: "disconnected" });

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

  private async writeClock(config: SerialDeviceConfig, device: SerialDevice): Promise<void>
  {
    if(!config.boardType) return;
    const now = new Date();
    const args = [now.getFullYear(), now.getMonth() + 1, now.getDate(),
      now.getHours(), now.getMinutes(), now.getSeconds()] as const;
    const command = config.boardType === "plant" ? formatCommand("plant.clock", ...args) :
      config.boardType === "environment" ? formatCommand("environment.clock", ...args) :
        formatCommand("window.clock", ...args);
    try
    {
      await device.write(command, () =>
        this.running && this.devices.get(config.name) === device && config.enabled !== false &&
        !this.maintenanceDisabled.has(config.name));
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

  private handleLine(name: string, device: SerialDevice, line: string, boardType?: BoardType): void
  {
    if(this.maintenanceDisabled.has(name) || this.configs.find((config) => config.name === name)?.enabled === false) return;
    const receivedAt = new Date();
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

    const key = messageKey(message);
    const record: ReadingRecord = { device: name, key, kind: message.kind, line, message, receivedAt };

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

    if(status === "connected" && !this.connectedNow.has(name))
    {
      this.connectedNow.add(name);
      event = "connected";
    }
    else if((status === "disconnected" || status === "error") && this.connectedNow.has(name))
    {
      this.connectedNow.delete(name);
      // Forget last values so the first reading after a reconnect is always sent.
      this.latestByDevice.delete(name);
      event = "disconnected";
    }
    else
    {
      return;
    }

    this.emit("connection", { device: name, path, event, at: new Date() });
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

function testReplyMatcher(command: ParsedCommand): ((message: ParsedMessage) => boolean) | null
{
  const [first, second] = command.args;
  let responseKey: string | null = null;
  let errorMatches: (error: ErrorMessage) => boolean = () => false;
  switch(command.name)
  {
    case "plant.readPlant":
      responseKey = `plantMoisture:${first}`;
      errorMatches = (error) => error.scope === "plant" && error.plant === first;
      break;
    case "plant.readWaterLevel":
      responseKey = `waterLevel:${first}`;
      errorMatches = (error) => error.target === "waterLevelSensor" && error.targetId === first;
      break;
    case "environment.readHumidity":
      responseKey = `humidity:${second}`;
      errorMatches = (error) => error.target === "humidityTempSensor" && error.targetId === second;
      break;
    case "environment.readTemperature":
      responseKey = `temperature:${second}`;
      errorMatches = (error) => error.target === "humidityTempSensor" && error.targetId === second;
      break;
    case "environment.readLuminosity":
      responseKey = `light:${second}`;
      errorMatches = (error) => error.target === "luminositySensor" && error.targetId === second;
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
        plantSettings: "plant", plantSensor: "plant", plantValve: "plant", plantPumpAssignment: "pump",
        waterLevelSensor: "waterLevelSensor", waterPump: "pump", fan: "fan", humidifier: "humidifier",
        humidityTempSensor: "humidityTempSensor", light: "light", luminositySensor: "luminositySensor",
        heater: "heater", zone: "zone",
      };
      const device = infoDevice[String(first)];
      if(!device) return null;
      responseKey = `deviceInfo:${device}:${second}`;
      errorMatches = (error) => error.target === target[device] && error.targetId === second ||
        (target[device] === "plant" && error.plant === second);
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
