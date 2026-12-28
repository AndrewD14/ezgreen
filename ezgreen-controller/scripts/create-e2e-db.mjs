import pg from "pg";
import { databaseSettings, loadEnv, quoteIdentifier, testDatabaseName } from "./database.mjs";

async function main()
{
  loadEnv();
  const settings = databaseSettings();
  const name = testDatabaseName();
  const adminUser = process.env.E2E_ADMIN_USER;
  const adminPassword = process.env.E2E_ADMIN_PASSWORD;

  if(Boolean(adminUser) !== Boolean(adminPassword))
  {
    throw new Error("Set both E2E_ADMIN_USER and E2E_ADMIN_PASSWORD, or neither");
  }

  const client = new pg.Client({
    ...settings,
    database: "postgres",
    user: adminUser || settings.user,
    password: adminPassword || settings.password,
  });

  await client.connect();
  try
  {
    const result = await client.query("SELECT 1 FROM pg_database WHERE datname = $1", [name]);

    if(result.rowCount)
    {
      console.info(`Test database ${name} already exists; no changes made`);
      return;
    }

    await client.query(`CREATE DATABASE ${quoteIdentifier(name)} OWNER ${quoteIdentifier(settings.user)}`);
    console.info(`Created test database ${name} owned by the configured parser user`);
  }
  finally
  {
    await client.end();
  }
}

main().catch((error) => {
  console.error("Test database creation failed:", error.message);
  process.exitCode = 1;
});
