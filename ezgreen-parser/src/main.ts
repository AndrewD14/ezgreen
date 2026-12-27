import type pg from "pg";
import { Collector } from "./collector.js";
import { createPool, pgSettingsFromEnv } from "./db/pg.js";
import { ConsoleSink } from "./sinks/consoleSink.js";
import { dispatchToSinks } from "./sinks/dispatch.js";
import { PgSink } from "./sinks/pgSink.js";
import type { ReadingSink } from "./sinks/sink.js";
import { WsSink } from "./sinks/wsSink.js";
import { SunTimesUpdater, sunTimesSettingsFromEnv } from "./sun/sunTimes.js";
import { simulatorEnabledFromEnv } from "./serial/simulatorTransport.js";

const DEFAULT_WS_PORT = 8765;

function loadEnv(): void
{
  try
  {
    process.loadEnvFile(".env");
  }
  catch
  {
    // No .env; rely on the process environment (systemd EnvironmentFile, etc.).
  }
}

async function connectPg(): Promise<pg.Pool | null>
{
  const settings = pgSettingsFromEnv();

  if(!settings)
  {
    console.warn("[main] PGHOST not set; readings are not being stored");

    return null;
  }

  const pool = createPool(settings);

  await pool.query("SELECT 1");
  console.info(`[pg] connected to ${settings.user}@${settings.host}:${settings.port}/${settings.database}`);

  return pool;
}

function createSunTimesUpdater(pool: pg.Pool | null): SunTimesUpdater | null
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

  // Order matters: the row must be in Postgres before the WS invalidate tells the site to re-read.
  const sinks: ReadingSink[] = [];
  const pool = await connectPg();

  if(pool) sinks.push(new PgSink(pool));

  const sunTimes = createSunTimesUpdater(pool);

  const wsSink = new WsSink(collector, { port: Number(process.env.WS_PORT) || DEFAULT_WS_PORT, host: process.env.WS_HOST });

  if(pool) sinks.push(wsSink);

  if(process.env.LOG_READINGS === "1") sinks.push(new ConsoleSink());

  const dispatch = (write: (sink: ReadingSink) => Promise<void | boolean> | void | boolean): void => {
    void dispatchToSinks(sinks, write).catch((err) => {
      console.error("[main] event dispatch failed:", err instanceof Error ? err.message : err);
    });
  };

  collector.on("reading", (record) => {
    if(record.message.kind !== "ready") dispatch((sink) => sink.reading(record));
  });
  collector.on("unparsed", (record) => dispatch((sink) => sink.unparsed(record)));
  collector.on("connection", (record) => dispatch((sink) => sink.connection(record)));
  collector.on("deviceError", ({ device, path, error }) => {
    console.error(`[${device}] ${path}: ${error.message}`);
  });

  let stopping = false;

  const shutdown = async (signal: string): Promise<void> => {
    if(stopping) return;

    stopping = true;
    console.info(`[main] ${signal} received, closing ports`);

    sunTimes?.stop();
    await collector.stop();
    await Promise.allSettled(sinks.map((sink) => sink.close()));
    if(!pool) await wsSink.close();

    process.exit(0);
  };

  process.on("SIGINT", () => void shutdown("SIGINT"));
  process.on("SIGTERM", () => void shutdown("SIGTERM"));

  await collector.start();
  console.info("[main] collector started");

  // Not awaited: the initial fill can take a while and must not delay the serial readers.
  if(sunTimes) void sunTimes.start();
}

main().catch((err) => {
  console.error("[main] fatal:", err);
  process.exit(1);
});
