import { EventEmitter } from "node:events";
import type { Duplex } from "node:stream";
import { ReadlineParser, SerialPort } from "serialport";
import { CommandSequencer } from "./commandSequencer.js";
import { SimulatorTransport } from "./simulatorTransport.js";
import type { BoardType } from "./boardType.js";
export type { BoardType } from "./boardType.js";

// @serialport/bindings-interface has no types under "bundler" resolution; derive from list().
export type PortInfo = Awaited<ReturnType<typeof SerialPort.list>>[number];

export type SerialDeviceStatus =
  | "disconnected"
  | "connecting"
  | "connected"
  | "error";

export interface SerialDeviceConfig
{
  name: string;
  boardType?: BoardType;
  boardId?: string;
  enabled?: boolean;
  maintenanceDisabled?: boolean;
  /** Expected OS path; used as fallback when serialNumber is absent or not found. */
  port: string;
  baudRate: number;
  /** USB serial number; when set, matches regardless of which path the OS assigned. */
  serialNumber?: string;
  /** Line terminator sent by the Arduino. Defaults to "\n". */
  delimiter?: string;
}

export interface SerialDeviceEvents
{
  data: [line: string];
  activity: [];
  error: [error: Error];
  close: [];
  status: [status: SerialDeviceStatus];
}

/** Timing of the most recent raw read from the OS, for spotting host-side read stalls. */
export interface ChunkInfo
{
  /** Silence before the chunk arrived; a long gap with a big chunk means the host stopped reading. */
  gapMs: number;
  bytes: number;
}

interface BoardTransport extends Duplex
{
  readonly isOpen: boolean;
  open(callback: (error?: Error | null) => void): void;
  close(callback: (error?: Error | null) => void): void;
  drain(callback: (error?: Error | null) => void): void;
}

export function listPorts(): Promise<PortInfo[]>
{
  return SerialPort.list();
}

export class SerialDevice extends EventEmitter<SerialDeviceEvents>
{
  readonly name: string;
  readonly path: string;
  readonly baudRate: number;
  private readonly delimiter: string;
  private port: BoardTransport | null = null;
  private parser: ReadlineParser | null = null;
  private opening: Promise<void> | null = null;
  private readonly commands = new CommandSequencer();
  private _status: SerialDeviceStatus = "disconnected";
  private lastChunkAt = 0;
  private _lastChunk: ChunkInfo = { gapMs: 0, bytes: 0 };

  constructor(config: SerialDeviceConfig, private readonly simulatorEnabled = false)
  {
    super();
    this.name = config.name;
    this.path = config.port;
    this.baudRate = config.baudRate;
    this.delimiter = config.delimiter ?? "\n";
  }

  get status(): SerialDeviceStatus
  {
    return this._status;
  }

  get isOpen(): boolean
  {
    return this.port?.isOpen ?? false;
  }

  get lastChunk(): ChunkInfo
  {
    return this._lastChunk;
  }

  open(): Promise<void>
  {
    if(this.port?.isOpen) return Promise.resolve();

    // A second SerialPort on the same path would split incoming bytes between two readers.
    if(this.opening) return this.opening;

    this.setStatus("connecting");

    this.opening = new Promise<void>((resolve, reject) => {
      let port: BoardTransport;

      try
      {
        port = this.path.startsWith("sim://")
          ? new SimulatorTransport(this.path, this.simulatorEnabled)
          : new SerialPort({ path: this.path, baudRate: this.baudRate, autoOpen: false });
      }
      catch(error)
      {
        this.setStatus("error");
        reject(error);
        return;
      }

      port.on("error", (err: Error) => {
        this.setStatus("error");
        this.emit("error", err);
      });

      port.on("close", () => {
        this.teardown();
        this.setStatus("disconnected");
        this.emit("close");
      });

      port.on("data", (chunk: Buffer) => {
        const now = performance.now();

        this._lastChunk = { gapMs: this.lastChunkAt ? now - this.lastChunkAt : 0, bytes: chunk.length };
        this.lastChunkAt = now;
        if(chunk.length > 0) this.emit("activity");
      });

      const parser = port.pipe(new ReadlineParser({ delimiter: this.delimiter }));

      parser.on("data", (line: string) => {
        this.emit("data", line);
      });

      port.open((err) => {
        if(err)
        {
          this.teardown();
          this.setStatus("error");
          reject(err);

          return;
        }

        this.port = port;
        this.parser = parser;
        this.setStatus("connected");

        resolve();
      });
    }).finally(() => {
      this.opening = null;
    });

    return this.opening;
  }

  async close(): Promise<void>
  {
    // Closing mid-open would leave the port handle alive and reading with no owner.
    if(this.opening) await this.opening.catch(() => undefined);

    const port = this.port;

    if(!port || !port.isOpen)
    {
      this.teardown();
      this.setStatus("disconnected");

      return;
    }

    await new Promise<void>((resolve, reject) => {
      port.close((err) => (err ? reject(err) : resolve()));
    });
  }

  write(payload: string | Buffer, allowed?: () => boolean): Promise<void>
  {
    const port = this.port;

    if(!port || !port.isOpen) return Promise.reject(new Error(`${this.name} (${this.path}) is not open`));

    return this.commands.enqueue(() => {
      if(allowed && !allowed()) throw new Error(`${this.name} command cancelled before it was sent`);
      if(this.port !== port || !port.isOpen) throw new Error(`${this.name} (${this.path}) disconnected before command was sent`);

      return new Promise((resolve, reject) => {
        port.write(payload, (err) => {
          if(err) return reject(err);

          port.drain((drainErr) => (drainErr ? reject(drainErr) : resolve()));
        });
      });
    });
  }

  /** Convenience for text commands; appends the configured delimiter. */
  writeLine(line: string, allowed?: () => boolean): Promise<void>
  {
    return this.write(line + this.delimiter, allowed);
  }

  private setStatus(status: SerialDeviceStatus): void
  {
    if(this._status === status) return;

    this._status = status;
    this.emit("status", status);
  }

  private teardown(): void
  {
    this.parser?.removeAllListeners();
    this.parser = null;
    this.port = null;
  }
}
