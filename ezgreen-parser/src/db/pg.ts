import pg from "pg";

export interface PgSettings
{
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
}

/** Reads PGHOST/PGPORT/PGDB/PGUSER/PGPASS; returns null when PGHOST is unset. */
export function pgSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): PgSettings | null
{
  if(!env.PGHOST) return null;

  const missing = ["PGDB", "PGUSER", "PGPASS"].filter((name) => !env[name]);

  if(missing.length > 0) throw new Error(`PGHOST is set but ${missing.join(", ")} missing`);

  return {
    host: env.PGHOST,
    port: Number(env.PGPORT) || 5432,
    database: env.PGDB!,
    user: env.PGUSER!,
    password: env.PGPASS!,
  };
}

export function createPool(settings: PgSettings): pg.Pool
{
  const pool = new pg.Pool({ ...settings, max: 4, connectionTimeoutMillis: 2000 });

  pool.on("error", (err) => {
    console.error("[pg] pool error:", err.message);
  });

  return pool;
}
