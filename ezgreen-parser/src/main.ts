import { Collector } from "./collector.js";
import { createPool, pgSettingsFromEnv } from "./db/pg.js";
import { NotificationClient } from "./notifications/client.js";
import { EventProcessor } from "./notifications/eventProcessor.js";
import { ConsoleSink } from "./sinks/consoleSink.js";
import { PgSink } from "./sinks/pgSink.js";
import { SunTimesUpdater, sunTimesSettingsFromEnv } from "./sun/sunTimes.js";
import { simulatorEnabledFromEnv } from "./serial/simulatorTransport.js";

const DEFAULT_NOTIFICATION_URL = "http://127.0.0.1:8781/internal/parser/events";

function loadEnv(): void
{
  try
  {
    process.loadEnvFile(".env");
  }
  catch(error)
  {
    if(!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}

function createSunTimesUpdater(pool: ReturnType<typeof createPool> | null): SunTimesUpdater | null
{
  const settings = sunTimesSettingsFromEnv();

  if(!settings)
  {
    console.warn("[main] LATITUDE/LONGITUDE not set; sun times are not being fetched");

    return null;
  }

  if(!pool)
  {
    console.warn("[main] no database; sun times are not being fetched");

    return null;
  }

  return new SunTimesUpdater(pool, settings);
}

async function main(): Promise<void>
{
  loadEnv();

  const discoveryIntervalMs = Number(process.env.DISCOVERY_INTERVAL_MS) || undefined;
  const collector = new Collector({ discoveryIntervalMs, simulatorEnabled: simulatorEnabledFromEnv() });

  const settings = pgSettingsFromEnv();
  const pool = settings ? createPool(settings) : null;
  const database = pool ? new PgSink(pool) : null;
  const notifications = new NotificationClient(process.env.CONTROLLER_NOTIFICATION_URL ?? DEFAULT_NOTIFICATION_URL);
  const processor = new EventProcessor(database, notifications, process.env.LOG_READINGS === "1" ? new ConsoleSink() : undefined);
  const sunTimes = createSunTimesUpdater(pool);
  let probing = false;
  let probeTimer: NodeJS.Timeout | null = null;

  const probeDatabase = (): void => {
    if(!pool || probing) return;
    probing = true;
    void pool.query("SELECT 1").then(() => processor.databaseLink(true)).catch((error: unknown) => {
      processor.databaseLink(false);
      console.error("[pg] connection check failed:", error instanceof Error ? error.message : error);
    }).finally(() => { probing = false; });
  };

  if(pool)
  {
    probeDatabase();
    probeTimer = setInterval(probeDatabase, 10000);
  }
  else
  {
    console.error("[main] PGHOST not set; readings cannot be stored");
    processor.databaseLink(false);
  }

  const reportFailure = (error: unknown): void => {
    console.error("[main] event processing failed:", error instanceof Error ? error.message : error);
  };
  collector.on("reading", (record) => { void processor.reading(record).catch(reportFailure); });
  collector.on("unparsed", (record) => { void processor.unparsed(record).catch(reportFailure); });
  collector.on("connection", (record) => { void processor.connection(record).catch(reportFailure); });
  collector.on("status", (event) => processor.boardStatus(event));
  collector.on("deviceError", (event) => processor.deviceError(event));

  let stopping = false;

  const shutdown = async (signal: string): Promise<void> => {
    if(stopping) return;

    stopping = true;
    console.info(`[main] ${signal} received, closing ports`);

    if(probeTimer) clearInterval(probeTimer);
    sunTimes?.stop();
    await collector.stop();
    await database?.close();

    process.exit(0);
  };

  const requestShutdown = (signal: string): void => {
    void shutdown(signal).catch((error: unknown) => {
      console.error("[main] shutdown failed:", error);
      process.exitCode = 1;
    });
  };
  process.on("SIGINT", () => requestShutdown("SIGINT"));
  process.on("SIGTERM", () => requestShutdown("SIGTERM"));

  await collector.start();
  console.info("[main] collector started");

  // Not awaited: the initial fill can take a while and must not delay the serial readers.
  if(sunTimes) void sunTimes.start();
}

main().catch((err) => {
  console.error("[main] fatal:", err);
  process.exit(1);
});
