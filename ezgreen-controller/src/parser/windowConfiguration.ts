import type pg from "pg";
import { formatCommand } from "ezgreen-parser/protocol";

type Position = "front" | "side" | "top";
const positions: Record<Position, "f" | "s" | "t"> = { front: "f", side: "s", top: "t" };

export interface WindowConfiguration
{
  commands: string[];
}

/** Plans saved window settings without sending them to a board. */
export async function loadWindowConfiguration(pool: pg.Pool, boardId: string): Promise<WindowConfiguration>
{
  if(!/^[1-9]\d*$/.test(boardId)) throw new Error("Invalid board ID");
  const client = await pool.connect();
  let transaction = false;
  let discard = false;
  try
  {
    await client.query("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    transaction = true;
    const board = (await client.query<{
      board_type: string; enabled: boolean; maintenance_disabled: boolean; deleted_at: Date | null;
      zoneId: string | null; zone_deleted_at: Date | null; configured: boolean;
    }>(`
      SELECT b.board_type, b.enabled, b.maintenance_disabled, b.deleted_at,
        z.id::text AS "zoneId", z.deleted_at AS zone_deleted_at, wb.board_id IS NOT NULL AS configured
      FROM boards b LEFT JOIN window_boards wb ON wb.board_id = b.id
      LEFT JOIN zones z ON z.id = wb.zone_id WHERE b.id = $1
    `, [boardId])).rows[0];
    if(!board || board.board_type !== "window" || !board.enabled || board.maintenance_disabled || board.deleted_at)
      throw new Error(`Window board ${boardId} is unavailable`);
    if(!board.configured) throw new Error(`Window board ${boardId} has no saved configuration`);
    const settings = await client.query<{
      position: Position; automatic_open: boolean; automatic_close: boolean;
      open_temperature: number | null; close_temperature: number | null;
    }>(`
      SELECT position, automatic_open, automatic_close, open_temperature, close_temperature
      FROM window_settings WHERE board_id = $1
      ORDER BY CASE position WHEN 'front' THEN 1 WHEN 'side' THEN 2 ELSE 3 END
    `, [boardId]);
    if(board.zoneId === null || board.zone_deleted_at)
      throw new Error("No active zone is assigned to this window board");
    const zoneId = Number(board.zoneId);
    if(!/^[1-9]\d*$/.test(board.zoneId) || !Number.isSafeInteger(zoneId))
      throw new Error("Assigned zone ID cannot be represented by the serial protocol");
    if(settings.rows.length === 0) throw new Error("No window settings are configured");
    const plan: WindowConfiguration = { commands: [formatCommand("window.zone", zoneId)] };
    for(const setting of settings.rows)
    {
      const position = positions[setting.position];
      if(setting.open_temperature === null || setting.close_temperature === null)
        throw new Error(`Missing open or close temperature for ${setting.position} window`);
      else if(!Number.isFinite(setting.open_temperature) || !Number.isFinite(setting.close_temperature) ||
        setting.open_temperature <= setting.close_temperature)
        throw new Error(`Invalid temperatures for ${setting.position} window`);
      else plan.commands.push(formatCommand("window.temperatures", position, setting.open_temperature, setting.close_temperature));
    }
    for(const setting of settings.rows)
    {
      const position = positions[setting.position];
      plan.commands.push(formatCommand("window.automatic", position, "o", setting.automatic_open));
      plan.commands.push(formatCommand("window.automatic", position, "c", setting.automatic_close));
    }
    await client.query("COMMIT");
    transaction = false;
    return plan;
  }
  finally
  {
    if(transaction)
    {
      try { await client.query("ROLLBACK"); }
      catch(error)
      {
        discard = true;
        console.error("[window configuration] rollback failed:", error);
      }
    }
    client.release(discard);
  }
}
