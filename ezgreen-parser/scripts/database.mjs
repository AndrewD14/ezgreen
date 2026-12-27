import pg from "pg";

export function loadEnv()
{
  try
  {
    process.loadEnvFile(".env");
  }
  catch(error)
  {
    if(error.code !== "ENOENT") throw error;
  }
}

export function databaseSettings(env = process.env)
{
  const missing = ["PGHOST", "PGDB", "PGUSER", "PGPASS"].filter((name) => !env[name]);

  if(missing.length) throw new Error(`Missing database settings: ${missing.join(", ")}`);

  const port = env.PGPORT === undefined || env.PGPORT === "" ? 5432 : Number(env.PGPORT);

  if(!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PGPORT must be an integer from 1 to 65535");

  return {
    host: env.PGHOST,
    port,
    database: env.PGDB,
    user: env.PGUSER,
    password: env.PGPASS,
  };
}

export function testDatabaseName(env = process.env)
{
  const name = env.E2E_DB_NAME ?? "ezgreen_e2e";

  if(name.length > 63 || !/^[a-z][a-z0-9_]*_e2e$/.test(name))
  {
    throw new Error("E2E_DB_NAME must be a lowercase PostgreSQL identifier ending in _e2e (maximum 63 characters)");
  }

  if(name === env.PGDB) throw new Error("E2E_DB_NAME must differ from PGDB");

  return name;
}

export function quoteIdentifier(value)
{
  return pg.escapeIdentifier(value);
}
