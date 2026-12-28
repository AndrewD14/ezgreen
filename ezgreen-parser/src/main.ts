import { randomUUID } from "node:crypto";
import { Collector } from "./collector.js";
import { createPool, pgSettingsFromEnv } from "./db/pg.js";
import { loadBoardRegistry } from "./db/boardRegistry.js";
import { NotificationClient } from "./notifications/client.js";
import { EventProcessor } from "./notifications/eventProcessor.js";
import { ConsoleSink } from "./sinks/consoleSink.js";
import { PgSink } from "./sinks/pgSink.js";
import { SunTimesUpdater, sunTimesSettingsFromEnv } from "./sun/sunTimes.js";
import { simulatorEnabledFromEnv } from "./serial/simulatorTransport.js";
import { RecoveryJournal } from "./recovery/journal.js";
import { RecoveryQueue } from "./recovery/queue.js";
import type { RecoveryEvent } from "./recovery/record.js";
import { createDiagnosticsServer, diagnosticsSettingsFromEnv } from "./diagnostics/server.js";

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

  const diagnosticsSettings = diagnosticsSettingsFromEnv(process.env);
  const discoveryIntervalMs = Number(process.env.DISCOVERY_INTERVAL_MS) || undefined;
  const settings = pgSettingsFromEnv();
  const pool = settings ? createPool(settings) : null;
  const collector = new Collector({
    discoveryIntervalMs,
    simulatorEnabled: simulatorEnabledFromEnv(),
    loadConfigs: pool ? async () => (await loadBoardRegistry(pool)).map((board) => ({
      name: board.name,
      boardId: board.id,
      boardType: board.type,
      port: board.portPath,
      baudRate: board.baudRate,
      enabled: board.enabled,
      maintenanceDisabled: board.maintenanceDisabled,
    })) : undefined,
  });

  const notifications = new NotificationClient(
    process.env.CONTROLLER_NOTIFICATION_URL ?? DEFAULT_NOTIFICATION_URL, process.env.PARSER_NOTIFICATION_SECRET,
  );
  const database = pool ? new PgSink(pool) : null;
  const processor = new EventProcessor(database, notifications, process.env.LOG_READINGS === "1" ? new ConsoleSink() : undefined);
  const recoveryPath = process.env.PARSER_RECOVERY_DIR;
  const recovery = recoveryPath ? new RecoveryQueue(
    await RecoveryJournal.open(recoveryPath),
    (event) => {
      switch(event.type)
      {
        case "reading": return processor.reading(event.record, event.id);
        case "unparsed": return processor.unparsed(event.record, event.id);
        case "connection": return processor.connection(event.record, event.id);
      }
    },
    (error) => {
      console.error("[recovery] storage or replay failed:", error instanceof Error ? error.message : error);
      notifications.send({
        type: "alert", source: "database", board: "recovery", kind: "recovery", key: "storage",
        message: "Recovery storage or replay failed; intervention may be required", at: new Date().toISOString(),
      });
    },
  ) : null;
  if(!recovery) console.error("[main] PARSER_RECOVERY_DIR not set; failed database writes will be lost");
  recovery?.retry();
  const sunTimes = createSunTimesUpdater(pool);
  let probing = false;
  let probeTimer: NodeJS.Timeout | null = null;

  const probeDatabase = (): void => {
    if(!pool || probing) return;
    probing = true;
    void pool.query("SELECT 1").then(() => {
      processor.databaseLink(true);
      recovery?.retry();
    }).catch((error: unknown) => {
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
  const stage = (event: RecoveryEvent): void => { void recovery?.stage(event).catch(reportFailure); };
  collector.on("reading", (record) => {
    if(record.message.kind === "acknowledged" || record.message.kind === "configurationRequested") return;
    if(recovery) stage({ id: randomUUID(), type: "reading", record });
    else void processor.reading(record).catch(reportFailure);
  });
  collector.on("unparsed", (record) => {
    if(recovery) stage({ id: randomUUID(), type: "unparsed", record });
    else void processor.unparsed(record).catch(reportFailure);
  });
  collector.on("connection", (record) => {
    if(recovery) stage({ id: randomUUID(), type: "connection", record });
    else void processor.connection(record).catch(reportFailure);
  });
  collector.on("status", (event) => processor.boardStatus(event));
  collector.on("deviceError", (event) => processor.deviceError(event));

  const diagnostics = diagnosticsSettings
    ? createDiagnosticsServer(diagnosticsSettings.secret, () => ({
      boards: collector.snapshot(), databaseState: processor.databaseLinkState,
    }), {
      test: (board, command) => collector.test(board, command),
      command: (board, command) => collector.command(board, command),
      maintenance: (board, disabled) => collector.maintenance(board, disabled),
    })
    : null;
  let stopping = false;

  const shutdown = async (signal: string): Promise<void> => {
    if(stopping) return;

    stopping = true;
    console.info(`[main] ${signal} received, closing ports`);

    if(probeTimer) clearInterval(probeTimer);
    sunTimes?.stop();
    if(diagnostics?.listening)
      await new Promise<void>((resolve, reject) => diagnostics.close((error) => error ? reject(error) : resolve()));
    await collector.stop();
    await recovery?.close();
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

  if(diagnostics && diagnosticsSettings)
  {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error): void => { reject(error); };
      diagnostics.once("error", onError);
      diagnostics.listen(diagnosticsSettings.port, "127.0.0.1", () => {
        diagnostics.off("error", onError);
        resolve();
      });
    });
    diagnostics.on("error", (error) => console.error("[diagnostics] server error:", error.message));
    console.info(`[diagnostics] listening on 127.0.0.1:${diagnosticsSettings.port}`);
  }
  await collector.start();
  console.info("[main] collector started");

  // Not awaited: the initial fill can take a while and must not delay the serial readers.
  if(sunTimes) void sunTimes.start();
}

main().catch((err) => {
  console.error("[main] fatal:", err);
  process.exit(1);
});
