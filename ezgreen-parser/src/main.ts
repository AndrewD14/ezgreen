import { randomUUID } from "node:crypto";
import { Collector } from "./collector.js";
import { ParserControllerClient } from "./controller/client.js";
import { ControllerEventSink } from "./controller/eventSink.js";
import { NotificationClient } from "./notifications/client.js";
import { EventProcessor } from "./notifications/eventProcessor.js";
import { ConsoleSink } from "./sinks/consoleSink.js";
import { millisecondsUntilNextClockSync } from "./sun/dailyClockSync.js";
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

async function main(): Promise<void>
{
  loadEnv();

  const diagnosticsSettings = diagnosticsSettingsFromEnv(process.env);
  const discoveryIntervalMs = Number(process.env.DISCOVERY_INTERVAL_MS) || undefined;
  const controller = new ParserControllerClient(
    process.env.CONTROLLER_API_URL ?? "http://127.0.0.1:8781", process.env.PARSER_NOTIFICATION_SECRET,
  );
  const collector = new Collector({
    discoveryIntervalMs,
    simulatorEnabled: simulatorEnabledFromEnv(),
    clockSyncOnConnect: true,
    loadConfiguration: (boardId, boardType) => controller.configuration(boardId, boardType),
    loadDailySchedules: (boardId) => controller.dailySchedules(boardId),
    loadConfigs: async () => (await controller.boards()).map((board) => ({
      name: board.name,
      boardId: board.id,
      boardType: board.type,
      port: board.portPath,
      baudRate: board.baudRate,
      enabled: board.enabled,
      maintenanceDisabled: board.maintenanceDisabled,
    })),
  });

  const notifications = new NotificationClient(
    process.env.CONTROLLER_NOTIFICATION_URL ?? DEFAULT_NOTIFICATION_URL, process.env.PARSER_NOTIFICATION_SECRET,
  );
  const eventSink = new ControllerEventSink(controller);
  const processor = new EventProcessor(eventSink, notifications, process.env.LOG_READINGS === "1" ? new ConsoleSink() : undefined);
  const recoveryPath = process.env.PARSER_RECOVERY_DIR;
  const recovery = recoveryPath ? new RecoveryQueue(
    await RecoveryJournal.open(recoveryPath),
    (event) => {
      switch(event.type)
      {
        case "reading": return processor.reading(event.record, event.id);
        case "unparsed": return processor.unparsed(event.record, event.id);
        case "connection": return processor.connection(event.record, event.id);
        case "commandOutcome": return processor.commandOutcome(event.record, event.id);
        case "status": return processor.status(event.record, event.id);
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
  if(!recovery) console.error("[main] PARSER_RECOVERY_DIR not set; events not accepted by the Controller cannot be recovered");
  recovery?.retry();
  let dailyClockTimer: NodeJS.Timeout | null = null;
  const scheduleDailyClockSync = (): void => {
    dailyClockTimer = setTimeout(() => {
      void collector.syncClocks().then(() => collector.syncDailySchedules()).catch(reportFailure);
      scheduleDailyClockSync();
    }, millisecondsUntilNextClockSync(new Date()));
    dailyClockTimer.unref();
  };

  const reportFailure = (error: unknown): void => {
    console.error("[main] event processing failed:", error instanceof Error ? error.message : error);
  };
  const stage = (event: RecoveryEvent): void => { void recovery?.stage(event).catch(reportFailure); };
  collector.on("reading", (record) => {
    if(record.message.kind === "acknowledged" || record.message.kind === "configurationRequested" ||
      record.message.kind === "sensorTest") return;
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
  collector.on("commandOutcome", (record) => {
    if(recovery) stage({ id: randomUUID(), type: "commandOutcome", record });
    else void processor.commandOutcome(record).catch(reportFailure);
  });
  collector.on("status", (event) => processor.boardStatus(event));
  collector.on("deviceError", (event) => processor.deviceError(event));
  collector.on("dailyScheduleStatus", (event) => {
    const record = processor.dailyScheduleStatus(event);
    if(recovery) stage({ id: randomUUID(), type: "status", record });
    else void processor.status(record).catch(reportFailure);
  });
  collector.on("initializationIssue", (event) => processor.initializationIssue(event));
  collector.on("initializationStatus", (event) => {
    const record = processor.initializationStatus(event);
    if(recovery) stage({ id: randomUUID(), type: "status", record });
    else void processor.status(record).catch(reportFailure);
  });

  const diagnostics = diagnosticsSettings
    ? createDiagnosticsServer(diagnosticsSettings.secret, () => ({
      boards: collector.snapshot(), controllerState: processor.controllerLinkState,
    }), {
      test: (board, command, boardId, plantId) => collector.test(board, command, boardId, plantId),
      command: (board, command, boardId, zoneId, plantId) => collector.command(board, command, boardId, zoneId, plantId),
      schedule: (board, boardId, zoneId, command, day) => collector.setZoneSchedule(board, boardId, zoneId, command, day),
      clearError: (board, boardId, command, plantId, zone, zoneId) =>
        collector.clearBoardError(board, boardId, command, plantId, zone, zoneId),
      removePlant: (board, boardId, plant, plantId) => collector.removePlant(board, boardId, plant, plantId),
      addPlant: (board, boardId, plant, plantId, bus, expander, port, dry, wet, low, high, setup) =>
        collector.addPlant(board, boardId, plant, plantId, bus, expander, port, dry, wet, low, high, setup),
      watering: (board, boardId, plant, plantId, enabled, fingerprint) =>
        collector.setWatering(board, boardId, plant, plantId, enabled, fingerprint),
      maintenance: (board, disabled, boardId) => collector.maintenance(board, disabled, boardId),
      resync: (board, boardId) => collector.reinitialize(board, boardId),
      windowMode: (board, boardId, position, automatic, guard) => collector.windowMode(board, boardId, position, automatic, guard),
      windowMove: (board, boardId, position, action) => collector.windowMove(board, boardId, position, action),
    })
    : null;
  let stopping = false;

  const shutdown = async (signal: string): Promise<void> => {
    if(stopping) return;

    stopping = true;
    console.info(`[main] ${signal} received, closing ports`);

    if(dailyClockTimer) clearTimeout(dailyClockTimer);
    if(diagnostics?.listening)
      await new Promise<void>((resolve, reject) => diagnostics.close((error) => error ? reject(error) : resolve()));
    await collector.stop();
    await recovery?.close();
    await eventSink.close();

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
  scheduleDailyClockSync();
  console.info("[main] collector started");
}

main().catch((err) => {
  console.error("[main] fatal:", err);
  process.exit(1);
});
