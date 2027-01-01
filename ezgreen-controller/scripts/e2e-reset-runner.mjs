import { testDatabaseName } from "./database.mjs";
import { applyMigrations, lockMigrations } from "./migration-runner.mjs";

export async function resetE2eDatabase(client, name, applicationDatabase, seed)
{
  testDatabaseName({ E2E_DB_NAME: name, PGDB: applicationDatabase });
  const database = await client.query("SELECT current_database() AS name");

  if(database.rows[0].name !== name) throw new Error("Connected database does not match E2E_DB_NAME");
  await client.query("BEGIN");
  try
  {
    await lockMigrations(client);
    await client.query("DROP SCHEMA public CASCADE");
    await client.query("CREATE SCHEMA public");
    await applyMigrations(client);
    await client.query(seed);
    await client.query("COMMIT");
  }
  catch(error)
  {
    await client.query("ROLLBACK");
    throw error;
  }
}
