import { readFile } from "node:fs/promises";
import pg from "pg";
import { databaseSettings, loadEnv, testDatabaseName } from "./database.mjs";
import { resetE2eDatabase } from "./e2e-reset-runner.mjs";

async function main()
{
  loadEnv();
  const settings = databaseSettings();
  const name = testDatabaseName();
  const client = new pg.Client({ ...settings, database: name });
  const seed = await readFile(new URL("../sql/e2e-seed.sql", import.meta.url), "utf8");

  await client.connect();
  try
  {
    await resetE2eDatabase(client, name, settings.database, seed);
    console.info(`Reset and seeded test database ${name}`);
  }
  finally
  {
    await client.end();
  }
}

main().catch((error) => {
  console.error("Test database reset failed:", error.message);
  process.exitCode = 1;
});
