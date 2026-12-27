import { configFromEnv, loadEnv } from "./config.ts";
import { createPool } from "./db.ts";
import { createServer } from "./server.ts";

async function main(): Promise<void>
{
  loadEnv();
  const config = configFromEnv();
  const pool = createPool(config.database);
  const historyPool = createPool(config.database, 7);
  const app = await createServer(pool, config.websiteSecret, historyPool,
    config.parserApiSecret ? { url: config.parserUrl, secret: config.parserApiSecret } : null,
    config.parserNotificationSecret);
  try
  {
    await app.listen({ host: config.host, port: config.port });
  }
  catch(error)
  {
    await app.close();
    throw error;
  }
  let stopping = false;
  const stop = (): void => {
    if(stopping) return;
    stopping = true;
    void app.close().catch((error: unknown) => {
      console.error("[controller] shutdown failed:", error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error("[controller] startup failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
