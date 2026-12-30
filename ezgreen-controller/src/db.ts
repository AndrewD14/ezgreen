import pg from "pg";
import type { ControllerConfig } from "./config.ts";

export function createPool(settings: ControllerConfig["database"], max = 4, statementTimeoutMs?: number): pg.Pool
{
  const pool = new pg.Pool({
    ...settings,
    max,
    connectionTimeoutMillis: 2000,
    options: statementTimeoutMs ? `-c statement_timeout=${statementTimeoutMs}` : undefined,
  });
  pool.on("error", (error) => console.error("[database] idle connection error:", error.message));
  return pool;
}

export type DatabaseClient = pg.Pool | pg.PoolClient;

export async function queryRows<Row extends pg.QueryResultRow>(
  client: DatabaseClient,
  text: string,
  values?: readonly unknown[],
): Promise<Row[]>
{
  const result = await client.query<Row>(text, values ? [...values] : undefined);
  return result.rows;
}

export async function queryOne<Row extends pg.QueryResultRow>(
  client: DatabaseClient,
  text: string,
  values?: readonly unknown[],
): Promise<Row | null>
{
  const rows = await queryRows<Row>(client, text, values);
  return rows[0] ?? null;
}

export async function inTransaction<T>(
  pool: pg.Pool,
  work: (client: pg.PoolClient) => Promise<T>,
): Promise<T>
{
  const client = await pool.connect();
  try
  {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  }
  catch(error)
  {
    try { await client.query("ROLLBACK"); }
    catch {}
    throw error;
  }
  finally
  {
    client.release();
  }
}

function identifier(value: string, name: string): string
{
  if(!/^[a-z][a-z0-9_]*$/.test(value))
    throw new Error(`Invalid ${name}`);
  return `"${value}"`;
}

export async function softDeleteRow(
  client: DatabaseClient,
  table: string,
  id: string,
  idColumn = "id",
): Promise<boolean>
{
  const tableName = identifier(table, "database table");
  const columnName = identifier(idColumn, "database column");
  const result = await client.query(
    `UPDATE ${tableName} SET deleted_at = now() WHERE ${columnName} = $1::bigint AND deleted_at IS NULL`,
    [id],
  );
  return result.rowCount === 1;
}

export async function restoreRow(
  client: DatabaseClient,
  table: string,
  id: string,
  idColumn = "id",
): Promise<boolean>
{
  const tableName = identifier(table, "database table");
  const columnName = identifier(idColumn, "database column");
  const result = await client.query(
    `UPDATE ${tableName} SET deleted_at = NULL WHERE ${columnName} = $1::bigint AND deleted_at IS NOT NULL`,
    [id],
  );
  return result.rowCount === 1;
}
