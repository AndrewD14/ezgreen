import { configFromEnv, loadEnv } from "./config.ts";
import { createPool } from "./db.ts";
import { createServer } from "./server.ts";
import { ConnectionAlertMonitor } from "./connectionAlerts.ts";
import { BoardErrorMonitor, InvalidBoardErrorReport } from "./boardErrorReconciliation.ts";
import { ConfigurationAlertMonitor } from "./configurationAlerts.ts";
import { SunTimesUpdater, sunTimesSettingsFromEnv } from "./sun/sunTimes.ts";
import { BoardConfigurationCache } from "./parser/configurationCache.ts";
import { stat } from "node:fs/promises";
import { RecoveryJournal } from "ezgreen-parser/events";
import { WindowAutomaticMonitor } from "./windowAutomatic.ts";
import { DataRetentionTask } from "./dataRetention.ts";

async function main(): Promise<void>
{
  loadEnv();
  const config = configFromEnv();
  let recoveryJournal: RecoveryJournal | null = null;
  if(config.recoveryDirectory)
  {
    if(process.platform !== "linux") throw new Error("Controller recovery storage requires Linux");
    const directory = await stat(config.recoveryDirectory);
    if(!directory.isDirectory() || (directory.mode & 0o077) !== 0 || directory.uid !== process.getuid?.())
      throw new Error("CONTROLLER_RECOVERY_DIR must be a private directory owned by the Controller service user");
    recoveryJournal = await RecoveryJournal.open(config.recoveryDirectory);
  }
  const sunTimesSettings = sunTimesSettingsFromEnv();
  const pool = createPool(config.database);
  const historyPool = createPool(config.database, 7);
  const subscriptionPool = createPool(config.database, 4, 2000);
  const configurationCache = new BoardConfigurationCache(pool, sunTimesSettings, (board, error) => {
    console.error(`[configuration] ${board}:`, error instanceof Error ? error.message : error);
  }, config.wateringEnabled);
  try { await configurationCache.warm(); }
  catch(error)
  {
    console.error("[configuration] cache warm failed:", error instanceof Error ? error.message : error);
  }
  const app = await createServer(pool, config.websiteSecret, historyPool,
    config.parserApiSecret ? { url: config.parserUrl, secret: config.parserApiSecret } : null,
    config.parserNotificationSecret, subscriptionPool, configurationCache, recoveryJournal, sunTimesSettings,
    Boolean(config.parserApiSecret));
  if(!recoveryJournal) app.log.warn("Controller-owned parser event recovery is disabled");
  const sunTimes = sunTimesSettings ? new SunTimesUpdater(pool, sunTimesSettings) : null;
  if(sunTimes) app.addHook("onClose", async () => { await sunTimes.stop(); });
  else app.log.warn("Sun-time fetching is disabled because LATITUDE and LONGITUDE are not configured");
  const connectionAlerts = config.parserApiSecret
    ? new ConnectionAlertMonitor(pool, app.topicHub, { url: config.parserUrl, secret: config.parserApiSecret },
      (error) => app.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Connection alert reconciliation failed"))
    : null;
  if(connectionAlerts) app.addHook("onClose", async () => { await connectionAlerts.close(); });
  else app.log.warn("Connection alert reconciliation is disabled because parser diagnostics are not configured");
  const boardErrors = new BoardErrorMonitor(pool, app.topicHub,
    (error) => app.log.error({
      code: error instanceof Error ? error.name : "UNKNOWN",
      ...(error instanceof InvalidBoardErrorReport ? { errorId: error.errorId } : {}),
    }, "Board-error reconciliation failed"));
  app.addHook("onClose", async () => { await boardErrors.close(); });
  const configurationAlerts = new ConfigurationAlertMonitor(pool, app.topicHub,
    (error) => app.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Configuration alert reconciliation failed"));
  app.addHook("onClose", async () => { await configurationAlerts.close(); });
  const windowAutomatic = config.parserApiSecret
    ? new WindowAutomaticMonitor(pool, configurationCache, app.topicHub, { url: config.parserUrl, secret: config.parserApiSecret },
      (error) => app.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Automatic window scheduling failed"))
    : null;
  if(windowAutomatic) app.addHook("onClose", async () => { await windowAutomatic.close(); });
  else app.log.warn("Automatic window scheduling is disabled because parser diagnostics are not configured");
  const dataRetention = config.archiveDirectory
    ? new DataRetentionTask(pool, config.archiveDirectory,
      (error) => app.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Data retention failed"))
    : null;
  if(dataRetention) app.addHook("onClose", async () => { await dataRetention.close(); });
  else app.log.warn("Data retention is disabled because CONTROLLER_ARCHIVE_DIR is not configured");
  try
  {
    await app.listen({ host: config.host, port: config.port });
    connectionAlerts?.start();
    boardErrors.start();
    configurationAlerts.start();
    windowAutomatic?.start();
    dataRetention?.start();
    if(sunTimes) void sunTimes.start();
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
