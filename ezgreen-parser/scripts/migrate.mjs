import { readdir, readFile } from "node:fs/promises";
import pg from "pg";
import { databaseSettings, loadEnv } from "./database.mjs";

const migrationDir = new URL("../sql/migrations/", import.meta.url);

async function main()
{
  loadEnv();
  const settings = databaseSettings();
  const files = (await readdir(migrationDir)).filter((name) => name.endsWith(".sql")).sort();
  const migrations = files.map((name) => {
    const match = /^(\d{3})_[a-z0-9_]+\.sql$/.exec(name);

    if(!match) throw new Error(`Invalid migration filename: ${name}`);

    return { version: match[1], name };
  });

  if(!migrations.length) throw new Error("No database migrations found");
  if(new Set(migrations.map((migration) => migration.version)).size !== migrations.length)
  {
    throw new Error("Duplicate migration version");
  }

  const client = new pg.Client(settings);

  await client.connect();

  try
  {
    await client.query("BEGIN");
    try
    {
      await client.query("SELECT pg_advisory_xact_lock(396170042)");
      await client.query("SET LOCAL search_path TO public");
      await client.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )`);
      const applied = await client.query("SELECT version, filename FROM schema_migrations ORDER BY version");
      const known = new Map(migrations.map((migration) => [migration.version, migration.name]));

      for(const row of applied.rows)
      {
        if(known.get(row.version) !== row.filename) throw new Error(`Applied migration ${row.version} is missing or renamed`);
      }

      const appliedVersions = new Set(applied.rows.map((row) => row.version));
      const completed = [];
      let skipped = false;

      for(const migration of migrations)
      {
        if(appliedVersions.has(migration.version))
        {
          if(skipped) throw new Error(`Migration ${migration.name} was applied out of order`);
          continue;
        }

        skipped = true;
        const sql = await readFile(new URL(migration.name, migrationDir), "utf8");

        await client.query(sql);
        await client.query("INSERT INTO schema_migrations (version, filename) VALUES ($1, $2)", [migration.version, migration.name]);
        completed.push(migration.name);
      }

      await client.query("COMMIT");
      for(const name of completed) console.info(`Applied ${name}`);
      console.info("Database migrations complete");
    }
    catch(error)
    {
      await client.query("ROLLBACK");
      throw error;
    }
  }
  finally
  {
    await client.end();
  }
}

main().catch((error) => {
  console.error("Database migration failed:", error.message);
  process.exitCode = 1;
});
