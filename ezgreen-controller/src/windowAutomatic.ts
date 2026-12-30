import type pg from "pg";
import { BoardConfigurationCache } from "./parser/configurationCache.ts";
import { ParserRequestError, setParserWindowMode } from "./parserClient.ts";
import { readParserDiagnostics } from "./parserDiagnostics.ts";
import { PeriodicTask } from "./periodicTask.ts";
import { databaseConnectionFailure } from "./errors.ts";
import type { TopicHub } from "./topics.ts";
import { claimWindowAutomaticTransitions, clearInactiveWindowScheduleAlerts, finishWindowAutomaticTransition, latestTemperatureTransition,
  liveTemperatureSchedule, recoverUncertainWindowTransitions, rejectWindowAutomaticGuard,
  reserveDeferredWindowTransition, supersedeDeferredWindowTransitions, windowScheduleAvailability,
  type LiveTemperatureSchedule } from "./windowSchedule.ts";

type Position = "front" | "side" | "top";
const positions: Record<Position, "f" | "s" | "t"> = { front: "f", side: "s", top: "t" };

interface Target
{
  boardId: string;
  board: string;
  zoneId: string;
  zone: string;
  scheduleBoardId: string;
}

interface Deferred extends Target
{
  position: Position;
  transition: Date;
}

export class WindowAutomaticMonitor
{
  private readonly task: PeriodicTask;
  private readonly pool: pg.Pool;
  private readonly cache: BoardConfigurationCache;
  private readonly topics: TopicHub;
  private readonly parser: { url: URL; secret: string };
  private readonly report: (error: unknown) => void;
  private readonly unavailableSince = new Map<string, number>();
  private readonly activeBoards = new Map<string, Promise<void>>();

  constructor(
    pool: pg.Pool, cache: BoardConfigurationCache, topics: TopicHub,
    parser: { url: URL; secret: string }, report: (error: unknown) => void,
  )
  {
    this.pool = pool;
    this.cache = cache;
    this.topics = topics;
    this.parser = parser;
    this.report = report;
    this.task = new PeriodicTask(() => this.runOnce(false), report);
  }

  start(): void { this.task.start(); }
  async close(): Promise<void>
  {
    await this.task.close();
    await Promise.all(this.activeBoards.values());
  }

  private async publish(): Promise<void>
  {
    try { await this.topics.publish(["environment", "alert"]); }
    catch(error) { this.report(error); }
  }

  private async availability(boardId: string, available: boolean): Promise<boolean>
  {
    if(available)
    {
      this.unavailableSince.delete(boardId);
      return windowScheduleAvailability(this.pool, boardId, true);
    }
    const now = Date.now();
    const since = this.unavailableSince.get(boardId) ?? now;
    this.unavailableSince.set(boardId, since);
    return now - since >= 30000 && await windowScheduleAvailability(this.pool, boardId, false);
  }

  private async apply(
    target: Target, position: Position, transition: Date, schedule: LiveTemperatureSchedule, retry: boolean,
  ): Promise<boolean>
  {
    try
    {
      const result = await setParserWindowMode(this.parser.url, this.parser.secret, target.board, target.boardId,
        positions[position], true, { board: schedule.board, boardId: schedule.boardId, generation: schedule.generation });
      await finishWindowAutomaticTransition(this.pool, target.boardId, position, transition,
        result.status === "confirmed" ? "confirmed" : "unconfirmed");
      return false;
    }
    catch(error)
    {
      if(error instanceof ParserRequestError && error.code === "schedule-guard-rejected")
      {
        if(retry) await finishWindowAutomaticTransition(this.pool, target.boardId, position, transition, "deferred");
        else await rejectWindowAutomaticGuard(this.pool, target.boardId, position, transition);
        return !retry;
      }
      const status = error instanceof ParserRequestError && (error.code === "board-unavailable" || error.code === "busy")
        ? "deferred" : "unconfirmed";
      await finishWindowAutomaticTransition(this.pool, target.boardId, position, transition, status);
      if(status === "unconfirmed") this.report(error);
      return false;
    }
  }

  async runOnce(waitForBoards = true): Promise<void>
  {
    if(await recoverUncertainWindowTransitions(this.pool, [...this.activeBoards.keys()])) await this.publish();
    if(await supersedeDeferredWindowTransitions(this.pool, [...this.activeBoards.keys()])) await this.publish();
    if(await clearInactiveWindowScheduleAlerts(this.pool)) await this.publish();
    const enabled = (await this.pool.query<{ boardId: string }>(`
      SELECT wb.board_id AS "boardId" FROM window_boards wb JOIN boards b ON b.id = wb.board_id
      WHERE wb.return_to_automatic AND b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
    `)).rows;
    const enabledIds = new Set(enabled.map((board) => board.boardId));
    for(const id of this.unavailableSince.keys()) if(!enabledIds.has(id)) this.unavailableSince.delete(id);
    let snapshot: Awaited<ReturnType<typeof readParserDiagnostics>>;
    try { snapshot = await readParserDiagnostics(this.parser.url, this.parser.secret); }
    catch(error)
    {
      let changed = false;
      for(const board of enabled)
        changed = await this.availability(board.boardId, false) || changed;
      if(changed) await this.publish();
      throw error;
    }
    const targets = (await this.pool.query<Target>(`
      SELECT wb.board_id AS "boardId", w.name AS board, z.id::text AS "zoneId", z.id::text AS zone,
        z.board_id AS "scheduleBoardId"
      FROM window_boards wb JOIN boards w ON w.id = wb.board_id
      JOIN zones z ON z.id = wb.zone_id JOIN boards e ON e.id = z.board_id
      WHERE wb.return_to_automatic AND w.deleted_at IS NULL AND w.board_type = 'window'
        AND z.deleted_at IS NULL AND e.deleted_at IS NULL AND e.board_type = 'environment'
    `)).rows;
    const deferred = (await this.pool.query<Deferred>(`
      SELECT t.board_id AS "boardId", w.name AS board, z.id::text AS "zoneId", z.id::text AS zone,
        z.board_id AS "scheduleBoardId", t.position, t.transition_at AS transition
      FROM window_automatic_transitions t JOIN boards w ON w.id = t.board_id
      JOIN zones z ON z.id = t.zone_id
      WHERE t.status = 'deferred'
    `)).rows;
    const schedules = new Map<string, Promise<LiveTemperatureSchedule | null>>();
    const scheduleFor = async (target: Target): Promise<LiveTemperatureSchedule | null> => {
      const current = schedules.get(target.scheduleBoardId);
      if(current) return current;
      const operation = (async () => {
        const board = snapshot.boards.find((item) => item.boardId === target.scheduleBoardId);
        try { return board ? await liveTemperatureSchedule(this.pool, board) : null; }
        catch(error)
        {
          if(databaseConnectionFailure(error)) throw error;
          this.report(error);
          return null;
        }
      })();
      schedules.set(target.scheduleBoardId, operation);
      return operation;
    };
    const targetsByBoard = new Map(targets.map((target) => [target.boardId, target]));
    let availabilityChanged = false;
    for(const board of enabled)
    {
      const target = targetsByBoard.get(board.boardId);
      const schedule = target ? await scheduleFor(target) : null;
      const available = !!target && !!schedule &&
        schedule.temperatures.some((item) => item.zoneId === target.zoneId && String(item.zone) === target.zone);
      availabilityChanged = await this.availability(board.boardId, available) || availabilityChanged;
    }
    if(availabilityChanged) await this.publish();
    const groups = new Map<string, { target?: Target; deferred: Deferred[] }>();
    for(const target of targets) groups.set(target.boardId, { target, deferred: [] });
    for(const entry of deferred)
    {
      const group = groups.get(entry.boardId) ?? { deferred: [] };
      group.deferred.push(entry);
      groups.set(entry.boardId, group);
    }
    const jobs: Promise<void>[] = [];
    for(const [boardId, group] of groups)
    {
      if(this.activeBoards.has(boardId)) continue;
      const job = (async () => {
        await this.cache.withBoardLock(boardId, async (refresh, invalidate) => {
          try
          {
            for(const entry of group.deferred)
            {
              const window = snapshot.boards.find((board) => board.boardId === entry.boardId && board.device === entry.board);
              if(!window || window.status !== "connected" || window.initialization !== "initialized" || window.maintenanceDisabled)
                continue;
              const schedule = await scheduleFor(entry);
              if(!schedule || !schedule.temperatures.some((item) => item.zoneId === entry.zoneId && String(item.zone) === entry.zone))
                continue;
              const status = await reserveDeferredWindowTransition(this.pool, entry.boardId, entry.position, entry.transition);
              if(status === "retrying") await this.apply(entry, entry.position, entry.transition, schedule, true);
              if(status === "retrying" || status === "superseded") await this.publish();
            }
            const target = group.target;
            if(!target) return;
            const schedule = await scheduleFor(target);
            const temperature = schedule?.temperatures.find((item) =>
              item.zoneId === target.zoneId && String(item.zone) === target.zone);
            if(!schedule || !temperature) return;
            const transition = latestTemperatureTransition(temperature, schedule.observedAt, new Date());
            if(!transition) return;
            const claimed = await claimWindowAutomaticTransitions(this.pool, target.boardId, schedule, temperature, transition);
            if(!claimed.length) return;
            try { await refresh(); }
            catch(error)
            {
              for(const position of claimed)
                await finishWindowAutomaticTransition(this.pool, target.boardId, position, transition, "unconfirmed");
              await this.publish();
              this.report(error);
              return;
            }
            let rolledBack = false;
            for(const position of claimed)
              rolledBack = await this.apply(target, position, transition, schedule, false) || rolledBack;
            if(rolledBack)
            {
              try { await refresh(); }
              catch(error) { this.report(error); }
            }
            await this.publish();
          }
          catch(error)
          {
            invalidate();
            throw error;
          }
        });
      })().catch(this.report).finally(() => { this.activeBoards.delete(boardId); });
      this.activeBoards.set(boardId, job);
      jobs.push(job);
    }
    if(waitForBoards) await Promise.all(jobs);
  }
}
