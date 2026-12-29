import type pg from "pg";
import { validTemperatureScheduleObservation, type TemperatureScheduleObservation } from "ezgreen-parser/events";
import type { ParserSnapshot } from "./parserDiagnostics.ts";

type LiveBoard = ParserSnapshot["boards"][number];
type Temperatures = TemperatureScheduleObservation["temperatures"];

export interface LiveTemperatureSchedule
{
  board: string;
  boardId: string;
  generation: string;
  observedAt: Date;
  temperatures: Temperatures;
}

export async function windowScheduleAvailability(
  database: Pick<pg.Pool, "query">, boardId: string, available: boolean,
): Promise<boolean>
{
  const result = available
    ? await database.query(`UPDATE alerts SET closed_at = now(), closing_reason = 'schedule_available'
        WHERE window_schedule_board_id = $1::bigint AND closed_at IS NULL`, [boardId])
    : await database.query(`INSERT INTO alerts (kind, category, message, board_id, window_schedule_board_id)
        SELECT 'window_automatic_schedule', 'windows', 'Automatic window scheduling cannot verify the zone temperature schedule',
          w.id, w.id FROM boards w JOIN window_boards wb ON wb.board_id = w.id
        WHERE w.id = $1::bigint AND w.deleted_at IS NULL AND w.enabled AND NOT w.maintenance_disabled
          AND wb.return_to_automatic
        ON CONFLICT (window_schedule_board_id)
          WHERE window_schedule_board_id IS NOT NULL AND closed_at IS NULL DO NOTHING`, [boardId]);
  return Boolean(result.rowCount);
}

export async function clearInactiveWindowScheduleAlerts(database: Pick<pg.Pool, "query">): Promise<boolean>
{
  const result = await database.query(`UPDATE alerts a SET closed_at = now(), closing_reason = 'scheduling_disabled'
    WHERE a.window_schedule_board_id IS NOT NULL AND a.closed_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM window_boards wb JOIN boards b ON b.id = wb.board_id
      WHERE wb.board_id = a.window_schedule_board_id AND wb.return_to_automatic
        AND b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
    )`);
  return Boolean(result.rowCount);
}

export async function claimWindowAutomaticTransitions(
  database: Pick<pg.Pool, "query">, windowBoardId: string, schedule: LiveTemperatureSchedule,
  temperature: Temperatures[number], transition: Date,
): Promise<("front" | "side" | "top")[]>
{
  const latest = latestTemperatureTransition(temperature, schedule.observedAt, new Date());
  if(!latest || latest.getTime() !== transition.getTime() ||
    !schedule.temperatures.some((item) => item.zone === temperature.zone && item.zoneId === temperature.zoneId &&
      item.dayStart === temperature.dayStart && item.nightStart === temperature.nightStart)) return [];
  const rows = await database.query<{ position: "front" | "side" | "top" }>(`
    WITH eligible AS MATERIALIZED (
      SELECT ws.board_id, ws.position, ws.automatic_open, ws.automatic_close, ws.updated_at
      FROM window_settings ws
      JOIN window_boards wb ON wb.board_id = ws.board_id
      JOIN boards w ON w.id = wb.board_id
      JOIN zones z ON z.id = wb.zone_id
      JOIN boards e ON e.id = z.board_id
      WHERE w.id = $1::bigint AND w.board_type = 'window' AND w.deleted_at IS NULL
        AND w.enabled AND NOT w.maintenance_disabled
        AND wb.return_to_automatic AND wb.updated_at <= $2::timestamptz
        AND ws.updated_at <= $2::timestamptz AND (NOT ws.automatic_open OR NOT ws.automatic_close)
        AND z.id = $3::bigint AND z.zone_number = $4 AND z.deleted_at IS NULL
        AND e.id = $5::bigint AND e.name = $6 AND e.board_type = 'environment'
        AND e.enabled AND NOT e.maintenance_disabled AND e.deleted_at IS NULL
        AND $2::timestamptz <= now()
        AND EXISTS (
          SELECT 1 FROM parser_schedule_observations o
          WHERE o.board_id = e.id AND o.generation = $7::uuid AND o.observed_at <= $2::timestamptz
            AND o.current_temperatures @> jsonb_build_array(jsonb_build_object(
              'zone', $4::integer, 'zoneId', $3::text, 'dayStart', $8::integer, 'nightStart', $9::integer))
            AND NOT EXISTS (
              SELECT 1 FROM parser_schedule_observations other
              WHERE other.board_id = o.board_id AND other.generation = o.generation
                AND other.current_temperatures IS DISTINCT FROM o.current_temperatures
            )
        )
      FOR UPDATE OF ws, wb, z
    ), claimed AS (
      INSERT INTO window_automatic_transitions
        (board_id, position, transition_at, zone_id, schedule_board_id, schedule_generation,
          previous_automatic_open, previous_automatic_close, previous_settings_updated_at, status)
      SELECT board_id, position, $2::timestamptz, $3::bigint, $5::bigint, $7::uuid,
        automatic_open, automatic_close, updated_at, 'pending' FROM eligible
      ON CONFLICT (board_id, position, transition_at) DO UPDATE SET
        zone_id = EXCLUDED.zone_id, schedule_board_id = EXCLUDED.schedule_board_id, schedule_generation = EXCLUDED.schedule_generation,
        previous_automatic_open = EXCLUDED.previous_automatic_open,
        previous_automatic_close = EXCLUDED.previous_automatic_close,
        previous_settings_updated_at = EXCLUDED.previous_settings_updated_at,
        status = 'pending', created_at = now(), updated_at = now()
      WHERE window_automatic_transitions.status = 'guard_rejected'
      RETURNING board_id, position, transition_at
    )
    UPDATE window_settings ws SET automatic_open = true, automatic_close = true, updated_at = now()
    FROM claimed WHERE ws.board_id = claimed.board_id AND ws.position = claimed.position
    RETURNING ws.position
  `, [windowBoardId, transition, temperature.zoneId, temperature.zone, schedule.boardId, schedule.board,
    schedule.generation, temperature.dayStart, temperature.nightStart]);
  return rows.rows.map((row) => row.position);
}

export async function rejectWindowAutomaticGuard(
  database: Pick<pg.Pool, "query">, boardId: string, position: "front" | "side" | "top", transition: Date,
): Promise<"guard_rejected" | "superseded" | null>
{
  const rows = await database.query<{ status: "guard_rejected" | "superseded" }>(`
    WITH attempt AS MATERIALIZED (
      SELECT * FROM window_automatic_transitions
      WHERE board_id = $1::bigint AND position = $2 AND transition_at = $3::timestamptz AND status = 'pending'
      FOR UPDATE
    ), restored AS (
      UPDATE window_settings ws SET automatic_open = a.previous_automatic_open,
        automatic_close = a.previous_automatic_close, updated_at = a.previous_settings_updated_at
      FROM attempt a WHERE ws.board_id = a.board_id AND ws.position = a.position
        AND ws.updated_at = a.created_at AND ws.automatic_open AND ws.automatic_close
      RETURNING ws.board_id
    ), changed AS (
      UPDATE window_automatic_transitions t SET
        status = CASE WHEN EXISTS (SELECT 1 FROM restored) THEN 'guard_rejected' ELSE 'superseded' END,
        updated_at = now()
      FROM attempt a WHERE t.board_id = a.board_id AND t.position = a.position AND t.transition_at = a.transition_at
      RETURNING t.board_id, t.position, t.transition_at, t.status
    ), alert AS (
      INSERT INTO alerts (kind, category, message, board_id,
        window_transition_board_id, window_transition_position, window_transition_at)
      SELECT 'window_automatic', 'windows',
        format('Automatic mode for the %s window was not started because its schedule guard was rejected', position),
        board_id, board_id, position, transition_at
      FROM changed WHERE status = 'guard_rejected'
      ON CONFLICT (window_transition_board_id, window_transition_position, window_transition_at)
        WHERE window_transition_board_id IS NOT NULL AND closed_at IS NULL DO NOTHING
    ), closed AS (
      UPDATE alerts a SET closed_at = now(), closing_reason = 'superseded'
      FROM changed c WHERE c.status = 'superseded' AND a.window_transition_board_id = c.board_id
        AND a.window_transition_position = c.position AND a.window_transition_at = c.transition_at
        AND a.closed_at IS NULL
    )
    SELECT status FROM changed
  `, [boardId, position, transition]);
  return rows.rows[0]?.status ?? null;
}

export async function finishWindowAutomaticTransition(
  database: Pick<pg.Pool, "query">, boardId: string, position: "front" | "side" | "top", transition: Date,
  status: "confirmed" | "unconfirmed" | "deferred",
): Promise<boolean>
{
  const rows = await database.query<{ changed: boolean }>(`
    WITH changed AS (
      UPDATE window_automatic_transitions SET status = $4, updated_at = now()
      WHERE board_id = $1::bigint AND position = $2 AND transition_at = $3::timestamptz AND status IN ('pending', 'retrying')
      RETURNING board_id, position, transition_at
    ), alert AS (
      INSERT INTO alerts (kind, category, message, board_id,
        window_transition_board_id, window_transition_position, window_transition_at)
      SELECT 'window_automatic', 'windows',
        format('Automatic mode for the %s window was not confirmed after the schedule transition', position), board_id,
        board_id, position, transition_at
      FROM changed WHERE $4 <> 'confirmed'
      ON CONFLICT (window_transition_board_id, window_transition_position, window_transition_at)
        WHERE window_transition_board_id IS NOT NULL AND closed_at IS NULL DO NOTHING
      RETURNING id
    ), closed AS (
      UPDATE alerts a SET closed_at = now(), closing_reason = 'confirmed'
      FROM changed c WHERE $4 = 'confirmed' AND a.window_transition_board_id = c.board_id
        AND a.window_transition_position = c.position AND a.window_transition_at = c.transition_at
        AND a.closed_at IS NULL
    )
    SELECT EXISTS (SELECT 1 FROM changed) AS changed
  `, [boardId, position, transition, status]);
  return rows.rows[0]?.changed === true;
}

export async function reserveDeferredWindowTransition(
  database: Pick<pg.Pool, "query">, boardId: string, position: "front" | "side" | "top", transition: Date,
): Promise<"retrying" | "deferred" | "superseded" | null>
{
  const rows = await database.query<{ status: "retrying" | "deferred" | "superseded" }>(`
    WITH attempt AS MATERIALIZED (
      SELECT t.board_id, t.position, t.transition_at,
        CASE WHEN wb.board_id IS NULL OR w.deleted_at IS NOT NULL OR NOT wb.return_to_automatic OR
          wb.zone_id IS DISTINCT FROM t.zone_id OR wb.updated_at > t.transition_at OR
          ws.updated_at IS DISTINCT FROM t.created_at OR NOT ws.automatic_open OR NOT ws.automatic_close
          THEN 'superseded'
          WHEN NOT w.enabled OR w.maintenance_disabled THEN 'deferred'
          ELSE 'retrying' END AS next_status
      FROM window_automatic_transitions t
      JOIN window_settings ws ON ws.board_id = t.board_id AND ws.position = t.position
      JOIN boards w ON w.id = t.board_id
      LEFT JOIN window_boards wb ON wb.board_id = t.board_id
      WHERE t.board_id = $1::bigint AND t.position = $2 AND t.transition_at = $3::timestamptz AND t.status = 'deferred'
      FOR UPDATE OF t, ws, w
    ), changed AS (
      UPDATE window_automatic_transitions t SET status = a.next_status, updated_at = now()
      FROM attempt a WHERE t.board_id = a.board_id AND t.position = a.position AND t.transition_at = a.transition_at
      RETURNING t.board_id, t.position, t.transition_at, t.status
    ), closed AS (
      UPDATE alerts a SET closed_at = now(), closing_reason = 'superseded'
      FROM changed c WHERE c.status = 'superseded' AND a.window_transition_board_id = c.board_id
        AND a.window_transition_position = c.position AND a.window_transition_at = c.transition_at
        AND a.closed_at IS NULL
    )
    SELECT status FROM changed
  `, [boardId, position, transition]);
  return rows.rows[0]?.status ?? null;
}

export async function recoverUncertainWindowTransitions(
  database: Pick<pg.Pool, "query">, activeBoards: readonly string[] = [],
): Promise<number>
{
  const result = await database.query<{ count: number }>(`
    WITH recovered AS (
      UPDATE window_automatic_transitions SET status = 'unconfirmed', updated_at = now()
      WHERE status IN ('pending', 'retrying') AND NOT (board_id = ANY($1::bigint[]))
      RETURNING board_id, position, transition_at
    ), alert AS (
      INSERT INTO alerts (kind, category, message, board_id,
        window_transition_board_id, window_transition_position, window_transition_at)
      SELECT 'window_automatic', 'windows',
        format('Automatic mode for the %s window has an unknown outcome after a controller interruption', position), board_id,
        board_id, position, transition_at
      FROM recovered
      ON CONFLICT (window_transition_board_id, window_transition_position, window_transition_at)
        WHERE window_transition_board_id IS NOT NULL AND closed_at IS NULL DO NOTHING
    )
    SELECT count(*)::int AS count FROM recovered
  `, [activeBoards]);
  return result.rows[0]?.count ?? 0;
}

export async function supersedeDeferredWindowTransitions(
  database: Pick<pg.Pool, "query">, activeBoards: readonly string[] = [],
): Promise<number>
{
  const result = await database.query<{ count: number }>(`
    WITH changed AS (
      UPDATE window_automatic_transitions t SET status = 'superseded', updated_at = now()
      FROM window_settings ws, window_boards wb, boards b
      WHERE t.status = 'deferred' AND NOT (t.board_id = ANY($1::bigint[]))
        AND ws.board_id = t.board_id AND ws.position = t.position
        AND wb.board_id = t.board_id AND b.id = t.board_id
        AND (b.deleted_at IS NOT NULL OR NOT wb.return_to_automatic OR wb.zone_id IS DISTINCT FROM t.zone_id
          OR wb.updated_at > t.transition_at OR ws.updated_at IS DISTINCT FROM t.created_at
          OR NOT ws.automatic_open OR NOT ws.automatic_close)
      RETURNING t.board_id, t.position, t.transition_at
    ), closed AS (
      UPDATE alerts a SET closed_at = now(), closing_reason = 'superseded'
      FROM changed c WHERE a.window_transition_board_id = c.board_id
        AND a.window_transition_position = c.position AND a.window_transition_at = c.transition_at
        AND a.closed_at IS NULL
    )
    SELECT count(*)::int AS count FROM changed
  `, [activeBoards]);
  return result.rows[0]?.count ?? 0;
}

export function latestTemperatureTransition(
  schedule: Pick<Temperatures[number], "dayStart" | "nightStart">, observedAt: Date, now: Date,
): Date | null
{
  if(!Number.isFinite(observedAt.getTime()) || !Number.isFinite(now.getTime()) ||
    ![schedule.dayStart, schedule.nightStart].every((minute) => Number.isInteger(minute) && minute >= 0 && minute < 1440))
    throw new Error("Invalid temperature transition input");
  let latest: Date | null = null;
  for(const daysAgo of [0, 1])
  {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo);
    for(const minute of [schedule.dayStart, schedule.nightStart])
    {
      const transition = new Date(day.getFullYear(), day.getMonth(), day.getDate(), Math.floor(minute / 60), minute % 60);
      if(transition.getFullYear() !== day.getFullYear() || transition.getMonth() !== day.getMonth() ||
        transition.getDate() !== day.getDate() || transition.getHours() * 60 + transition.getMinutes() !== minute)
        continue;
      if(transition <= now && transition >= observedAt && (!latest || transition > latest)) latest = transition;
    }
  }
  return latest;
}

export async function liveTemperatureSchedule(
  database: Pick<pg.Pool, "query">, board: LiveBoard,
): Promise<LiveTemperatureSchedule | null>
{
  if(!board.boardId || !board.scheduleGeneration || board.status !== "connected" ||
    board.initialization !== "initialized" || board.maintenanceDisabled) return null;
  const rows = (await database.query<{ observed_at: Date; current_temperatures: unknown }>(`
    SELECT min(o.observed_at) AS observed_at, o.current_temperatures
    FROM parser_schedule_observations o JOIN boards b ON b.id = o.board_id
    WHERE o.board_id = $1::bigint AND o.generation = $2::uuid AND b.name = $3
      AND b.board_type = 'environment' AND b.enabled AND NOT b.maintenance_disabled AND b.deleted_at IS NULL
    GROUP BY o.current_temperatures
  `, [board.boardId, board.scheduleGeneration, board.device])).rows;
  if(rows.length === 0) return null;
  if(rows.length !== 1) throw new Error("Conflicting snapshots for live schedule generation");
  const row = rows[0];
  if(!row) throw new Error("Missing live temperature schedule snapshot");
  const observation: unknown = { boardId: board.boardId, generation: board.scheduleGeneration,
    temperatures: [], currentTemperatures: row.current_temperatures };
  if(!validTemperatureScheduleObservation(observation) || !observation.currentTemperatures ||
    !(row.observed_at instanceof Date) || !Number.isFinite(row.observed_at.getTime()))
    throw new Error("Invalid live temperature schedule snapshot");
  return { board: board.device, boardId: board.boardId, generation: board.scheduleGeneration,
    observedAt: row.observed_at, temperatures: observation.currentTemperatures };
}
