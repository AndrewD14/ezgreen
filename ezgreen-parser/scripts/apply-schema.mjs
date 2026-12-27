// Applies sql/schema.sql to the database named in .env:  npm run db:schema

import { readFile } from "node:fs/promises";
import pg from "pg";

try
{
  process.loadEnvFile(".env");
}
catch
{
  // No .env; rely on the process environment.
}

const { PGHOST, PGPORT, PGDB, PGUSER, PGPASS } = process.env;

if(!PGHOST || !PGDB || !PGUSER || !PGPASS)
{
  console.error("PGHOST, PGDB, PGUSER and PGPASS must be set (see .env.example)");
  process.exit(1);
}

const sql = await readFile(new URL("../sql/schema.sql", import.meta.url), "utf8");
const client = new pg.Client({ host: PGHOST, port: Number(PGPORT) || 5432, database: PGDB, user: PGUSER, password: PGPASS });

await client.connect();

try
{
  await client.query(sql);
  console.info(`schema applied to ${PGUSER}@${PGHOST}:${PGPORT ?? 5432}/${PGDB}`);
}
finally
{
  await client.end();
}
