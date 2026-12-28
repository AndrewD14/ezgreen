import { EventEmitter } from "node:events";
import { realpathSync } from "node:fs";
import { deviceConfigs } from "./serial/devices.config.js";
import { messageKey, parseMessage } from "./serial/serialProtocol.js";
import { CommandSequencer } from "./serial/commandSequencer.js";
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
  simulatorEnabled?: boolean;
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
  private readonly configs: SerialDeviceConfig[];
  private readonly discoveryIntervalMs: number;
  private readonly simulatorEnabled: boolean;
  private readonly devices = new Map<string, SerialDevice>();
  private readonly latestByDevice = new Map<string, Map<string, ReadingRecord>>();
  private readonly errorsByDevice = new Map<string, Map<string, ReadingRecord>>();
  private readonly maintenanceDisabled = new Set<string>();
  private readonly maintenanceQueues = new Map<string, CommandSequencer>();
  private readonly maintenanceRequests = new Map<string, symbol>();
  private readonly maintenancePending = new Set<Promise<void>>();
  private readonly everConnected = new Set<string>();
  private readonly connectedNow = new Set<string>();
  private discoveryTimer: NodeJS.Timeout | null = null;
  private syncing: Promise<void> | null = null;
  private running = false;

  constructor(options: CollectorOptions = {})
  {
    super();

    this.configs = options.configs ?? deviceConfigs;
    this.discoveryIntervalMs = options.discoveryIntervalMs ?? 5000;
    this.simulatorEnabled = options.simulatorEnabled ?? false;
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
    if(this.maintenanceDisabled.has(name)) return Promise.reject(new Error(`Device disabled for maintenance: ${name}`));
    const device = this.devices.get(name);

    if(!device) return Promise.reject(new Error(`Unknown or disconnected device: ${name}`));

    return device.writeLine(command, () => this.running && !this.maintenanceDisabled.has(name));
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
      if(this.maintenanceDisabled.has(config.name)) continue;

      const existing = this.devices.get(config.name);
      if(!config.port.startsWith("sim://") && !ports) continue;
      const resolvedPath = resolvePath(config, ports);

      if(!resolvedPath)
      {
        if(existing)
        {
          await existing.close().catch(() => undefined);
          this.devices.delete(config.name);
        }

        continue;
      }

      if(existing && existing.path !== resolvedPath)
      {
        // Same board re-enumerated on a different path; drop and reopen below.
        await existing.close().catch(() => undefined);
        this.devices.delete(config.name);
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

  private async openDevice(config: SerialDeviceConfig): Promise<void>
  {
    const device = new SerialDevice(config, this.simulatorEnabled);

    this.devices.set(config.name, device);

    device.on("data", (line) => {
      this.handleLine(config.name, device, line, config.boardType);
    });

    device.on("status", (status) => {
      if(status === "connected") this.everConnected.add(config.name);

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

  private handleLine(name: string, device: SerialDevice, line: string, boardType?: BoardType): void
  {
    if(this.maintenanceDisabled.has(name)) return;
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

    if(message.kind !== "acknowledged" && message.kind !== "configurationRequested") this.store(record);
    this.emit("reading", record);
  }

  private store(record: ReadingRecord): void
  {
    if(record.message.kind === "defaultConfiguration" || record.message.kind === "ready")
    {
      const previous = record.message.kind === "ready" ? "defaultConfiguration" : "ready";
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
