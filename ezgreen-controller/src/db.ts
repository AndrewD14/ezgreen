import pg from "pg";
import type { ControllerConfig } from "./config.ts";

export function createPool(settings: ControllerConfig["database"], max = 4, statementTimeoutMs?: number): pg.Pool
{
  const pool = new pg.Pool({ ...settings, max, connectionTimeoutMillis: 2000, statement_timeout: statementTimeoutMs });
  pool.on("error", (error) => console.error("[database] idle connection error:", error.message));
  return pool;
}
