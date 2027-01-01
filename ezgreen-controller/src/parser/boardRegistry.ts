import type pg from "pg";
import type { BoardType } from "ezgreen-parser/protocol";

export interface RegisteredBoard
{
  id: string;
  name: string;
  type: BoardType;
  portPath: string;
  baudRate: number;
  enabled: boolean;
  maintenanceDisabled: boolean;
}

/** Returns the current registry, including disabled boards but excluding soft-deleted boards. */
export async function loadBoardRegistry(pool: pg.Pool): Promise<RegisteredBoard[]>
{
  const result = await pool.query<RegisteredBoard>(`
    SELECT id::text, name, board_type AS type, port_path AS "portPath", baud_rate AS "baudRate",
           enabled, maintenance_disabled AS "maintenanceDisabled"
    FROM boards WHERE deleted_at IS NULL ORDER BY id
  `);

  return result.rows;
}
