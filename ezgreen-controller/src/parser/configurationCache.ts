import type pg from "pg";
import { loadBoardRegistry, type RegisteredBoard } from "./boardRegistry.ts";
import { loadPlantConfiguration } from "./plantConfiguration.ts";
import { loadEnvironmentConfiguration } from "./environmentHardware.ts";
import { loadWindowConfiguration } from "./windowConfiguration.ts";
import { utcDay, type SunTimesSettings } from "../sun/sunTimes.ts";
import { loadSchedulePlan, type BoardSchedulePlan } from "../sun/schedules.ts";

export interface BoardConfigurationSnapshot
{
  boardId: string;
  boardType: RegisteredBoard["type"];
  commands: string[];
  notices: string[];
  moistureIdentities: { plant: number; plantId: string }[];
  zoneIdentities: { zone: number; zoneId: string }[];
  plannedDay: string;
  staleSchedule: boolean;
}

function sameBoard(a: RegisteredBoard, b: RegisteredBoard): boolean
{
  return a.id === b.id && a.name === b.name && a.type === b.type && a.portPath === b.portPath &&
    a.baudRate === b.baudRate && a.enabled === b.enabled && a.maintenanceDisabled === b.maintenanceDisabled;
}

function databaseUnavailable(error: unknown): boolean
{
  for(let depth = 0; depth < 5 && error instanceof Error; depth++)
  {
    const code = "code" in error ? error.code : undefined;
    if(typeof code === "string" && (/^08\d{3}$/.test(code) ||
      ["ECONNREFUSED", "ECONNRESET", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT", "EPIPE", "57P01", "57P02", "57P03"].includes(code)))
      return true;
    if(error.message === "timeout exceeded when trying to connect") return true;
    error = error.cause;
  }
  return false;
}

export class BoardConfigurationCache
{
  private readonly boards = new Map<string, RegisteredBoard>();
  private readonly snapshots = new Map<string, BoardConfigurationSnapshot>();
  private readonly needsSunRefresh = new Set<string>();
  private readonly versions = new Map<string, number>();
  private readonly pending = new Map<string, { day: string; promise: Promise<BoardConfigurationSnapshot> }>();
  private readonly boardLocks = new Map<string, Promise<void>>();
  private readonly boardReads = new Map<string, Set<Promise<void>>>();
  private readonly pool: pg.Pool;
  private readonly location: SunTimesSettings | null;
  private readonly report: (board: string, error: unknown) => void;
  private readonly wateringEnabled: boolean;
  private registryVersion = 0;
  private registryPending: Promise<void> | null = null;

  constructor(
    pool: pg.Pool,
    location: SunTimesSettings | null,
    report: (board: string, error: unknown) => void,
    wateringEnabled = false,
  )
  {
    this.pool = pool;
    this.location = location;
    this.report = report;
    this.wateringEnabled = wateringEnabled;
  }

  async warm(now = new Date()): Promise<void>
  {
    await this.refreshRegistry();
    await Promise.all([...this.boards.values()].filter((board) => board.enabled && !board.maintenanceDisabled)
      .map(async (board) => {
        try { await this.reload(board.id, now); }
        catch(error) { this.report(board.name, error); }
      }));
  }

  allowsWatering(): boolean { return this.wateringEnabled; }

  maintenance(boardId: string, disabled: boolean): void
  {
    this.registryVersion++;
    this.registryPending = null;
    this.invalidate(boardId);
    const board = this.boards.get(boardId);
    if(board) this.boards.set(boardId, { ...board, maintenanceDisabled: disabled });
  }

  registryChanged(boardId: string): void
  {
    this.registryVersion++;
    this.registryPending = null;
    this.invalidate(boardId);
    this.boards.delete(boardId);
  }

  async withBoardLock<T>(
    boardId: string,
    operation: (refresh: (now?: Date) => Promise<BoardConfigurationSnapshot>, invalidate: () => void) => Promise<T>,
  ): Promise<T>
  {
    if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
    const previous = this.boardLocks.get(boardId);
    let release!: () => void;
    const finished = new Promise<void>((resolve) => { release = resolve; });
    this.boardLocks.set(boardId, finished);
    let active = true;
    try
    {
      if(previous) await previous;
      const readers = this.boardReads.get(boardId);
      if(readers) await Promise.all(readers);
      const invalidate = (): void => {
        if(!active) throw new Error("Board mutation lock is no longer held");
        this.invalidate(boardId);
      };
      return await operation(async (now = new Date()) => {
        if(!active) throw new Error("Board mutation lock is no longer held");
        if(!Number.isFinite(now.getTime())) throw new Error("Invalid configuration date");
        invalidate();
        if(!this.boards.has(boardId)) await this.refreshRegistry();
        return structuredClone(await this.reload(boardId, now));
      }, invalidate);
    }
    finally
    {
      active = false;
      if(this.boardLocks.get(boardId) === finished) this.boardLocks.delete(boardId);
      release();
    }
  }

  async get(boardId: string, now = new Date()): Promise<BoardConfigurationSnapshot>
  {
    if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
    if(!Number.isFinite(now.getTime())) throw new Error("Invalid configuration date");
    for(let locked = this.boardLocks.get(boardId); locked; locked = this.boardLocks.get(boardId)) await locked;
    let release!: () => void;
    const finished = new Promise<void>((resolve) => { release = resolve; });
    const readers = this.boardReads.get(boardId) ?? new Set<Promise<void>>();
    readers.add(finished);
    this.boardReads.set(boardId, readers);
    try { return await this.getLocked(boardId, now); }
    finally
    {
      readers.delete(finished);
      if(readers.size === 0) this.boardReads.delete(boardId);
      release();
    }
  }

  private async getLocked(boardId: string, now: Date): Promise<BoardConfigurationSnapshot>
  {
    if(!this.boards.has(boardId)) await this.refreshRegistry();
    const board = this.boards.get(boardId);
    if(!board || !board.enabled || board.maintenanceDisabled) throw new Error("Board is unavailable");
    const cached = this.snapshots.get(boardId);
    if(cached && (board.type !== "environment" ||
      (cached.plannedDay === utcDay(now) && !this.needsSunRefresh.has(boardId))))
      return structuredClone(cached);

    try { return structuredClone(await this.reload(boardId, now)); }
    catch(error)
    {
      if(!cached || board.type !== "environment" || this.snapshots.get(boardId) !== cached || !databaseUnavailable(error)) throw error;
      this.report(board.name, error);
      return { ...structuredClone(cached), staleSchedule: true };
    }
  }

  async dailySchedules(boardId: string, now = new Date()): Promise<BoardSchedulePlan & { plannedDay: string }>
  {
    const plan = await loadSchedulePlan(this.pool, boardId, this.location, now, "daily");
    return { ...plan, plannedDay: utcDay(now) };
  }

  private invalidate(boardId: string): void
  {
    this.versions.set(boardId, (this.versions.get(boardId) ?? 0) + 1);
    this.snapshots.delete(boardId);
    this.needsSunRefresh.delete(boardId);
    this.pending.delete(boardId);
  }

  private refreshRegistry(): Promise<void>
  {
    if(this.registryPending) return this.registryPending;
    const operation = this.loadRegistry();
    this.registryPending = operation;
    const cleanup = (): void => {
      if(this.registryPending === operation) this.registryPending = null;
    };
    void operation.then(cleanup, cleanup);
    return operation;
  }

  private async loadRegistry(): Promise<void>
  {
    const version = this.registryVersion;
    const boards = await loadBoardRegistry(this.pool);
    if(version !== this.registryVersion) throw new Error("Board registry changed during refresh");
    const next = new Map(boards.map((board) => [board.id, board]));
    for(const [id, board] of this.boards)
    {
      const replacement = next.get(id);
      if(!replacement || !sameBoard(board, replacement))
        this.invalidate(id);
    }
    for(const id of this.boards.keys()) if(!next.has(id)) this.boards.delete(id);
    for(const board of boards)
    {
      const current = this.boards.get(board.id);
      if(!current || !sameBoard(current, board)) this.boards.set(board.id, board);
    }
  }

  private async reload(boardId: string, now: Date): Promise<BoardConfigurationSnapshot>
  {
    const day = utcDay(now);
    const current = this.pending.get(boardId);
    if(current?.day === day) return current.promise;
    const promise = this.build(boardId, now);
    const entry = { day, promise };
    this.pending.set(boardId, entry);
    try { return await promise; }
    finally { if(this.pending.get(boardId) === entry) this.pending.delete(boardId); }
  }

  private async build(boardId: string, now: Date): Promise<BoardConfigurationSnapshot>
  {
    const board = this.boards.get(boardId);
    if(!board || !board.enabled || board.maintenanceDisabled) throw new Error("Board is unavailable");
    const version = (this.versions.get(boardId) ?? 0) + 1;
    this.versions.set(boardId, version);
    let commands: string[];
    let notices: string[];
    let sunFallback = false;
    let moistureIdentities: BoardConfigurationSnapshot["moistureIdentities"] = [];
    let zoneIdentities: BoardConfigurationSnapshot["zoneIdentities"] = [];
    switch(board.type)
    {
      case "plant":
      {
        const plan = await loadPlantConfiguration(this.pool, boardId, this.wateringEnabled);
        commands = plan.commands;
        notices = plan.notices.map((notice) => `Plant ${notice.plant}: ${notice.message}`);
        moistureIdentities = plan.moistureIdentities;
        break;
      }
      case "environment":
      {
        const plan = await loadEnvironmentConfiguration(this.pool, boardId, this.location, now);
        commands = plan.commands;
        zoneIdentities = plan.zoneIdentities;
        notices = [
          ...plan.hardwareNotices.map((notice) => `${notice.device}: ${notice.message}`),
          ...plan.scheduleNotices.map((notice) => `Zone ${notice.zone} ${notice.type}: ${notice.message}`),
        ];
        sunFallback = plan.scheduleNotices.length > 0;
        break;
      }
      case "window":
      {
        commands = (await loadWindowConfiguration(this.pool, boardId)).commands;
        notices = [];
        break;
      }
    }
    if(this.versions.get(boardId) !== version || this.boards.get(boardId) !== board)
      throw new Error("Board configuration changed during reload");
    const snapshot: BoardConfigurationSnapshot = {
      boardId, boardType: board.type, commands, notices, moistureIdentities, zoneIdentities,
      plannedDay: utcDay(now), staleSchedule: false,
    };
    this.snapshots.set(boardId, snapshot);
    if(sunFallback) this.needsSunRefresh.add(boardId);
    else this.needsSunRefresh.delete(boardId);
    return snapshot;
  }
}
