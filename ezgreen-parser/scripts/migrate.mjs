import pg from "pg";
import { databaseSettings, loadEnv } from "./database.mjs";
import { applyMigrations, lockMigrations } from "./migration-runner.mjs";

async function main()
{
  loadEnv();
  const settings = databaseSettings();
  const client = new pg.Client(settings);

  await client.connect();

  try
  {
    await client.query("BEGIN");
    try
    {
      await lockMigrations(client);
      const completed = await applyMigrations(client);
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
