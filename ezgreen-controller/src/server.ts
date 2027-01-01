import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import fastify, { LogController } from "fastify";
import type { FastifyReply, FastifyRequest } from "fastify";
import websocket from "@fastify/websocket";
import type pg from "pg";
import { authorize, hasTrustedSecret, validDatabaseId } from "./authorization.ts";
import { databaseConnectionFailure, databaseErrorCode, databaseFailure } from "./errors.ts";
import { downloadHistory, parseRecentHistoryFilter } from "./history/download.ts";
import { readParserDiagnostics, type ParserSnapshot } from "./parserDiagnostics.ts";
import { ParserRequestError, requestParserTest, sendParserCommand, sendParserSchedule, clearParserBoardError,
  addParserPlant, removeParserPlant, setParserMaintenance, setParserWindowMode, moveParserWindow, setParserWatering, resyncParserBoard,
  type ParserTestResult, type PlantWateringSetup } from "./parserClient.ts";
import { TopicHub } from "./topics.ts";
import { BoardErrorNotStored, boardAlert, boardAlertTopics, NotificationConflict, parserOperationalAlert,
  storeBoardAlert, storeParserOperationalAlert } from "./parserBoardAlert.ts";
import { InitializationBoardNotFound, initializationNotification } from "./parserInitialization.ts";
import { DailyScheduleBoardNotFound, dailyScheduleNotification } from "./parserDailySchedule.ts";
import { reconcileConfigurationAlerts } from "./configurationAlerts.ts";
import { decodeRecoveryEvent, validMoistureCalibration, type RecoveryJournal } from "ezgreen-parser/events";
import { formatCommand, parseCommand, wateringConfigurationFingerprint } from "ezgreen-parser/protocol";
import { ParserEventStore } from "./parser/eventStore.ts";
import { checkReadingAlarms, lockAlarmReading, type AlarmReading } from "./parser/readingAlarms.ts";
import { publishParserEvent } from "./parser/eventNotifications.ts";
import { ParserEventProcessor } from "./parser/eventProcessor.ts";
import { ParserEventRecovery } from "./parser/eventRecovery.ts";
import { ParserPersistenceAlerts } from "./parser/persistenceAlerts.ts";
import { loadBoardRegistry } from "./parser/boardRegistry.ts";
import { PlantAssignmentChanged, savePlantMoistureRange } from "./parser/plantRange.ts";
import { parseZoneSettings, type ZoneSettingChange } from "./parser/zoneSettings.ts";
import { assignZoneDevice, parseNewZone, type NewZone } from "./parser/zoneManagement.ts";
import { planEnvironmentConfiguration } from "./parser/environmentHardware.ts";
import { deviceLocationAvailable, parseDeviceConfiguration, type DeviceConfiguration } from "./parser/deviceManagement.ts";
import {
  saveZoneSchedule, ZoneScheduleAssignmentChanged, ZoneScheduleProtocolIdInvalid, ZoneScheduleTimesRequired,
} from "./parser/zoneSchedule.ts";
import type { BoardConfigurationCache, BoardConfigurationSnapshot } from "./parser/configurationCache.ts";
import type { SunTimesSettings } from "./sun/sunTimes.ts";
import { environmentReadingChange, environmentReadingTopics, isEnvironmentReadingKind, isStateKind,
  plantMoistureChange, stateChange, storedEnvironmentReading, storedPlantMoisture, storedStateChange,
  storedWaterLevel, waterLevelChange } from "./parserReadingChange.ts";
import type { BoardErrorSource } from "./parserBoardAlert.ts";

declare module "fastify"
{
  interface FastifyInstance { topicHub: TopicHub }
}

interface OpenAlert
{
  id: string;
  kind: string;
  category: string | null;
  message: string;
  alarmId: string | null;
  boardId: string | null;
  deviceId: string | null;
  plantId: string | null;
  zoneId: string | null;
  measurement: "temperature" | "humidity" | "luminosity" | "moisture" | null;
  evaluationIssue: "moisture_calibration_unavailable" | null;
  readingValue: number | null;
  rangeLow: number | null;
  rangeHigh: number | null;
  openedAt: Date;
  acknowledgedAt: Date | null;
  boardError: BoardErrorSource | null;
}

interface AlertHistory extends OpenAlert
{
  closedAt: Date | null;
  closingReason: string | null;
  acknowledgedBy: string | null;
}

interface ZoneCurrentReading
{
  value: number;
  device: string;
  zone: number;
  receivedAt: string;
  deviceTime: string;
}

class ZoneManagementConflict extends Error {}

interface ZoneCurrentRow
{
  id: string;
  name: string;
  number: number;
  boardId: string | null;
  boardName: string | null;
  boardDisabled: boolean;
  sensorDisabled: boolean;
  luminositySensorDisabled: boolean;
  temperature: ZoneCurrentReading | null;
  humidity: ZoneCurrentReading | null;
  luminosity: ZoneCurrentReading | null;
}

interface PlantStoredMoisture
{
  value: number;
  moisturePercent: number | null;
  device: string;
  plantNumber: number | null;
  sensorId: string | null;
  wateringAttempt: number;
  deviceTime: string;
  receivedAt: string;
  calibrationDry: number | null;
  calibrationWet: number | null;
}

interface PlantCurrentRow
{
  id: string;
  name: string;
  imageUrl: string | null;
  boardId: string | null;
  boardName: string | null;
  recordedBoard: string;
  plantNumber: number;
  createdAt: Date;
  deletedAt: Date | null;
  moistureLow: number | null;
  moistureHigh: number | null;
  wateringEnabled: boolean;
  wateringSyncPending: boolean;
  potSize: number | null;
  plantType: number | null;
  legacySensorId: string | null;
  boardDisabled: boolean;
  connectionState: null;
  sensor: {
    id: string; name: string; boardId: string; enabled: boolean; serialBus: number | null;
    expanderBoard: number | null; port: number | null; hardwareUnassigned: boolean;
    calibrationLow: number | null; calibrationHigh: number | null;
  } | null;
  valve: { id: string; name: string; boardId: string | null; enabled: boolean } | null;
  pump: { id: string; name: string; boardId: string | null; enabled: boolean } | null;
  lastStoredMoisture: PlantStoredMoisture | null;
  error: { id: string; code: string; description: string; receivedAt: string } | null;
}

function plantReadingStatus(row: PlantCurrentRow, boards: ParserSnapshot["boards"] | null):
  { live: boolean | null; lastObservedAt: string | null; stale: boolean | null }
{
  const unavailable = { live: false, lastObservedAt: null, stale: null };
  const unknown = { live: null, lastObservedAt: null, stale: null };
  const reading = row.lastStoredMoisture;
  if(!reading) return unknown;
  if(row.boardDisabled || !row.sensor || !row.sensor.enabled || row.sensor.hardwareUnassigned) return unavailable;
  if(!boards) return unknown;
  const board = boards.find((candidate) => candidate.boardId === row.boardId && candidate.device === row.boardName);
  if(!board) return unknown;
  if(board.status !== "connected" || board.maintenanceDisabled ||
    board.initialization === "waiting" || board.initialization === "initializing" || board.initialization === "failed" ||
    board.outputStatus === "warning" || board.outputStatus === "alert") return unavailable;
  if(board.initialization !== "initialized" || board.outputStatus !== "normal" || !board.connectedAt) return unknown;
  const connectedAt = Date.parse(board.connectedAt);
  const storedAt = Date.parse(reading.receivedAt);
  if(!Number.isFinite(connectedAt) || !Number.isFinite(storedAt)) return unknown;
  if(reading.device !== board.device || reading.sensorId === null || reading.sensorId !== row.sensor?.id) return unavailable;
  const current = board.readings.find((item) => isRecord(item) && item.kind === "plantMoisture" && item.plantId === row.id);
  if(!isRecord(current) || !isRecord(current.message) || String(current.message.plant) !== row.sensor?.id ||
    typeof current.message.value !== "number" || !Number.isFinite(current.message.value) ||
    typeof current.receivedAt !== "string") return unavailable;
  const observedAt = Date.parse(current.receivedAt);
  if(!Number.isFinite(observedAt) || observedAt < connectedAt || observedAt < storedAt || observedAt > Date.now() ||
    Math.fround(current.message.value) !== Math.fround(reading.value)) return unknown;
  const calibration = current.moistureCalibration;
  if(reading.calibrationDry === null || reading.calibrationWet === null)
  {
    if(calibration !== undefined) return unknown;
  }
  else if(!isRecord(calibration) || typeof calibration.dry !== "number" || typeof calibration.wet !== "number" ||
    Math.fround(calibration.dry) !== Math.fround(reading.calibrationDry) ||
    Math.fround(calibration.wet) !== Math.fround(reading.calibrationWet)) return unknown;
  return { live: true, lastObservedAt: current.receivedAt, stale: Date.now() - observedAt > 86400000 };
}

function plantCurrentView(row: PlantCurrentRow, boards: ParserSnapshot["boards"] | null)
{
  const status = plantReadingStatus(row, boards);
  const reading = row.lastStoredMoisture;
  const freshness = status.lastObservedAt ?? reading?.receivedAt ?? null;
  const freshnessTime = freshness === null ? Number.NaN : Date.parse(freshness);
  const flags = {
    boardError: row.error !== null,
    noSensor: row.sensor === null && row.legacySensorId === null,
    sensorDisabled: row.sensor !== null && !row.sensor.enabled,
    noReading: reading === null,
    staleReading: reading !== null && Number.isFinite(freshnessTime) && Date.now() - freshnessTime > 86400000,
  };
  if(!reading) return { ...row, flags };
  const { calibrationDry: _dry, calibrationWet: _wet, ...visibleReading } = reading;
  const inRange = reading.moisturePercent === null || row.moistureLow === null || row.moistureHigh === null
    ? null : reading.moisturePercent >= row.moistureLow && reading.moisturePercent <= row.moistureHigh;
  return { ...row, flags, lastStoredMoisture: { ...visibleReading, ...status, inRange } };
}

function zoneReadingLive(
  row: ZoneCurrentRow, reading: ZoneCurrentReading | null,
  kind: "zoneTemperature" | "zoneHumidity" | "zoneLight", boards: ParserSnapshot["boards"] | null,
  sensorDisabled = row.sensorDisabled,
): boolean | null
{
  if(!reading) return null;
  if(row.boardDisabled || sensorDisabled) return false;
  if(!boards) return null;
  const board = boards.find((candidate) => candidate.boardId === row.boardId && candidate.device === row.boardName);
  if(!board) return null;
  if(board.status !== "connected" || board.maintenanceDisabled ||
    board.initialization === "waiting" || board.initialization === "initializing" || board.initialization === "failed" ||
    board.outputStatus === "warning" || board.outputStatus === "alert") return false;
  if(board.initialization !== "initialized" || board.outputStatus !== "normal" || !board.connectedAt) return null;
  const connectedAt = Date.parse(board.connectedAt);
  const storedAt = Date.parse(reading.receivedAt);
  if(!Number.isFinite(connectedAt) || !Number.isFinite(storedAt) || storedAt <= connectedAt ||
    reading.device !== board.device || reading.zone !== row.number) return false;
  const current = board.readings.find((item) => isRecord(item) && item.kind === kind && item.zoneId === row.id);
  if(!isRecord(current) || !isRecord(current.message) || current.message.zone !== row.number ||
    typeof current.message.value !== "number" || !Number.isFinite(current.message.value) ||
    typeof current.receivedAt !== "string") return false;
  const observedAt = Date.parse(current.receivedAt);
  if(!Number.isFinite(observedAt) || observedAt < storedAt ||
    Math.fround(current.message.value) !== Math.fround(reading.value)) return null;
  return true;
}

const alertColumns = `a.id, a.kind, a.category, a.message, a.alarm_id AS "alarmId",
  a.board_id AS "boardId", a.device_id AS "deviceId", a.plant_id AS "plantId",
  a.zone_id AS "zoneId", COALESCE(a.alarm_measurement, alarms.measurement) AS measurement, a.reading_value AS "readingValue",
  CASE WHEN a.kind = 'alarm' AND a.plant_id IS NOT NULL AND NOT a.moisture_verified
    THEN 'moisture_calibration_unavailable' END AS "evaluationIssue",
  a.range_low AS "rangeLow", a.range_high AS "rangeHigh",
  a.opened_at AS "openedAt", a.acknowledged_at AS "acknowledgedAt", a.parser_error_source AS "boardError"`;

const notificationCategories = ["plants", "temperature", "windows", "custom_alarms", "reading_errors"] as const;

function validUtcTimestamp(value: unknown): value is string
{
  if(typeof value !== "string" || value.startsWith("0000") ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(value)) return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.valueOf()) &&
    parsed.toISOString() === (value.length === 20 ? value.replace("Z", ".000Z") : value);
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface AvailableMoistureSensor
{
  boardId: string;
  board: string;
  bus: number;
  expander: number;
  port: number;
  dry: number;
  wet: number;
}

interface BoardMutationLock
{
  refresh: () => Promise<BoardConfigurationSnapshot>;
  invalidate: () => void;
}

async function withPlantBoardLocks<T>(
  cache: BoardConfigurationCache, boardIds: readonly (string | null)[],
  operation: (locks: ReadonlyMap<string, BoardMutationLock>) => Promise<T>,
): Promise<T>
{
  const ids = [...new Set(boardIds.filter((id): id is string => id !== null))].sort();
  const locks = new Map<string, BoardMutationLock>();
  const acquire = async (index: number): Promise<T> => {
    const board = ids[index];
    if(!board) return operation(locks);
    return cache.withBoardLock(board, async (refresh, invalidate) => {
      locks.set(board, { refresh, invalidate });
      return acquire(index + 1);
    });
  };
  return acquire(0);
}

async function lockAvailableMoistureSensor(
  client: pg.PoolClient, sensorId: string, boardId: string,
): Promise<AvailableMoistureSensor | null>
{
  const sensor = (await client.query<{
    boardId: string; board: string; bus: number | null; expander: number | null; port: number | null;
    dry: number | null; wet: number | null; assigned: string | null; enabled: boolean;
    boardAvailable: boolean; portConflict: boolean;
  }>(`
    SELECT d.board_id::text AS "boardId", b.name AS board, d.serial_bus AS bus, d.expander_board AS expander,
      d.port, d.calibration_low AS dry, d.calibration_high AS wet, d.assigned_plant_id::text AS assigned,
      d.enabled, (b.enabled AND NOT b.maintenance_disabled AND b.deleted_at IS NULL AND b.board_type = 'plant')
        AS "boardAvailable",
      EXISTS (SELECT 1 FROM devices other WHERE other.id <> d.id AND other.deleted_at IS NULL
        AND other.board_id = d.board_id AND other.device_type IN ('moisture_sensor', 'water_level_sensor')
        AND other.serial_bus = d.serial_bus AND other.expander_board = d.expander_board AND other.port = d.port)
        AS "portConflict"
    FROM devices d JOIN boards b ON b.id = d.board_id
    WHERE d.id = $1::bigint AND d.device_type = 'moisture_sensor' AND d.deleted_at IS NULL
    FOR UPDATE OF d, b
  `, [sensorId])).rows[0];
  if(!sensor || sensor.boardId !== boardId || sensor.assigned !== null || !sensor.enabled ||
    !sensor.boardAvailable || sensor.portConflict || !validMoistureCalibration({ dry: sensor.dry, wet: sensor.wet }) ||
    ![sensor.bus, sensor.expander, sensor.port].every((value) => Number.isSafeInteger(value) && value !== null && value >= 0) ||
    sensor.bus === null || sensor.expander === null || sensor.port === null || sensor.dry === null || sensor.wet === null)
    return null;
  return { boardId, board: sensor.board, bus: sensor.bus, expander: sensor.expander, port: sensor.port,
    dry: sensor.dry, wet: sensor.wet };
}

async function availablePlantNumber(client: pg.PoolClient, boardId: string | null, board: string): Promise<string>
{
  const result = await client.query<{ number: string }>(`
    SELECT candidate::text AS number FROM (
      SELECT 1::bigint AS candidate
      UNION
      SELECT plant::bigint + 1 FROM plants
      WHERE deleted_at IS NULL AND (board_id = $1::bigint OR device = $2)
    ) candidates
    WHERE candidate <= 2147483647 AND NOT EXISTS (
      SELECT 1 FROM plants p WHERE p.deleted_at IS NULL
        AND (p.board_id = $1::bigint OR p.device = $2) AND p.plant = candidate
    )
    ORDER BY candidate LIMIT 1
  `, [boardId, board]);
  if(!result.rows[0]) throw new Error("No available plant number");
  return result.rows[0].number;
}

async function configurePlantSensor(
  refresh: () => Promise<BoardConfigurationSnapshot>, parser: { url: URL; secret: string },
  plantId: string, sensorId: string, sensor: AvailableMoistureSensor, low: number, high: number,
): Promise<{ pump: boolean; valve: boolean }>
{
  const sensorNumber = Number(sensorId);
  const snapshot = await refresh();
  const command = formatCommand("plant.addPlant", sensorNumber, sensor.bus, sensor.expander, sensor.port,
    sensor.dry, sensor.wet, low, high);
  if(!snapshot.commands.includes(command) ||
    !snapshot.moistureIdentities.some((identity) => identity.plant === sensorNumber && identity.plantId === plantId))
    throw new Error("Plant sensor configuration does not match");
  const commands = snapshot.commands.map((line) => parseCommand("plant", line));
  const pumps = commands.filter((item) => item?.name === "plant.updatePump" && item.args[0] === sensorNumber);
  const valves = commands.filter((item) => item?.name === "plant.valve" && item.args[0] === sensorNumber);
  if(pumps.length > 1 || valves.length > 1) throw new Error("Duplicate plant watering configuration");
  const setup: PlantWateringSetup = {};
  const pump = pumps[0]?.args;
  if(pump)
  {
    if(pump.length !== 2 || typeof pump[1] !== "number" || !Number.isSafeInteger(pump[1]) || pump[1] <= 0)
      throw new Error("Invalid plant pump configuration");
    setup.pump = pump[1];
  }
  const valve = valves[0]?.args;
  if(valve)
  {
    const [, potSize, plantType, expander, relay, id] = valve;
    if(valve.length !== 6 || typeof potSize !== "number" || typeof plantType !== "number" ||
      typeof expander !== "number" || typeof relay !== "number" || typeof id !== "number" ||
      ![potSize, plantType, expander, relay, id].every((value) => Number.isSafeInteger(value) && value >= 0) || id === 0)
      throw new Error("Invalid plant valve configuration");
    setup.valve = { id, potSize, plantType, expander, relay };
  }
  await addParserPlant(parser.url, parser.secret, sensor.board, sensor.boardId,
    sensorNumber, plantId, sensor.bus, sensor.expander, sensor.port, sensor.dry, sensor.wet, low, high,
    setup.pump !== undefined || setup.valve !== undefined ? setup : undefined);
  return { pump: setup.pump !== undefined, valve: setup.valve !== undefined };
}

interface AlarmInput
{
  name: string;
  target: AlarmReading;
  low: number;
  high: number;
}

function parseAlarmInput(body: unknown): AlarmInput | null
{
  if(!isRecord(body) || Object.keys(body).some((key) =>
    !["name", "measurement", "zoneId", "plantId", "low", "high"].includes(key)) ||
    typeof body.name !== "string" || !body.name.trim() || body.name.includes("\0") ||
    (body.measurement !== "temperature" && body.measurement !== "humidity" &&
      body.measurement !== "luminosity" && body.measurement !== "moisture") ||
    typeof body.low !== "number" || typeof body.high !== "number") return null;
  const low = Math.fround(body.low);
  const high = Math.fround(body.high);
  if(!Number.isFinite(body.low) || !Number.isFinite(body.high) || !Number.isFinite(low) ||
    !Number.isFinite(high) || low >= high) return null;
  if((body.measurement === "humidity" || body.measurement === "moisture") &&
    (body.low < 0 || body.high > 100)) return null;
  if(body.measurement === "luminosity" && body.low < 0) return null;
  const resource = body.measurement === "moisture" ? "plant" : "zone";
  const id = resource === "plant" ? body.plantId : body.zoneId;
  const other = resource === "plant" ? body.zoneId : body.plantId;
  if(!validDatabaseId(id) || (other !== undefined && other !== null)) return null;
  return { name: body.name.trim(), target: { measurement: body.measurement, resource, id }, low, high };
}

function alarmTarget(row: { measurement: AlarmReading["measurement"]; plant_id: string | null; zone_id: string | null }): AlarmReading
{
  if(row.measurement === "moisture" && validDatabaseId(row.plant_id))
    return { measurement: row.measurement, resource: "plant", id: row.plant_id };
  if(row.measurement !== "moisture" && validDatabaseId(row.zone_id))
    return { measurement: row.measurement, resource: "zone", id: row.zone_id };
  throw new Error("Invalid alarm resource");
}

function alarmTargetKey(target: AlarmReading): string
{
  return `${target.resource}:${target.id}:${target.measurement}`;
}

function validBoardPort(value: unknown): value is string
{
  if(typeof value !== "string" || value.length > 4096 || value !== value.trim() || /[\0\r\n]/.test(value)) return false;
  if(value.startsWith("/dev/"))
    return value.split("/").slice(2).every((part) => part !== "" && part !== "." && part !== "..") &&
      !/^\/dev\/tty(?:USB|ACM)\d+$/.test(value);
  if(!value.startsWith("sim://")) return false;
  try
  {
    const url = new URL(value);
    const port = Number(url.port);
    return url.protocol === "sim:" && !url.username && !url.password && !url.search && !url.hash &&
      (url.pathname === "" || url.pathname === "/") &&
      ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname) &&
      Number.isInteger(port) && port > 0 && port <= 65535;
  }
  catch { return false; }
}

function validParserNotificationEnvelope(value: unknown): boolean
{
  if(!isRecord(value)) return false;
  const event = value;
  if(typeof event.eventId !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(event.eventId) ||
    !validUtcTimestamp(event.at)) return false;
  const only = (keys: string[]): boolean => Object.keys(event).every((key) => keys.includes(key));
  const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
  if(event.type === "status")
  {
    if(event.component === "initialization") return initializationNotification(event) !== null;
    if(event.component === "dailySchedule") return dailyScheduleNotification(event) !== null;
    if(event.component === "controller")
      return only(["eventId", "type", "component", "state", "at"]) &&
        (event.state === "connected" || event.state === "disconnected");
    return event.component === "board" &&
      only(["eventId", "type", "component", "board", "state", "path", "wasConnected", "at"]) &&
      text(event.board) && typeof event.path === "string" && typeof event.wasConnected === "boolean" &&
      typeof event.state === "string" && ["disconnected", "connecting", "connected", "error"].includes(event.state);
  }
  if(event.type === "alert")
  {
    return only(["eventId", "type", "source", "board", "kind", "key", "message", "at", "detail"]) &&
      (event.source === "board" || event.source === "database" || event.source === "serial") &&
      text(event.board) && text(event.kind) && typeof event.key === "string" && text(event.message) &&
      (event.detail === undefined || isRecord(event.detail));
  }
  if(event.type !== "change" || !only(["eventId", "type", "board", "kind", "key", "item", "at"]) ||
    !text(event.board) || !text(event.kind) || typeof event.key !== "string" || !isRecord(event.item)) return false;
  const item = event.item;
  if(event.kind === "connection")
    return (item.event === "connected" || item.event === "disconnected") && text(item.path) &&
      event.key === item.event && Object.keys(item).every((key) => ["event", "path"].includes(key));
  if(event.kind === "unparsed")
    return text(item.reason) && text(item.path) && event.key === "diagnostic" &&
      Object.keys(item).every((key) => ["reason", "path"].includes(key));
  const supportedKind = event.kind === "plantMoisture" || event.kind === "waterLevel" ||
    event.kind === "defaultConfiguration" || event.kind === "configurationComplete" || event.kind === "ready" ||
    isEnvironmentReadingKind(event.kind) || isStateKind(event.kind);
  return supportedKind && item.kind === event.kind;
}

async function publishStoredChange(
  request: FastifyRequest, reply: FastifyReply, topics: TopicHub, label: string,
  verify: () => Promise<{ stored: boolean; pageTopics: string[]; resourceId?: string }>,
)
{
  try
  {
    const result = await verify();
    if(!result.stored)
      return reply.code(409).send({ error: { code: "conflict", message: `${label} is not stored` } });
    void topics.publish(result.pageTopics, result.resourceId).catch((error: unknown) => {
      request.log.error({ err: error }, "Failed to publish parser change refresh");
    });
    return { accepted: true };
  }
  catch(error)
  {
    await databaseFailure(request, reply, error);
    return reply;
  }
}

function parserRequestFailure(request: FastifyRequest, reply: FastifyReply, error: unknown, action: string)
{
  if(error instanceof ParserRequestError)
  {
    if(error.code === "timeout")
      return reply.code(504).send({ status: "no_reply", reason: "timeout",
        error: { code: "no_reply", message: "Board did not reply before the parser timeout" } });
    if(error.code === "disconnected")
      return reply.code(409).send({ status: "no_reply", reason: "disconnected",
        error: { code: "board_unavailable", message: "Board is disconnected" } });
    if(error.code === "board-error")
      return reply.code(422).send({ status: "board_error",
        error: { code: "board_error", message: "Board reported an operation error" } });
    const status = error.code === "invalid-command" ? 400 :
      error.code === "busy" || error.code === "board-unavailable" ? 409 : 503;
    if(status === 503) request.log.warn({ code: error.code }, `Parser ${action} unavailable`);
    return reply.code(status).send({ error: { code: error.code, message: error.message } });
  }
  request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, `Parser ${action} unavailable`);
  return reply.code(503).send({ error: { code: "parser", message: `Parser ${action} is unavailable` } });
}

function parserTestStatus(result: ParserTestResult): number
{
  return result.status === "timeout" ? 504 : result.status === "disconnected" ? 409 :
    result.status === "boardError" ? 422 : 200;
}

async function parserEventFailure(request: FastifyRequest, reply: FastifyReply, error: unknown): Promise<void>
{
  if(databaseConnectionFailure(error)) return databaseFailure(request, reply, error);
  const code = error instanceof Error && "code" in error && typeof error.code === "string" &&
    /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : "UNKNOWN";
  request.log.error({ code }, "Parser event processing failed");
  await reply.code(503).send({ error: { code: "event_processing_failed", message: "Parser event processing failed" } });
}

function deviceInSnapshot(type: string, id: number, snapshot: BoardConfigurationSnapshot): boolean
{
  const parsed = snapshot.commands.map((command) => parseCommand(snapshot.boardType, command));
  if(type === "moisture_sensor") return snapshot.moistureIdentities.some((item) => item.plant === id);
  if(type === "water_level_sensor" || type === "water_pump")
    return parsed.some((item) => item?.name ===
      (type === "water_level_sensor" ? "plant.addWaterLevelSensor" : "plant.addPump") && item.args[0] === id);
  if(type === "valve")
    return parsed.some((item) => item?.name === "plant.valve" && item.args[5] === id);
  const expected = type === "humidity_temperature_sensor"
    ? ["environment.addDht22", "environment.addCht832x", "environment.addSht45"]
    : type === "luminosity_sensor" ? ["environment.addLuminositySensor"]
      : type === "fan" ? ["environment.addFan"]
        : type === "heater" ? ["environment.addHeater"]
          : type === "humidifier" ? ["environment.addHumidifier"]
            : type === "light" ? ["environment.addLight"] : [];
  return parsed.some((item) => item && expected.includes(item.name) && item.args[0] === id);
}

export async function createServer(
  pool: pg.Pool, websiteSecret: string, historyPool: pg.Pool = pool,
  parserDiagnostics: { url: URL; secret: string } | null = null,
  parserNotificationSecret: string | null = null,
  subscriptionPool: pg.Pool = pool,
  configurationCache: BoardConfigurationCache | null = null,
  recoveryJournal: RecoveryJournal | null = null,
  sunTimesSettings: SunTimesSettings | null = null,
  windowScheduling = false,
)
{
  const app = fastify({
    logger: { redact: ["req.headers.authorization", "req.headers.x-ezgreen-secret", "req.headers.x-ezgreen-parser-secret",
      "req.headers.x-ezgreen-parser-api-secret"] },
    logController: new LogController({ disableRequestLogging: true }),
  });
  const parserEventStore = new ParserEventStore(pool);
  await app.register(websocket, { options: { maxPayload: 8192 } });
  const topicHub = new TopicHub(subscriptionPool, (message) => app.log.warn(message));
  const reportAlertFailure = (error: unknown): void => {
    topicHub.reportDatabaseFailure(error);
    const code = error instanceof Error && "code" in error && typeof error.code === "string" &&
      /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : error instanceof Error ? error.name : "UNKNOWN";
    app.log.error({ code }, "Parser persistence alert failed");
  };
  const persistenceAlerts = new ParserPersistenceAlerts(pool, topicHub, reportAlertFailure);
  const parserEventProcessor = new ParserEventProcessor(parserEventStore,
    (event, changed) => publishParserEvent(pool, topicHub, event, changed), persistenceAlerts, reportAlertFailure);
  const recovery = recoveryJournal ? new ParserEventRecovery(parserEventProcessor, recoveryJournal, databaseConnectionFailure, (error) => {
    topicHub.reportDatabaseFailure(error);
    const code = error instanceof Error && "code" in error && typeof error.code === "string" &&
      /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : error instanceof Error ? error.name : "UNKNOWN";
    app.log.error({ code }, "Parser event recovery failed");
  }) : null;
  app.decorate("topicHub", topicHub);
  app.addHook("onClose", async () => {
    await recovery?.close();
    await parserEventProcessor.flush();
    await parserEventStore.flush();
    topicHub.close();
    try { if(subscriptionPool !== pool && subscriptionPool !== historyPool) await subscriptionPool.end(); }
    finally
    {
      try { if(historyPool !== pool) await historyPool.end(); }
      finally { await pool.end(); }
    }
  });
  if(recovery)
  {
    try { await recovery.start(); }
    catch(error)
    {
      await app.close();
      throw error;
    }
  }
  app.get("/health", async () => ({ status: "ok" }));
  app.get("/internal/subscriptions", {
    websocket: true,
    preValidation: async (request, reply) => {
      const userId = await authorize(request, reply, subscriptionPool, websiteSecret, "USER");
      if(userId === null) return reply;
    },
  }, (socket, request) => {
    const userId = request.headers["x-ezgreen-user-id"];
    if(!validDatabaseId(userId))
    {
      socket.close(1008, "Invalid identity");
      return;
    }
    topicHub.attach(socket, userId);
  });
  // Shared gateway hook: every parser-facing route authenticates the parser's
  // own secret and reports an unconfigured gateway as unavailable, not denied.
  const parserGateway = (unconfiguredMessage: string) => ({
    onRequest: async (request: FastifyRequest, reply: FastifyReply) => {
      if(!parserNotificationSecret)
        return reply.code(503).send({ error: { code: "unavailable", message: unconfiguredMessage } });
      if(!hasTrustedSecret(request, "x-ezgreen-parser-secret", parserNotificationSecret))
        return reply.code(401).send({ error: { code: "unauthorized", message: "Parser identity is required" } });
    },
  });
  app.get("/internal/parser/boards", parserGateway("Parser access is not configured"), async (request, reply) => {
    try
    {
      return { boards: await loadBoardRegistry(pool) };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Params: { id: string } }>("/internal/parser/boards/:id/configuration",
    parserGateway("Parser access is not configured"), async (request, reply) => {
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid board ID" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "unavailable", message: "Board configuration cache is not configured" } });
    try { return await configurationCache.get(request.params.id); }
    catch(error)
    {
      request.log.error({ boardId: request.params.id, code: error instanceof Error ? error.name : "UNKNOWN" },
        "Board configuration is unavailable");
      return reply.code(503).send({ error: { code: "unavailable", message: "Board configuration is unavailable" } });
    }
  });
  app.get<{ Params: { id: string } }>("/internal/parser/boards/:id/daily-schedules",
    parserGateway("Parser access is not configured"), async (request, reply) => {
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid board ID" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "unavailable", message: "Board configuration cache is not configured" } });
    try { return { boardId: request.params.id, ...await configurationCache.dailySchedules(request.params.id) }; }
    catch(error)
    {
      request.log.error({ boardId: request.params.id, code: error instanceof Error ? error.name : "UNKNOWN" },
        "Daily schedules are unavailable");
      return reply.code(503).send({ error: { code: "unavailable", message: "Daily schedules are unavailable" } });
    }
  });
  app.post("/internal/parser/events", {
    bodyLimit: 65536,
    ...parserGateway("Parser notifications are not configured"),
  }, async (request, reply) => {
    if(isRecord(request.body) &&
      (request.body.type === "reading" || request.body.type === "unparsed" || request.body.type === "connection" ||
        request.body.type === "commandOutcome"))
    {
      const body = request.body;
      if(Object.keys(body).some((key) => !["eventId", "type", "record"].includes(key)) ||
        typeof body.eventId !== "string" || !isRecord(body.record))
        return reply.code(400).send({ error: { code: "validation", message: "Invalid parser event envelope" } });
      let event;
      try
      {
        event = decodeRecoveryEvent(JSON.stringify({ id: body.eventId, type: body.type, record: body.record }));
      }
      catch(error)
      {
        if(error instanceof Error)
          return reply.code(400).send({ error: { code: "validation", message: "Invalid parser event" } });
        throw error;
      }
      try
      {
        const result = recovery ? await recovery.submit(event)
          : { changed: await parserEventProcessor.process(event), persistence: "committed" };
        return { accepted: true, ...result, notificationsHandled: true };
      }
      catch(error)
      {
        topicHub.reportDatabaseFailure(error);
        await parserEventFailure(request, reply, error);
        return reply;
      }
    }
    if(!validParserNotificationEnvelope(request.body))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid parser notification" } });
    if(isRecord(request.body) && request.body.type === "change" && request.body.kind === "plantMoisture")
    {
      const event = plantMoistureChange(request.body);
      if(!event) return reply.code(400).send({ error: { code: "validation", message: "Invalid plant moisture notification" } });
      return publishStoredChange(request, reply, topicHub, "Plant moisture reading", async () => {
        const result = await storedPlantMoisture(pool, event);
        const plantId = validDatabaseId(result.plantId) ? result.plantId : undefined;
        return { stored: result.stored, pageTopics: plantId ? ["plant", `plant/${plantId}`] : ["plant"],
          ...(plantId ? { resourceId: plantId } : {}) };
      });
    }
    if(isRecord(request.body) && request.body.type === "change" && request.body.kind === "waterLevel")
    {
      const event = waterLevelChange(request.body);
      if(!event) return reply.code(400).send({ error: { code: "validation", message: "Invalid water level notification" } });
      return publishStoredChange(request, reply, topicHub, "Water level reading", async () => ({
        stored: await storedWaterLevel(pool, event), pageTopics: ["plant"],
      }));
    }
    if(isRecord(request.body) && request.body.type === "change" && isEnvironmentReadingKind(request.body.kind))
    {
      const event = environmentReadingChange(request.body);
      if(!event) return reply.code(400).send({ error: { code: "validation", message: "Invalid environmental reading notification" } });
      return publishStoredChange(request, reply, topicHub, "Environmental reading", async () => ({
        stored: await storedEnvironmentReading(pool, event), pageTopics: environmentReadingTopics(event),
      }));
    }
    if(isRecord(request.body) && request.body.type === "change" && isStateKind(request.body.kind))
    {
      const event = stateChange(request.body);
      if(!event) return reply.code(400).send({ error: { code: "validation", message: "Invalid environmental state notification" } });
      return publishStoredChange(request, reply, topicHub, "Environmental state", async () => ({
        stored: await storedStateChange(pool, event), pageTopics: ["environment"],
      }));
    }
    if(isRecord(request.body) && request.body.type === "change" &&
      (request.body.kind === "defaultConfiguration" || request.body.kind === "configurationComplete" ||
        request.body.kind === "ready"))
    {
      const event = request.body;
      if(typeof event.board !== "string" || event.board.includes("\0") || event.key !== event.kind ||
        typeof event.at !== "string" || !isRecord(event.item) || event.item.kind !== event.kind ||
        Object.keys(event.item).length !== 1)
        return reply.code(400).send({ error: { code: "validation", message: "Invalid configuration notification" } });
      try
      {
        const state = event.kind === "defaultConfiguration" ? "default" : "configured";
        const stored = await pool.query(`SELECT 1 FROM board_configuration_events
          WHERE device = $1 AND state = $2 AND received_at = $3::timestamptz LIMIT 1`, [event.board, state, event.at]);
        if(!stored.rowCount)
          return reply.code(409).send({ error: { code: "conflict", message: "Configuration event is not stored" } });
        if(await reconcileConfigurationAlerts(pool))
          void topicHub.publish(["alert"]).catch((error: unknown) => request.log.error({ err: error }, "Failed to publish configuration alert refresh"));
        return { accepted: true };
      }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
    }
    if(isRecord(request.body) && request.body.type === "alert" && request.body.source === "board")
    {
      const event = boardAlert(request.body);
      if(!event) return reply.code(400).send({ error: { code: "validation", message: "Invalid board error notification" } });
      try
      {
        const alertId = await storeBoardAlert(pool, event);
        if(alertId)
        {
          const affected = boardAlertTopics(event.detail.scope);
          void Promise.all([
            topicHub.publish(["alert"], alertId),
            ...(affected.length ? [topicHub.publish(affected)] : []),
          ]).catch((error: unknown) => {
            request.log.error({ err: error }, "Failed to publish board alert refresh");
          });
        }
        return { accepted: true };
      }
      catch(error)
      {
        if(error instanceof NotificationConflict)
          return reply.code(409).send({ error: { code: "conflict", message: "Notification ID was already used" } });
        if(error instanceof BoardErrorNotStored)
          return reply.code(409).send({ error: { code: "conflict", message: "Board error report is not stored" } });
        await databaseFailure(request, reply, error);
        return reply;
      }
    }
    if(isRecord(request.body) && request.body.type === "alert")
    {
      const event = parserOperationalAlert(request.body);
      if(!event)
        return reply.code(400).send({ error: { code: "validation", message: "Invalid parser alert notification" } });
      try
      {
        const alertId = await storeParserOperationalAlert(pool, event);
        if(alertId)
          void topicHub.publish(["alert"], alertId).catch((error: unknown) =>
            request.log.error({ err: error }, "Failed to publish parser alert refresh"));
        return { accepted: true };
      }
      catch(error)
      {
        if(error instanceof NotificationConflict)
          return reply.code(409).send({ error: { code: "conflict", message: "Notification ID was already used" } });
        await databaseFailure(request, reply, error);
        return reply;
      }
    }
    if(isRecord(request.body) && request.body.type === "status" &&
      (request.body.component === "initialization" || request.body.component === "dailySchedule"))
    {
      const event = request.body.component === "initialization"
        ? initializationNotification(request.body) : dailyScheduleNotification(request.body);
      if(!event) return reply.code(400).send({ error: { code: "validation", message: "Invalid parser status" } });
      let status;
      try
      {
        status = decodeRecoveryEvent(JSON.stringify({ id: event.eventId, type: "status", record: {
          device: event.board, component: event.component, state: event.state,
          message: event.message, notices: event.notices, at: event.at,
          ...(event.boardId ? { boardId: event.boardId } : {}),
          ...(event.scheduleObservation ? { scheduleObservation: event.scheduleObservation } : {}),
        } }));
      }
      catch(error)
      {
        if(error instanceof Error)
          return reply.code(400).send({ error: { code: "validation", message: "Invalid parser status" } });
        throw error;
      }
      try
      {
        const result = recovery ? await recovery.submit(status)
          : { changed: await parserEventProcessor.process(status), persistence: "committed" };
        return result.persistence === "staged" ? { accepted: true, persistence: "staged" } : { accepted: true };
      }
      catch(error)
      {
        if(error instanceof InitializationBoardNotFound || error instanceof DailyScheduleBoardNotFound ||
          error instanceof NotificationConflict)
          return reply.code(409).send({ error: { code: "conflict", message: "Parser status cannot be applied" } });
        topicHub.reportDatabaseFailure(error);
        await parserEventFailure(request, reply, error);
        return reply;
      }
    }
    if(isRecord(request.body) && request.body.type === "status")
    {
      void topicHub.publish(["diagnostics"]).catch((error: unknown) =>
        request.log.error({ err: error }, "Failed to publish diagnostics refresh"));
      return { accepted: true };
    }
    if(isRecord(request.body) && request.body.type === "change" &&
      (request.body.kind === "connection" || request.body.kind === "unparsed"))
    {
      const event = request.body;
      if(!isRecord(event.item))
        return reply.code(400).send({ error: { code: "validation", message: "Invalid parser event item" } });
      const item = event.item;
      try
      {
        const stored = event.kind === "connection"
          ? await pool.query(`SELECT 1 FROM connection_events
              WHERE device = $1 AND path = $2 AND event = $3 AND at = $4::timestamptz LIMIT 1`,
            [event.board, item.path, item.event, event.at])
          : await pool.query(`SELECT 1 FROM unparsed_messages
              WHERE device = $1 AND path = $2 AND reason = $3 AND received_at = $4::timestamptz LIMIT 1`,
            [event.board, item.path, item.reason, event.at]);
        if(!stored.rowCount)
          return reply.code(409).send({ error: { code: "conflict", message: "Parser event is not stored" } });
        return { accepted: true };
      }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
    }
    return reply.code(503).send({ error: { code: "unavailable", message: "Parser notification processing is not implemented" } });
  });
  app.get("/internal/me", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    return { userId };
  });
  app.post("/internal/auth/google/resolve", async (request, reply) => {
    if(!hasTrustedSecret(request, "x-ezgreen-secret", websiteSecret))
      return reply.code(401).send({ error: { code: "unauthorized", message: "Trusted website identity is required" } });
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).length !== 2 ||
      typeof body.subject !== "string" || body.subject.length < 1 || body.subject.length > 255 ||
      /[\0\r\n]/.test(body.subject) ||
      typeof body.displayName !== "string" || body.displayName.length < 1 || body.displayName.length > 128 ||
      !body.displayName.trim())
      return reply.code(400).send({ error: { code: "validation", message: "Invalid Google identity" } });
    let client: pg.PoolClient | undefined;
    let transaction = false;
    try
    {
      client = await pool.connect();
      await client.query("BEGIN");
      transaction = true;
      await client.query("SELECT pg_advisory_xact_lock(20261227, 3)");
      const identity = (await client.query<{ userId: string; enabled: boolean; deleted: boolean }>(`
        SELECT u.id AS "userId", u.enabled, u.deleted_at IS NOT NULL AS deleted
        FROM google_identity gi JOIN app_users u ON u.id = gi.app_user_id
        WHERE gi.subject = $1 AND gi.deleted_at IS NULL
      `, [body.subject])).rows[0];
      if(identity)
      {
        if(!identity.enabled || identity.deleted)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(403).send({ error: { code: "identity_not_allowed", message: "Google identity is disabled or not approved" } });
        }
        const role = (await client.query<{ code: "ADMIN" | "USER" | null }>(`
          SELECT CASE WHEN bool_or(r.code = 'ADMIN') THEN 'ADMIN'
                      WHEN bool_or(r.code = 'USER') THEN 'USER'
                      ELSE NULL END AS code
          FROM user_roles ur JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = $1::bigint AND ur.deleted_at IS NULL AND r.deleted_at IS NULL
        `, [identity.userId])).rows[0];
        if(!role?.code)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(403).send({ error: { code: "identity_not_allowed", message: "Google identity has no active role" } });
        }
        await client.query("COMMIT");
        transaction = false;
        return { userId: identity.userId, role: role.code };
      }
      const admins = (await client.query<{ count: number }>(`
        SELECT count(DISTINCT u.id)::integer AS count
        FROM app_users u JOIN user_roles ur ON ur.user_id = u.id AND ur.deleted_at IS NULL
        JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
        WHERE u.enabled AND u.deleted_at IS NULL AND r.code = 'ADMIN'
      `)).rows[0]?.count ?? 0;
      if(admins !== 0)
      {
        await client.query("ROLLBACK");
        transaction = false;
        return reply.code(403).send({ error: { code: "identity_not_approved", message: "Google identity is not approved" } });
      }
      const user = (await client.query<{ id: string }>(`
        INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled)
        VALUES ($1, true, 'F', false) RETURNING id
      `, [body.displayName.trim()])).rows[0];
      if(!user) throw new Error("Missing bootstrapped user");
      const role = (await client.query<{ id: string }>(`
        INSERT INTO roles (code) VALUES ('ADMIN')
        ON CONFLICT (code) WHERE deleted_at IS NULL DO UPDATE SET code = EXCLUDED.code
        RETURNING id
      `)).rows[0];
      if(!role) throw new Error("Missing bootstrap role");
      await client.query(
        "INSERT INTO user_roles (user_id, role_id) VALUES ($1::bigint, $2::bigint)",
        [user.id, role.id],
      );
      await client.query(
        "INSERT INTO google_identity (subject, app_user_id) VALUES ($1, $2::bigint)",
        [body.subject, user.id],
      );
      await client.query("COMMIT");
      transaction = false;
      return { userId: user.id, role: "ADMIN" as const, bootstrapped: true };
    }
    catch(error)
    {
      if(transaction)
      {
        try { await client?.query("ROLLBACK"); } catch {}
      }
      await databaseFailure(request, reply, error);
      return reply;
    }
    finally
    {
      client?.release();
    }
  });
  app.post<{ Params: { id: string } }>("/internal/admin/users/:id/google-identity", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid user ID" } });
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).length !== 1 ||
      typeof body.subject !== "string" || body.subject.length < 1 || body.subject.length > 255 ||
      /[\0\r\n]/.test(body.subject))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid Google subject" } });
    try
    {
      const existing = await pool.query<{ id: string }>(`
        SELECT id FROM app_users WHERE id = $1::bigint AND enabled AND deleted_at IS NULL
      `, [request.params.id]);
      if(!existing.rows[0])
        return reply.code(404).send({ error: { code: "not_found", message: "Enabled active user not found" } });
      await pool.query(`
        INSERT INTO google_identity (subject, app_user_id)
        VALUES ($1, $2::bigint)
        ON CONFLICT (subject) DO UPDATE
          SET app_user_id = EXCLUDED.app_user_id, deleted_at = NULL, updated_at = now()
      `, [body.subject, request.params.id]);
      return { userId: request.params.id, approved: true };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get("/internal/admin/diagnostics/live", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser diagnostics are not configured" } });
    try
    {
      const snapshot = await readParserDiagnostics(parserDiagnostics.url, parserDiagnostics.secret);
      let databaseState: "connected" | "unavailable";
      try
      {
        await pool.query("SELECT 1");
        databaseState = "connected";
      }
      catch(error)
      {
        request.log.warn({ code: databaseErrorCode(error) }, "Controller database health check failed");
        databaseState = "unavailable";
      }
      return { ...snapshot, databaseState };
    }
    catch(error)
    {
      request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Parser diagnostics unavailable");
      return reply.code(503).send({ error: { code: "parser", message: "Parser diagnostics are unavailable" } });
    }
  });
  app.post("/internal/admin/parser/test", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser command API is not configured" } });
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).length !== 2 ||
      typeof body.board !== "string" || !body.board.trim() || body.board.length > 128 || /[\0\r\n]/.test(body.board) ||
      typeof body.command !== "string" || !body.command.trim() || body.command.length > 128 || /[\0\r\n]/.test(body.command))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid parser test request" } });
    try
    {
      const result = await requestParserTest(parserDiagnostics.url, parserDiagnostics.secret, body.board, body.command);
      return reply.code(parserTestStatus(result)).send(result);
    }
    catch(error) { return parserRequestFailure(request, reply, error, "test request"); }
  });
  app.post<{ Params: { id: string } }>("/internal/admin/devices/:id/test", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const body = request.body === undefined ? {} : request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) ||
      Object.keys(body).some((key) => key !== "measurement") ||
      (body.measurement !== undefined && (typeof body.measurement !== "string" ||
        !["temperature", "humidity", "luminosity"].includes(body.measurement))))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid device test request" } });
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser command API is not configured" } });
    let device: {
      type: string; enabled: boolean; boardName: string | null; boardType: string | null;
      boardEnabled: boolean | null; boardMaintenance: boolean | null; boardDeleted: Date | null;
      plantNumber: number | null; plantId: string | null; plantBoardId: string | null; deviceBoardId: string | null;
      recordedBoard: string | null; plantDeleted: Date | null;
      deviceNumber: number | null; zoneId: string | null; zoneBoardId: string | null; zoneDeleted: Date | null;
      serialBus: number | null; expanderBoard: number | null; port: number | null;
    } | undefined;
    try
    {
      const { rows } = await pool.query<NonNullable<typeof device>>(`
        SELECT d.device_type AS type, d.enabled, d.board_id AS "deviceBoardId", d.device_number AS "deviceNumber",
          b.name AS "boardName", b.board_type AS "boardType", b.enabled AS "boardEnabled",
          b.maintenance_disabled AS "boardMaintenance", b.deleted_at AS "boardDeleted",
          p.id AS "plantId", p.plant AS "plantNumber", p.board_id AS "plantBoardId", p.device AS "recordedBoard",
          p.deleted_at AS "plantDeleted", z.id AS "zoneId", z.board_id AS "zoneBoardId", z.deleted_at AS "zoneDeleted",
          d.serial_bus AS "serialBus", d.expander_board AS "expanderBoard", d.port
        FROM devices d LEFT JOIN boards b ON b.id = d.board_id
          LEFT JOIN plants p ON p.id = d.assigned_plant_id
          LEFT JOIN zones z ON z.id = d.assigned_zone_id
        WHERE d.id = $1::bigint AND d.deleted_at IS NULL
      `, [request.params.id]);
      device = rows[0];
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!device) return reply.code(404).send({ error: { code: "not_found", message: "Device not found" } });
    if(!["moisture_sensor", "water_level_sensor", "humidity_temperature_sensor", "luminosity_sensor"].includes(device.type))
      return reply.code(409).send({ error: { code: "unsupported-device", message: "Device test is not available for this type" } });
    if(!device.enabled)
      return reply.code(409).send({ error: { code: "disabled", message: "Device is disabled" } });
    if(!device.boardName || !device.deviceBoardId || device.boardDeleted)
      return reply.code(409).send({ error: { code: "no-board", message: "Device has no active board" } });
    if(!device.boardEnabled || device.boardMaintenance)
      return reply.code(409).send({ error: { code: "board-disabled", message: "Board is disabled" } });
    let command: string;
    if(device.type === "moisture_sensor")
    {
      if(body.measurement !== undefined)
        return reply.code(400).send({ error: { code: "validation", message: "Moisture sensor test does not accept a measurement" } });
      if(device.boardType !== "plant")
        return reply.code(409).send({ error: { code: "invalid-assignment", message: "Sensor is not on a plant board" } });
      const sensorId = Number(request.params.id);
      if(!Number.isSafeInteger(sensorId) || sensorId <= 0 ||
        device.serialBus === null || device.expanderBoard === null || device.port === null)
        return reply.code(409).send({ error: { code: "invalid-assignment", message: "Sensor ID cannot be sent to the board" } });
      command = formatCommand("plant.testMoistureSensor", device.serialBus, device.expanderBoard, device.port, sensorId);
    }
    else if(device.type === "water_level_sensor")
    {
      if(body.measurement !== undefined)
        return reply.code(400).send({ error: { code: "validation", message: "Water-level sensor test does not accept a measurement" } });
      const sensorId = Number(request.params.id);
      if(device.boardType !== "plant" || !Number.isSafeInteger(sensorId) || sensorId <= 0)
        return reply.code(409).send({ error: { code: "invalid-assignment", message: "Sensor configuration cannot be tested" } });
      if(device.serialBus === null || device.expanderBoard === null || device.port === null)
        return reply.code(409).send({ error: { code: "invalid-assignment", message: "Sensor hardware location is incomplete" } });
      command = formatCommand("plant.testWaterLevelSensor", device.serialBus, device.expanderBoard, device.port, sensorId);
    }
    else
    {
      if((device.type === "humidity_temperature_sensor" && body.measurement !== "temperature" && body.measurement !== "humidity") ||
        (device.type === "luminosity_sensor" && body.measurement !== "luminosity"))
        return reply.code(400).send({ error: { code: "validation", message: "Select a measurement supported by this sensor" } });
      if(!device.zoneId || device.zoneDeleted)
        return reply.code(409).send({ error: { code: "unassigned", message: "Sensor is not assigned to an active zone" } });
      const id = Number(request.params.id);
      if(device.boardType !== "environment" || device.zoneBoardId !== device.deviceBoardId ||
        !Number.isSafeInteger(id) || id < 0)
        return reply.code(409).send({ error: { code: "invalid-assignment", message: "Sensor configuration cannot be tested" } });
      command = body.measurement === "temperature" ? formatCommand("environment.readTemperature", id) :
        body.measurement === "humidity" ? formatCommand("environment.readHumidity", id) :
          formatCommand("environment.readLuminosity", id);
    }
    if(device.serialBus === null || device.expanderBoard === null || device.port === null)
      return reply.code(409).send({ error: { code: "invalid-assignment", message: "Sensor hardware location is incomplete" } });
    try
    {
      const result = await requestParserTest(parserDiagnostics.url, parserDiagnostics.secret, device.boardName,
        command.slice(0, -1), device.deviceBoardId);
      return reply.code(parserTestStatus(result)).send(result);
    }
    catch(error) { return parserRequestFailure(request, reply, error, "device test"); }
  });
  app.post("/internal/admin/parser/command", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser command API is not configured" } });
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).length !== 2 ||
      typeof body.board !== "string" || !body.board.trim() || body.board.length > 128 || /[\0\r\n]/.test(body.board) ||
      typeof body.command !== "string" || !body.command.trim() || body.command.length > 128 || /[\0\r\n]/.test(body.command))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid parser command request" } });
    try
    {
      await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, body.board, body.command);
      return { status: "written" };
    }
    catch(error) { return parserRequestFailure(request, reply, error, "command"); }
  });
  app.post("/internal/admin/parser/maintenance", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser command API is not configured" } });
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).length !== 2 ||
      typeof body.board !== "string" || !body.board.trim() || body.board.length > 128 || /[\0\r\n]/.test(body.board) ||
      typeof body.disabled !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid parser maintenance request" } });
    let boardId: string | undefined;
    try
    {
      const selected = await pool.query<{ id: string }>(
        "SELECT id FROM boards WHERE name = $1 AND deleted_at IS NULL", [body.board]);
      boardId = selected.rows[0]?.id;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!boardId)
      return reply.code(404).send({ error: { code: "not_found", message: "Board is not configured" } });
    const selectedId = boardId;
    const { board: boardName, disabled } = body;
    const diagnostics = parserDiagnostics;
    const operation = async () => {
      let updated: pg.QueryResult<{ id: string; board_type: "plant" | "environment" | "window" }>;
      try
      {
        updated = await pool.query<{ id: string; board_type: "plant" | "environment" | "window" }>(`
          UPDATE boards SET maintenance_disabled = $3, updated_at = now()
          WHERE id = $1::bigint AND name = $2 AND deleted_at IS NULL
          RETURNING id, board_type
        `, [selectedId, boardName, disabled]);
      }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
      const board = updated.rows[0];
      if(!board)
        return reply.code(404).send({ error: { code: "not_found", message: "Board is not configured" } });
      configurationCache?.maintenance(board.id, disabled);
      const affectedTopics = board.board_type === "plant" ? ["plant", "dashboard"] : ["environment", "dashboard"];
      void topicHub.publish(affectedTopics).catch((error: unknown) => {
        request.log.error({ err: error }, "Failed to publish maintenance refresh");
      });

      try
      {
        return await setParserMaintenance(diagnostics.url, diagnostics.secret, boardName, disabled, board.id);
      }
      catch(error)
      {
        request.log.warn({
          board: boardName,
          maintenanceDisabled: disabled,
          code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN",
        }, "Maintenance state was saved but parser confirmation failed");
        return reply.code(502).send({
          status: "partial_failure",
          persisted: true,
          maintenanceDisabled: disabled,
          error: { code: "parser", message: "Maintenance state was saved, but the parser did not confirm the operation" },
        });
      }
    };
    return configurationCache ? configurationCache.withBoardLock(selectedId, operation) : operation();
  });
  app.post("/internal/admin/boards", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).some((key) => !["name", "type", "portPath", "baudRate"].includes(key)) ||
      typeof body.name !== "string" || !body.name.trim() || body.name.length > 128 || /[\0\r\n]/.test(body.name) ||
      (body.type !== "plant" && body.type !== "environment" && body.type !== "window") ||
      !validBoardPort(body.portPath) || typeof body.baudRate !== "number" ||
      !Number.isInteger(body.baudRate) || body.baudRate < 1 || body.baudRate > 2147483647)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid board configuration" } });
    try
    {
      const { rows } = await pool.query<{ id: string; name: string; type: string; portPath: string; baudRate: number }>(`
        INSERT INTO boards (name, board_type, port_path, baud_rate)
        VALUES ($1, $2, $3, $4)
        RETURNING id, name, board_type AS type, port_path AS "portPath", baud_rate AS "baudRate"
      `, [body.name.trim(), body.type, body.portPath, body.baudRate]);
      if(!rows[0]) throw new Error("Missing registered board");
      void topicHub.publish(["diagnostics", "dashboard", body.type === "plant" ? "plant" : "environment"])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish board registration refresh"));
      return reply.code(201).send({ ...rows[0], status: "registered", connection: "pending" });
    }
    catch(error)
    {
      if(error instanceof Error && "code" in error && error.code === "23505" && "constraint" in error &&
        (error.constraint === "boards_active_name_idx" || error.constraint === "boards_active_port_path_idx"))
        return reply.code(409).send({ error: { code: "conflict", message: "Board name or port is already registered" } });
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.put<{ Params: { id: string } }>("/internal/admin/boards/:id", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) ||
      Object.keys(body).some((key) => !["name", "type", "portPath", "baudRate"].includes(key)) ||
      Object.keys(body).length !== 4 || typeof body.name !== "string" || !body.name.trim() ||
      body.name.length > 128 || /[\0\r\n]/.test(body.name) ||
      (body.type !== "plant" && body.type !== "environment" && body.type !== "window") ||
      !validBoardPort(body.portPath) || typeof body.baudRate !== "number" ||
      !Number.isInteger(body.baudRate) || body.baudRate < 1 || body.baudRate > 2147483647)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid board configuration" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const input = {
      name: body.name.trim(), type: body.type, portPath: body.portPath, baudRate: body.baudRate,
    };
    return configurationCache.withBoardLock(request.params.id, async () => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let board: { id: string; name: string; type: string; portPath: string; baudRate: number } | undefined;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const current = (await client.query<{ type: string }>(`
          SELECT board_type AS type FROM boards WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
        `, [request.params.id])).rows[0];
        if(!current)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(404).send({ error: { code: "not_found", message: "Active board not found" } });
        }
        if(current.type !== body.type)
        {
          const dependent = await client.query(`
            SELECT EXISTS (SELECT 1 FROM devices WHERE board_id = $1::bigint AND deleted_at IS NULL)
              OR EXISTS (SELECT 1 FROM plants WHERE board_id = $1::bigint AND deleted_at IS NULL)
              OR EXISTS (SELECT 1 FROM zones WHERE board_id = $1::bigint AND deleted_at IS NULL)
              OR EXISTS (SELECT 1 FROM window_boards WHERE board_id = $1::bigint)
              OR EXISTS (SELECT 1 FROM board_relay_expanders WHERE board_id = $1::bigint) AS present
          `, [request.params.id]);
          if(dependent.rows[0]?.present)
          {
            await client.query("ROLLBACK");
            transaction = false;
            return reply.code(409).send({ error: { code: "conflict", message: "Board type cannot change while it has configuration" } });
          }
        }
        const updated = await client.query<NonNullable<typeof board>>(`
          UPDATE boards SET name = $2, board_type = $3, port_path = $4, baud_rate = $5, updated_at = now()
          WHERE id = $1::bigint AND deleted_at IS NULL
          RETURNING id::text, name, board_type AS type, port_path AS "portPath", baud_rate AS "baudRate"
        `, [request.params.id, input.name, input.type, input.portPath, input.baudRate]);
        board = updated.rows[0];
        if(!board) throw new Error("Missing updated board");
        if(current.type === "plant")
          await client.query("UPDATE plants SET device = $2, updated_at = now() WHERE board_id = $1::bigint AND device IS DISTINCT FROM $2",
            [request.params.id, board.name]);
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Board update rollback failed"); }
        }
        configurationCache.registryChanged(request.params.id);
        if(error instanceof Error && "code" in error && error.code === "23505" && "constraint" in error &&
          (error.constraint === "boards_active_name_idx" || error.constraint === "boards_active_port_path_idx"))
          return reply.code(409).send({ error: { code: "conflict", message: "Board name or port is already registered" } });
        await databaseFailure(request, reply, error);
        return reply;
      }
      finally { client?.release(discard); }
      if(!board) throw new Error("Missing updated board");
      configurationCache.registryChanged(board.id);
      void topicHub.publish(["diagnostics", "dashboard", board.type === "plant" ? "plant" : "environment"])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish board configuration refresh"));
      return reply.send({ ...board, status: "updated", registry: "refreshing" });
    });
  });
  app.put<{ Params: { id: string } }>("/internal/admin/boards/:id/settings", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const body = request.body;
    const integer = (value: unknown): value is number =>
      typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647;
    if(!validDatabaseId(request.params.id) || !isRecord(body) ||
      !((body.target === "plantInterval" && Object.keys(body).length === 2 && integer(body.seconds)) ||
        (body.target === "relayExpanders" && Object.keys(body).length === 4 &&
          integer(body.serialBus) && integer(body.expanderBoard) && integer(body.count))))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid board settings" } });
    const setting = body.target === "plantInterval" && integer(body.seconds)
      ? { target: "plantInterval" as const, seconds: body.seconds }
      : body.target === "relayExpanders" && integer(body.serialBus) && integer(body.expanderBoard) && integer(body.count)
        ? { target: "relayExpanders" as const, serialBus: body.serialBus, expanderBoard: body.expanderBoard, count: body.count }
        : null;
    if(!setting) throw new Error("Missing validated board setting");
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    return configurationCache.withBoardLock(request.params.id, async (refresh, invalidate) => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let board: { name: string; type: "plant" | "environment" | "window" } | undefined;
      let command: string;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        board = (await client.query<{ name: string; type: "plant" | "environment" | "window" }>(`
          SELECT name, board_type AS type FROM boards WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
        `, [request.params.id])).rows[0];
        if(!board)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(404).send({ error: { code: "not_found", message: "Active board not found" } });
        }
        if(board.type === "window" || (setting.target === "plantInterval" && board.type !== "plant"))
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(400).send({ error: { code: "validation", message: "Setting is not supported by this board" } });
        }
        if(setting.target === "plantInterval")
        {
          await client.query("UPDATE boards SET plant_read_interval_seconds = $2, updated_at = now() WHERE id = $1::bigint",
            [request.params.id, setting.seconds]);
          command = formatCommand("plant.interval", setting.seconds);
        }
        else
        {
          await client.query(`INSERT INTO board_relay_expanders (board_id, serial_bus, expander_board, relay_count)
            VALUES ($1::bigint, $2, $3, $4) ON CONFLICT (board_id, serial_bus, expander_board)
            DO UPDATE SET relay_count = EXCLUDED.relay_count, updated_at = now()`,
            [request.params.id, setting.serialBus, setting.expanderBoard, setting.count]);
          command = board.type === "plant"
            ? formatCommand("plant.relayExpanders", setting.serialBus, setting.expanderBoard, setting.count)
            : formatCommand("environment.relayExpanders", setting.serialBus, setting.expanderBoard, setting.count);
        }
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Board setting rollback failed"); }
        }
        invalidate();
        request.log.error({ code: databaseErrorCode(error) }, "Board setting database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Board setting could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      void topicHub.publish(["diagnostics", board.type === "plant" ? "plant" : "environment", "dashboard"])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish board settings refresh"));
      try
      {
        const snapshot = await refresh();
        if(snapshot.boardType !== board.type || !snapshot.commands.includes(command))
          throw new Error("Saved board setting is absent from the configuration");
        if(!parserDiagnostics) throw new Error("Parser command API is unavailable");
        await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, board.name,
          command.slice(0, -1), request.params.id);
        return reply.send({ status: "written", persisted: true, ...setting });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Saved board setting was not written");
        return reply.code(502).send({ status: "partial_failure", persisted: true, ...setting,
          error: { code: "parser", message: "Board setting was saved, but its board write is unavailable or uncertain" } });
      }
    });
  });
  const saveDevice = async (
    request: FastifyRequest, reply: FastifyReply, input: DeviceConfiguration, id?: string,
  ): Promise<FastifyReply> => {
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    let previousBoard: string | null = null;
    if(id)
    {
      try
      {
        previousBoard = (await pool.query<{ board_id: string | null }>(
          "SELECT board_id::text FROM devices WHERE id = $1::bigint AND deleted_at IS NULL", [id])).rows[0]?.board_id ?? null;
      }
      catch(error) { await databaseFailure(request, reply, error); return reply; }
      if(previousBoard === null) return reply.code(404).send({ error: { code: "not_found", message: "Active device not found" } });
    }
    return withPlantBoardLocks(configurationCache, [previousBoard, input.boardId], async (locks) => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let deviceId = id ?? "";
      let boardType: string | undefined;
      let device: { assignedPlant: string | null; assignedZone: string | null; boardId: string } | undefined;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const target = await client.query<{ type: string; enabled: boolean; maintenance_disabled: boolean }>(`
          SELECT board_type AS type, enabled, maintenance_disabled FROM boards
          WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
        `, [input.boardId]);
        boardType = target.rows[0]?.type;
        if(!target.rows[0] || !target.rows[0].enabled || target.rows[0].maintenance_disabled ||
          !(await deviceLocationAvailable(client, input, id)))
          throw new ZoneManagementConflict("Device board or hardware location is unavailable or conflicts");
        if(id)
        {
          device = (await client.query<{ assignedPlant: string | null; assignedZone: string | null; boardId: string }>(`
            SELECT assigned_plant_id::text AS "assignedPlant", assigned_zone_id::text AS "assignedZone",
              board_id::text AS "boardId" FROM devices WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
          `, [id])).rows[0];
          if(!device || device.boardId !== previousBoard ||
            (device.assignedPlant && !(await client.query(`SELECT 1 FROM plants WHERE id = $1::bigint
              AND board_id = $2::bigint AND deleted_at IS NULL`, [device.assignedPlant, input.boardId])).rowCount) ||
            (device.assignedZone && !(await client.query(`SELECT 1 FROM zones WHERE id = $1::bigint
              AND board_id = $2::bigint AND deleted_at IS NULL`, [device.assignedZone, input.boardId])).rowCount))
            throw new ZoneManagementConflict("Assigned device cannot move away from its plant or zone board");
          const updated = await client.query(`UPDATE devices SET name = $2, device_type = $3, board_id = $4::bigint,
            serial_bus = $5, expander_board = $6, port = $7, relay = $8, sensor_model = $9, i2c_address = $10,
            heater_stage_count = $11, stage2_serial_bus = $12, stage2_expander_board = $13, stage2_relay = $14,
            updated_at = now() WHERE id = $1::bigint AND deleted_at IS NULL`,
          [id, input.name, input.type, input.boardId, input.serialBus, input.expanderBoard, input.port, input.relay,
            input.sensorModel, input.i2cAddress, input.heaterStageCount, input.stage2SerialBus,
            input.stage2ExpanderBoard, input.stage2Relay]);
          if(!updated.rowCount) throw new ZoneManagementConflict("Device changed during update");
        }
        else
        {
          const inserted = await client.query<{ id: string }>(`INSERT INTO devices
            (name, device_type, board_id, serial_bus, expander_board, port, relay, sensor_model, i2c_address,
              heater_stage_count, stage2_serial_bus, stage2_expander_board, stage2_relay)
            VALUES ($1, $2, $3::bigint, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING id::text AS id`,
          [input.name, input.type, input.boardId, input.serialBus, input.expanderBoard, input.port, input.relay,
            input.sensorModel, input.i2cAddress, input.heaterStageCount, input.stage2SerialBus,
            input.stage2ExpanderBoard, input.stage2Relay]);
          if(!inserted.rows[0]) throw new Error("Missing created device");
          deviceId = inserted.rows[0].id;
        }
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        let rolledBack = !transaction;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); rolledBack = true; }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Device save rollback failed"); }
        }
        if(error instanceof ZoneManagementConflict && rolledBack)
          return reply.code(409).send({ error: { code: "conflict", message: error.message } });
        for(const boardId of [previousBoard, input.boardId])
          if(boardId) locks.get(boardId)?.invalidate();
        request.log.error({ code: databaseErrorCode(error) }, "Device database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Device could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      void topicHub.publish(["environment", "plant", "dashboard", "diagnostics"])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish device save refresh"));
      try
      {
        const lock = locks.get(input.boardId);
        if(!lock || !parserDiagnostics) throw new Error("Board parser is unavailable");
        const snapshot = await lock.refresh();
        if(snapshot.boardType !== boardType) throw new Error("Saved device board type changed");
        if(device?.assignedPlant)
          void topicHub.publish([`plant/${device.assignedPlant}`], device.assignedPlant)
            .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish assigned plant refresh"));
        await resyncParserBoard(parserDiagnostics.url, parserDiagnostics.secret,
          (await pool.query<{ name: string }>("SELECT name FROM boards WHERE id = $1::bigint", [input.boardId])).rows[0]?.name ?? "",
          input.boardId);
        return reply.code(id ? 200 : 201).send({ status: "accepted", persisted: true, id: deviceId, parser: "reinitializing" });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Device was saved but board reinitialization was not accepted");
        return reply.code(502).send({ status: "partial_failure", persisted: true, id: deviceId,
          error: { code: "parser", message: "Device was saved, but board reinitialization was not accepted" } });
      }
    });
  };
  app.post("/internal/admin/devices", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const input = parseDeviceConfiguration(request.body);
    if(!input) return reply.code(400).send({ error: { code: "validation", message: "Invalid device configuration" } });
    return saveDevice(request, reply, input);
  });
  app.put<{ Params: { id: string } }>("/internal/admin/devices/:id", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const input = parseDeviceConfiguration(request.body);
    if(!validDatabaseId(request.params.id) || !input)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid device configuration" } });
    return saveDevice(request, reply, input, request.params.id);
  });
  const changeDevice = async (
    request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply,
    action: "enable" | "disable" | "delete" | "calibrate",
  ): Promise<FastifyReply> => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const id = request.params.id;
    const body = request.body === undefined ? {} : request.body;
    if(!validDatabaseId(id) || !isRecord(body) || Object.keys(body).some((key) =>
      action === "calibrate" ? !["calibrationLow", "calibrationHigh"].includes(key) : true))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid device operation" } });
    if(action === "calibrate" && (Object.keys(body).length !== 2 ||
      typeof body.calibrationLow !== "number" || !Number.isFinite(Math.fround(body.calibrationLow)) ||
      typeof body.calibrationHigh !== "number" || !Number.isFinite(Math.fround(body.calibrationHigh)) ||
      Math.fround(body.calibrationLow) === Math.fround(body.calibrationHigh)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid sensor calibration" } });
    let initial: { boardId: string | null } | undefined;
    try { initial = (await pool.query<{ boardId: string | null }>(
      "SELECT board_id::text AS \"boardId\" FROM devices WHERE id = $1::bigint AND deleted_at IS NULL", [id])).rows[0]; }
    catch(error) { await databaseFailure(request, reply, error); return reply; }
    if(!initial) return reply.code(404).send({ error: { code: "not_found", message: "Active device not found" } });
    if(!initial.boardId) return reply.code(409).send({ error: { code: "conflict", message: "Device has no board" } });
    const boardId = initial.boardId;
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    return configurationCache.withBoardLock(boardId, async (refresh, invalidate) => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let device: { name: string; type: string; enabled: boolean; boardName: string; serialBus: number;
        expanderBoard: number; port: number | null; relay: number | null; heaterStageCount: number | null;
        assignedPlant: string | null; assignedZone: string | null } | undefined;
      let configuredBeforeChange = false;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        device = (await client.query<NonNullable<typeof device>>(`
          SELECT d.name, d.device_type AS type, d.enabled, b.name AS "boardName", d.serial_bus AS "serialBus",
            d.expander_board AS "expanderBoard", d.port, d.relay, d.heater_stage_count AS "heaterStageCount",
            d.assigned_plant_id::text AS "assignedPlant", d.assigned_zone_id::text AS "assignedZone"
          FROM devices d JOIN boards b ON b.id = d.board_id
          WHERE d.id = $1::bigint AND d.board_id = $2::bigint AND d.deleted_at IS NULL
            AND b.deleted_at IS NULL FOR UPDATE OF d, b
        `, [id, boardId])).rows[0];
        if(!device) throw new ZoneManagementConflict("Device or board assignment changed");
        if(action === "disable" || action === "delete")
        {
          const deviceNumber = Number(id);
          if(Number.isSafeInteger(deviceNumber) && deviceNumber > 0)
          {
            try { configuredBeforeChange = deviceInSnapshot(device.type, deviceNumber, await refresh()); }
            catch(error)
            {
              request.log.warn({ boardId, code: error instanceof Error ? error.name : "UNKNOWN" },
                "Could not read the previous device snapshot before changing it");
            }
          }
        }
        if(action === "calibrate" && !["moisture_sensor", "water_level_sensor"].includes(device.type))
          throw new ZoneManagementConflict("Only moisture and water-level sensors can be calibrated");
        if(action === "calibrate")
          await client.query("UPDATE devices SET calibration_low = $2, calibration_high = $3, updated_at = now() WHERE id = $1::bigint",
            [id, Math.fround(body.calibrationLow as number), Math.fround(body.calibrationHigh as number)]);
        else if(action === "delete")
        {
          await client.query("UPDATE plant_water_pumps SET deleted_at = now() WHERE pump_device_id = $1::bigint AND deleted_at IS NULL", [id]);
          await client.query(`UPDATE plants p SET watering_sync_pending = watering_sync_pending OR p.watering_enabled,
            updated_at = now() WHERE p.id IN (SELECT pw.plant_id FROM plant_water_pumps pw
              WHERE pw.pump_device_id = $1::bigint AND pw.deleted_at IS NOT NULL)
              OR p.id = $2::bigint`, [id, device.assignedPlant]);
          await client.query("UPDATE devices SET assigned_plant_id = NULL, assigned_zone_id = NULL, enabled = false, deleted_at = now(), updated_at = now() WHERE id = $1::bigint",
            [id]);
          await client.query(`UPDATE alerts SET closed_at = GREATEST(opened_at, now()), closing_reason = 'device_removed'
            WHERE device_id = $1::bigint AND closed_at IS NULL`, [id]);
        }
        else
        {
          const enabled = action === "enable";
          if(device.enabled === enabled)
          {
            await client.query("ROLLBACK");
            transaction = false;
            return reply.send({ status: "unchanged", persisted: true, id, enabled });
          }
          await client.query("UPDATE devices SET enabled = $2, updated_at = now() WHERE id = $1::bigint", [id, enabled]);
          if(!enabled)
          {
            await client.query(`UPDATE plants p SET watering_sync_pending = watering_sync_pending OR p.watering_enabled,
              updated_at = now() WHERE p.id = $1::bigint OR EXISTS (
                SELECT 1 FROM plant_water_pumps pw WHERE pw.plant_id = p.id AND pw.pump_device_id = $2::bigint AND pw.deleted_at IS NULL)`,
              [device.assignedPlant, id]);
          }
        }
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        let rolledBack = !transaction;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); rolledBack = true; }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Device operation rollback failed"); }
        }
        if(error instanceof ZoneManagementConflict && rolledBack)
          return reply.code(409).send({ error: { code: "conflict", message: error.message } });
        invalidate();
        request.log.error({ code: databaseErrorCode(error) }, "Device operation database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Device operation could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      if(!device) throw new Error("Missing changed device");
      void topicHub.publish(["environment", "plant", "dashboard", "diagnostics"])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish device operation refresh"));
      if(device.assignedPlant)
        void topicHub.publish([`plant/${device.assignedPlant}`], device.assignedPlant)
          .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish device plant refresh"));
      try
      {
        const snapshot = await refresh();
        if(!parserDiagnostics || snapshot.boardType === "window") throw new Error("Device board is unavailable");
        if(action === "disable" || action === "delete")
        {
          const deviceNumber = Number(id);
          if(!Number.isSafeInteger(deviceNumber) || deviceNumber <= 0 || deviceNumber > 4294967295)
            throw new Error("Device ID cannot be sent to the board");
          const remove = {
            moisture_sensor: ["plant.removePlant", deviceNumber],
            water_level_sensor: ["plant.removeWaterLevelSensor", deviceNumber],
            water_pump: ["plant.removePump", deviceNumber],
            valve: ["plant.removeValve", deviceNumber],
            humidity_temperature_sensor: ["environment.removeHumiditySensor", deviceNumber],
            luminosity_sensor: ["environment.removeLuminositySensor", deviceNumber],
            fan: ["environment.removeFan", deviceNumber], heater: ["environment.removeHeater", deviceNumber],
            humidifier: ["environment.removeHumidifier", deviceNumber], light: ["environment.removeLight", deviceNumber],
          } as const;
          const mapping = remove[device.type as keyof typeof remove];
          if(!mapping) throw new Error("Unsupported device type");
          if(configuredBeforeChange)
            await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, device.boardName,
              formatCommand(mapping[0], mapping[1]).slice(0, -1), boardId);
        }
        await resyncParserBoard(parserDiagnostics.url, parserDiagnostics.secret, device.boardName, boardId);
        return reply.send({ status: "accepted", persisted: true, id, parser: "reinitializing", action });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Device operation was saved but parser did not accept it");
        return reply.code(502).send({ status: "partial_failure", persisted: true, id,
          error: { code: "parser", message: "Device operation was saved, but the parser did not accept it" } });
      }
    });
  };
  for(const action of ["enable", "disable", "delete", "calibrate"] as const)
  {
    if(action === "delete")
      app.delete<{ Params: { id: string } }>(`/internal/admin/devices/:id`,
        (request, reply) => changeDevice(request, reply, action));
    else app.post<{ Params: { id: string } }>(`/internal/admin/devices/:id/${action}`,
      (request, reply) => changeDevice(request, reply, action));
  }
  app.delete<{ Params: { id: string } }>("/internal/admin/boards/:id", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid board ID" } });
    const operation = async () => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let board: { id: string; name: string } | undefined;
      let plantIds: string[] = [];
      let alertChanged = false;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const updated = await client.query<{ id: string; name: string }>(`
          UPDATE boards SET deleted_at = now(), updated_at = now()
          WHERE id = $1::bigint AND deleted_at IS NULL RETURNING id, name
        `, [request.params.id]);
        board = updated.rows[0];
        if(!board)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(404).send({ error: { code: "not_found", message: "Active board not found" } });
        }
        const plants = await client.query<{ id: string }>(`
          SELECT p.id FROM plants p WHERE p.deleted_at IS NULL AND (p.board_id = $1::bigint OR EXISTS (
            SELECT 1 FROM devices d WHERE d.board_id = $1::bigint AND d.assigned_plant_id = p.id AND d.deleted_at IS NULL
          ))
        `, [board.id]);
        plantIds = plants.rows.map((row) => row.id);
        await client.query(`
          UPDATE devices SET board_id = NULL,
            serial_bus = CASE WHEN device_type IN ('moisture_sensor', 'water_level_sensor', 'humidity_temperature_sensor', 'luminosity_sensor')
              THEN NULL ELSE serial_bus END,
            expander_board = CASE WHEN device_type IN ('moisture_sensor', 'water_level_sensor', 'humidity_temperature_sensor', 'luminosity_sensor')
              THEN NULL ELSE expander_board END,
            port = CASE WHEN device_type IN ('moisture_sensor', 'water_level_sensor', 'humidity_temperature_sensor', 'luminosity_sensor')
              THEN NULL ELSE port END,
            updated_at = now()
          WHERE board_id = $1::bigint
        `, [board.id]);
        const closed = await client.query(`
          UPDATE alerts SET closed_at = GREATEST(opened_at, now()), closing_reason = 'board_removed'
          WHERE board_id = $1::bigint AND closed_at IS NULL
            AND (parser_disconnection_board IS NOT NULL OR parser_inactive_board IS NOT NULL)
        `, [board.id]);
        alertChanged = Boolean(closed.rowCount);
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Board removal rollback failed"); }
        }
        await databaseFailure(request, reply, error);
        return reply;
      }
      finally { client?.release(discard); }
      if(!board) throw new Error("Missing removed board");
      configurationCache?.maintenance(board.id, true);
      const topics = ["diagnostics", "plant", "environment", "dashboard", ...(alertChanged ? ["alert"] : [])];
      void topicHub.publish(topics).catch((error: unknown) => request.log.error({ err: error }, "Failed to publish board removal refresh"));
      for(const plantId of plantIds)
        void topicHub.publish([`plant/${plantId}`], plantId)
          .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant removal refresh"));
      try
      {
        if(!parserDiagnostics) throw new Error("Parser command API is not configured");
        await setParserMaintenance(parserDiagnostics.url, parserDiagnostics.secret, board.name, true, board.id);
        return { id: board.id, deleted: true, parser: "disabled" };
      }
      catch(error)
      {
        request.log.warn({ boardId: board.id, code: error instanceof Error ? error.name : "UNKNOWN" },
          "Board was removed but parser disconnection was not confirmed");
        return reply.code(502).send({ status: "partial_failure", persisted: true, id: board.id,
          error: { code: "parser", message: "Board was removed, but parser disconnection was not confirmed" } });
      }
    };
    return configurationCache ? configurationCache.withBoardLock(request.params.id, operation) : operation();
  });
  // Synchronizes a running board with its last committed configuration: reload the
  // snapshot under the board lock first so the parser can never fetch an
  // uncommitted or stale plan, then ask the parser to reinitialize the board.
  app.post<{ Params: { id: string } }>("/internal/admin/boards/:id/resync", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid board ID" } });
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser command API is not configured" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "unavailable", message: "Board configuration cache is not configured" } });
    let board: { id: string; name: string } | undefined;
    try
    {
      board = (await pool.query<{ id: string; name: string }>(`
        SELECT id, name FROM boards
        WHERE id = $1::bigint AND deleted_at IS NULL AND enabled AND NOT maintenance_disabled
      `, [request.params.id])).rows[0];
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!board)
      return reply.code(404).send({ error: { code: "not_found", message: "Active, enabled board not found" } });
    const target = board;
    const diagnostics = parserDiagnostics;
    return configurationCache.withBoardLock(target.id, async (refresh) => {
      let commandCount: number;
      try { commandCount = (await refresh()).commands.length; }
      catch(error)
      {
        request.log.error({ boardId: target.id, code: error instanceof Error ? error.name : "UNKNOWN" },
          "Board configuration reload failed before resync");
        return reply.code(503).send({ error: { code: "unavailable", message: "Board configuration is unavailable" } });
      }
      try
      {
        await resyncParserBoard(diagnostics.url, diagnostics.secret, target.name, target.id);
        return reply.code(202).send({ status: "accepted", boardId: target.id, commands: commandCount });
      }
      catch(error) { return parserRequestFailure(request, reply, error, "board resync"); }
    });
  });
  app.get<{ Querystring: Record<string, unknown> }>("/internal/admin/users", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    const query = request.query;
    if(!isRecord(query) || Object.keys(query).some((key) => key !== "before") ||
      (query.before !== undefined && !validDatabaseId(query.before)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid user cursor" } });
    try
    {
      const { rows } = await pool.query<{ id: string; name: string; enabled: boolean; role: "ADMIN" | "USER" | null }>(`
        SELECT u.id, u.display_name AS name, u.enabled,
          CASE WHEN bool_or(r.code = 'ADMIN') THEN 'ADMIN' WHEN bool_or(r.code = 'USER') THEN 'USER' END AS role
        FROM app_users u LEFT JOIN user_roles ur ON ur.user_id = u.id AND ur.deleted_at IS NULL
          LEFT JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL
        WHERE u.deleted_at IS NULL AND ($1::bigint IS NULL OR u.id < $1::bigint)
        GROUP BY u.id ORDER BY u.id DESC LIMIT 51
      `, [query.before ?? null]);
      const users = rows.slice(0, 50);
      const last = users.at(-1);
      if(rows.length > 50 && !last) throw new Error("Missing user pagination cursor");
      return { users, nextBefore: rows.length > 50 && last ? last.id : null };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  async function changeUser(
    request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply,
    action: "role" | "disable" | "enable" | "delete",
  )
  {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid user ID" } });
    const body = request.body;
    if(action === "role" && (!isRecord(body) || Object.keys(body).length !== 1 ||
      (body.role !== "ADMIN" && body.role !== "USER")))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid user role" } });
    const role = action === "role" && isRecord(body) && (body.role === "ADMIN" || body.role === "USER")
      ? body.role : undefined;
    let client: pg.PoolClient | undefined;
    let transaction = false;
    let discard = false;
    try
    {
      client = await pool.connect();
      await client.query("BEGIN");
      transaction = true;
      await client.query("SELECT pg_advisory_xact_lock(20261227, 2)");
      const authorized = await client.query<{ allowed: boolean }>(`
        SELECT EXISTS (SELECT 1 FROM app_users u JOIN user_roles ur ON ur.user_id = u.id
          JOIN roles r ON r.id = ur.role_id
          WHERE u.id = $1::bigint AND u.enabled AND u.deleted_at IS NULL
            AND ur.deleted_at IS NULL AND r.deleted_at IS NULL AND r.code = 'ADMIN') AS allowed
      `, [userId]);
      if(authorized.rows[0]?.allowed !== true)
      {
        await client.query("ROLLBACK");
        transaction = false;
        return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
      }
      const current = await client.query<{ id: string; enabled: boolean; admin: boolean }>(`
        SELECT u.id, u.enabled, EXISTS (
          SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
          WHERE ur.user_id = u.id AND ur.deleted_at IS NULL AND r.deleted_at IS NULL AND r.code = 'ADMIN'
        ) AS admin FROM app_users u WHERE u.id = $1::bigint AND u.deleted_at IS NULL FOR UPDATE
      `, [request.params.id]);
      const target = current.rows[0];
      if(!target)
      {
        await client.query("ROLLBACK");
        transaction = false;
        return reply.code(404).send({ error: { code: "not_found", message: "Active user not found" } });
      }
      if(target.enabled && target.admin && (action === "disable" || action === "delete" || role === "USER"))
      {
        const admins = await client.query<{ count: number }>(`
          SELECT count(DISTINCT u.id)::integer AS count FROM app_users u
          JOIN user_roles ur ON ur.user_id = u.id AND ur.deleted_at IS NULL
          JOIN roles r ON r.id = ur.role_id AND r.deleted_at IS NULL AND r.code = 'ADMIN'
          WHERE u.enabled AND u.deleted_at IS NULL
        `);
        if((admins.rows[0]?.count ?? 0) <= 1)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "last_admin", message: "At least one enabled ADMIN is required" } });
        }
      }
      if(action === "role")
      {
        const roles = await client.query<{ id: string }>(`
          INSERT INTO roles (code) VALUES ($1) ON CONFLICT (code) WHERE deleted_at IS NULL
          DO UPDATE SET code = EXCLUDED.code RETURNING id
        `, [role]);
        const roleId = roles.rows[0]?.id;
        if(!roleId) throw new Error("Missing assigned role");
        await client.query(`UPDATE user_roles SET deleted_at = now()
          WHERE user_id = $1::bigint AND role_id IN (SELECT id FROM roles WHERE code IN ('ADMIN', 'USER'))
            AND deleted_at IS NULL`, [target.id]);
        await client.query(`INSERT INTO user_roles (user_id, role_id, deleted_at) VALUES ($1::bigint, $2::bigint, NULL)
          ON CONFLICT (user_id, role_id) DO UPDATE SET deleted_at = NULL`, [target.id, roleId]);
        await client.query("UPDATE app_users SET updated_at = now() WHERE id = $1::bigint", [target.id]);
      }
      else if(action === "delete")
        await client.query("UPDATE app_users SET deleted_at = now(), updated_at = now() WHERE id = $1::bigint", [target.id]);
      else
        await client.query("UPDATE app_users SET enabled = $2, updated_at = now() WHERE id = $1::bigint",
          [target.id, action === "enable"]);
      await client.query("COMMIT");
      transaction = false;
      return action === "role" ? { id: target.id, role } : action === "delete"
        ? { id: target.id, deleted: true } : { id: target.id, enabled: action === "enable" };
    }
    catch(error)
    {
      discard = true;
      if(transaction && client)
      {
        try { await client.query("ROLLBACK"); }
        catch(rollbackError) { request.log.error({ err: rollbackError }, "User update rollback failed"); }
      }
      await databaseFailure(request, reply, error);
      return reply;
    }
    finally { client?.release(discard); }
  }
  app.put<{ Params: { id: string } }>("/internal/admin/users/:id/role", (request, reply) => changeUser(request, reply, "role"));
  app.post<{ Params: { id: string } }>("/internal/admin/users/:id/disable", (request, reply) => changeUser(request, reply, "disable"));
  app.post<{ Params: { id: string } }>("/internal/admin/users/:id/enable", (request, reply) => changeUser(request, reply, "enable"));
  app.delete<{ Params: { id: string } }>("/internal/admin/users/:id", (request, reply) => changeUser(request, reply, "delete"));
  const diagnostics = [
    { path: "connections", table: "connection_events", time: "at",
      columns: "id, device AS board, path, event, at" },
    { path: "unparsed", table: "unparsed_messages", time: "received_at",
      columns: `id, device AS board, path, line, replace(encode(raw_line, 'base64'), chr(10), '') AS "rawLineBase64",
        reason, gap_ms AS "gapMs", chunk_bytes AS "chunkBytes", received_at AS "receivedAt"` },
    { path: "errors", table: "device_errors", time: "received_at",
      columns: `id, device AS board, scope, code, description, plant, plant_sensor_id::text AS "sensorId", pump,
        target_type AS "targetType", target::text AS "targetId",
        target_is_database_id AS "targetIdIsDatabaseId", detail,
        received_at AS "receivedAt", cleared_at AS "clearedAt",
        (SELECT r.failure FROM parser_error_reconciliation_receipts r WHERE r.error_id = device_errors.id)
          AS "reconciliationFailure"` },
  ] as const;
  for(const diagnostic of diagnostics)
  {
    app.get<{ Querystring: Record<string, unknown> }>(`/internal/admin/diagnostics/${diagnostic.path}`, async (request, reply) => {
      const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
      if(userId === null) return reply;
      const query = request.query;
      if(!query || typeof query !== "object" || Array.isArray(query) ||
        Object.keys(query).some((key) => key !== "board" && key !== "before") ||
        (query.board !== undefined && (typeof query.board !== "string" || !query.board.trim() || query.board.includes("\0"))) ||
        (query.before !== undefined && !validDatabaseId(query.before)))
        return reply.code(400).send({ error: { code: "validation", message: "Invalid diagnostics filter" } });
      try
      {
        const { rows } = await pool.query<{ id: string | null; validCursor: boolean } & Record<string, unknown>>(`
          WITH cursor_row AS (
            SELECT ${diagnostic.time}, id FROM ${diagnostic.table}
            WHERE id = $2::bigint AND ($1::text IS NULL OR device = $1)
          ), validation AS (
            SELECT $2::bigint IS NULL OR EXISTS (SELECT 1 FROM cursor_row) AS valid
          )
          SELECT page.*, validation.valid AS "validCursor"
          FROM validation LEFT JOIN LATERAL (
            SELECT ${diagnostic.columns} FROM ${diagnostic.table}
            WHERE ($1::text IS NULL OR device = $1)
              AND ($2::bigint IS NULL OR (${diagnostic.time}, id) < (SELECT ${diagnostic.time}, id FROM cursor_row))
            ORDER BY ${diagnostic.time} DESC, id DESC LIMIT 51
          ) page ON true
        `, [query.board ?? null, query.before ?? null]);
        if(rows[0]?.validCursor !== true)
          return reply.code(400).send({ error: { code: "validation", message: "Invalid diagnostics cursor" } });
        const items = rows.filter((row) => row.id !== null).slice(0, 50).map(({ validCursor: _validCursor, ...item }) => item);
        const last = items.at(-1);
        return { items, nextBefore: rows.length > 50 && last ? last.id : null };
      }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
    });
  }
  app.get("/internal/admin/inventory", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
    if(userId === null) return reply;
    try
    {
      const { rows } = await pool.query<{ kind: "board" | "device"; item: Record<string, unknown> }>(`
        SELECT 'board' AS kind, b.id AS sort_id,
          json_build_object('id', b.id::text, 'name', b.name, 'type', b.board_type, 'portPath', b.port_path,
            'baudRate', b.baud_rate, 'enabled', b.enabled, 'maintenanceDisabled', b.maintenance_disabled,
            'plantReadIntervalSeconds', b.plant_read_interval_seconds,
            'relayExpanders', COALESCE((SELECT json_agg(json_build_object(
              'serialBus', e.serial_bus, 'expanderBoard', e.expander_board, 'count', e.relay_count)
              ORDER BY e.serial_bus, e.expander_board) FROM board_relay_expanders e WHERE e.board_id = b.id), '[]'::json),
            'connectionState', NULL,
            'lastConfigurationState', (SELECT state FROM board_configuration_events
              WHERE device = b.name ORDER BY id DESC LIMIT 1),
            'lastConfigurationAt', (SELECT received_at FROM board_configuration_events
              WHERE device = b.name ORDER BY id DESC LIMIT 1),
            'lastInitializationState', init.state, 'lastInitializationAt', init.observed_at) AS item
        FROM boards b LEFT JOIN parser_initialization_status init ON init.board_id = b.id
        WHERE b.deleted_at IS NULL
        UNION ALL
        SELECT 'device' AS kind, d.id AS sort_id,
          json_build_object(
            'id', d.id::text, 'name', d.name, 'type', d.device_type, 'boardId', d.board_id::text,
            'boardName', b.name, 'noBoard', b.id IS NULL OR b.deleted_at IS NOT NULL,
            'hardwareUnassigned', CASE WHEN d.device_type IN
              ('moisture_sensor', 'water_level_sensor', 'humidity_temperature_sensor', 'luminosity_sensor')
              THEN b.id IS NULL OR b.deleted_at IS NOT NULL OR d.serial_bus IS NULL
                OR d.expander_board IS NULL OR d.port IS NULL
                OR (d.assigned_plant_id IS NOT NULL AND (p.board_id IS NULL OR d.board_id IS DISTINCT FROM p.board_id))
                OR (d.assigned_zone_id IS NOT NULL AND (z.board_id IS NULL OR d.board_id IS DISTINCT FROM z.board_id)) END,
            'enabled', d.enabled, 'disabled', NOT d.enabled OR b.id IS NULL OR b.deleted_at IS NOT NULL
              OR NOT COALESCE(b.enabled, false) OR COALESCE(b.maintenance_disabled, false),
            'deviceNumber', d.device_number, 'serialBus', d.serial_bus, 'expanderBoard', d.expander_board,
            'port', d.port, 'relay', d.relay, 'sensorModel', d.sensor_model, 'i2cAddress', d.i2c_address,
            'calibrationLow', d.calibration_low, 'calibrationHigh', d.calibration_high,
            'heaterStageCount', d.heater_stage_count, 'stage2SerialBus', d.stage2_serial_bus,
            'stage2ExpanderBoard', d.stage2_expander_board, 'stage2Relay', d.stage2_relay,
            'plantId', p.id::text, 'plantName', p.name, 'plantDeletedAt', p.deleted_at,
            'zoneId', z.id::text, 'zoneName', z.name, 'zoneDeletedAt', z.deleted_at,
            'pumpPlants', COALESCE((SELECT json_agg(json_build_object(
              'id', pp.id::text, 'name', pp.name, 'deletedAt', pp.deleted_at) ORDER BY pp.id)
              FROM plant_water_pumps pw JOIN plants pp ON pp.id = pw.plant_id
              WHERE pw.pump_device_id = d.id AND pw.deleted_at IS NULL), '[]'::json),
            'lastReading', CASE d.device_type
              WHEN 'moisture_sensor' THEN (SELECT json_build_object(
                'id', m.id::text, 'kind', 'moisture', 'value', m.value,
                'moisturePercent', m.moisture_percent, 'wateringAttempt', m.watering_attempt,
                'deviceTime', m.device_time::text, 'receivedAt', m.received_at
              ) FROM plant_moisture m WHERE m.sensor_id = d.id AND m.received_at <= transaction_timestamp()
                ORDER BY m.received_at DESC, m.id DESC LIMIT 1)
              WHEN 'water_level_sensor' THEN (SELECT json_build_object(
                'id', r.id::text, 'kind', 'waterLevel', 'value', r.value,
                'deviceTime', r.device_time::text, 'receivedAt', r.received_at
              ) FROM water_level_readings r
                WHERE r.board_id = d.board_id AND r.sensor_number = d.device_number
                  AND r.received_at <= transaction_timestamp()
                ORDER BY r.received_at DESC, r.id DESC LIMIT 1)
              WHEN 'humidity_temperature_sensor' THEN (
                SELECT json_build_object(
                  'id', reading.id::text, 'kind', reading.kind, 'value', reading.value,
                  'deviceTime', reading.device_time::text, 'receivedAt', reading.received_at
                ) FROM (
                  SELECT t.id, 'temperature'::text AS kind, t.value, t.device_time, t.received_at
                  FROM temperature t WHERE t.device = b.name AND t.sensor = d.device_number
                    AND t.received_at <= transaction_timestamp()
                  UNION ALL
                  SELECT h.id, 'humidity'::text AS kind, h.value, h.device_time, h.received_at
                  FROM humidity h WHERE h.device = b.name AND h.sensor = d.device_number
                    AND h.received_at <= transaction_timestamp()
                ) reading ORDER BY reading.received_at DESC, reading.id DESC LIMIT 1
              )
              WHEN 'luminosity_sensor' THEN (SELECT json_build_object(
                'id', l.id::text, 'kind', 'luminosity', 'value', l.value,
                'deviceTime', l.device_time::text, 'receivedAt', l.received_at
              ) FROM luminosity l
                WHERE l.device = b.name AND l.sensor = d.device_number
                  AND l.received_at <= transaction_timestamp()
                ORDER BY l.received_at DESC, l.id DESC LIMIT 1)
            END
          ) AS item
        FROM devices d LEFT JOIN boards b ON b.id = d.board_id
          LEFT JOIN plants p ON p.id = d.assigned_plant_id LEFT JOIN zones z ON z.id = d.assigned_zone_id
        WHERE d.deleted_at IS NULL
        ORDER BY kind, sort_id
      `);
      let parserDiagnosticsState: "available" | "unavailable" | "not_configured" = "not_configured";
      let liveBoards: ParserSnapshot["boards"] = [];
      if(parserDiagnostics)
      {
        try
        {
          liveBoards = (await readParserDiagnostics(parserDiagnostics.url, parserDiagnostics.secret)).boards;
          parserDiagnosticsState = "available";
        }
        catch(error)
        {
          parserDiagnosticsState = "unavailable";
          request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Inventory parser diagnostics unavailable");
        }
      }
      const liveById = new Map(liveBoards.filter((board) => board.boardId).map((board) => [board.boardId, board]));
      return {
        parserDiagnosticsState,
        boards: rows.filter((row) => row.kind === "board").map((row) => {
          if(typeof row.item.id !== "string" || typeof row.item.name !== "string")
            throw new Error("Invalid board inventory row");
          const candidate = liveById.get(row.item.id);
          const live = candidate?.device === row.item.name ? candidate : undefined;
          return { ...row.item, connectionState: live?.status ?? null, initializationState: live?.initialization ?? null,
            outputStatus: live?.outputStatus ?? null, wasConnected: live?.wasConnected ?? null,
            parserMaintenanceDisabled: live?.maintenanceDisabled ?? null };
        }),
        devices: rows.filter((row) => row.kind === "device").map((row) => row.item),
      };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>(
    "/internal/admin/devices/:id/errors", async (request, reply) => {
      const userId = await authorize(request, reply, pool, websiteSecret, "ADMIN");
      if(userId === null) return reply;
      const { id } = request.params;
      const query = request.query;
      if(!validDatabaseId(id) || !isRecord(query) || Object.keys(query).some((key) => key !== "before") ||
        (query.before !== undefined && !validDatabaseId(query.before)))
        return reply.code(400).send({ error: { code: "validation", message: "Invalid device error history request" } });
      try
      {
        const { rows } = await pool.query<{
          deviceExists: boolean; validCursor: boolean; id: string | null;
        } & Record<string, unknown>>(`
          WITH selected_device AS (
            SELECT id, device_type FROM devices WHERE id = $1::bigint
          ), matched_errors AS (
            SELECT e.* FROM device_errors e CROSS JOIN selected_device d
            WHERE (d.device_type = 'moisture_sensor' AND e.scope = 'plant' AND e.plant_sensor_id = d.id)
              OR (e.scope = 'environment' AND e.target_is_database_id AND e.target = d.id
                AND e.target_type = CASE d.device_type
                  WHEN 'water_level_sensor' THEN 'waterLevelSensor'
                  WHEN 'fan' THEN 'fan'
                  WHEN 'heater' THEN 'heater'
                  WHEN 'humidifier' THEN 'humidifier'
                  WHEN 'humidity_temperature_sensor' THEN 'humidityTempSensor'
                  WHEN 'luminosity_sensor' THEN 'luminositySensor'
                  WHEN 'light' THEN 'light'
                END)
          ), cursor_row AS (
            SELECT received_at, id FROM matched_errors WHERE id = $2::bigint
          ), validation AS (
            SELECT EXISTS (SELECT 1 FROM selected_device) AS device_exists,
              $2::bigint IS NULL OR EXISTS (SELECT 1 FROM cursor_row) AS valid
          )
          SELECT validation.device_exists AS "deviceExists", validation.valid AS "validCursor",
            page.id::text AS id, page.device AS board, page.scope, page.code, page.description, page.plant,
            page.plant_sensor_id::text AS "sensorId", page.pump, page.target_type AS "targetType",
            page.target::text AS "targetId", page.target_is_database_id AS "targetIdIsDatabaseId", page.detail,
            page.received_at AS "receivedAt", page.cleared_at AS "clearedAt",
            (SELECT r.failure FROM parser_error_reconciliation_receipts r WHERE r.error_id = page.id)
              AS "reconciliationFailure"
          FROM validation LEFT JOIN LATERAL (
            SELECT * FROM matched_errors e
            WHERE ($2::bigint IS NULL OR (e.received_at, e.id) < (SELECT received_at, id FROM cursor_row))
            ORDER BY e.received_at DESC, e.id DESC LIMIT 51
          ) page ON true
        `, [id, query.before ?? null]);
        if(rows[0]?.deviceExists !== true)
          return reply.code(404).send({ error: { code: "not_found", message: "Device not found" } });
        if(rows[0]?.validCursor !== true)
          return reply.code(400).send({ error: { code: "validation", message: "Invalid device error history cursor" } });
        const items = rows.filter((row) => row.id !== null).slice(0, 50).map(({ deviceExists: _deviceExists,
          validCursor: _validCursor, ...item }) => item);
        const last = items.at(-1);
        return { items, nextBefore: rows.length > 50 && last ? last.id : null };
      }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
    });
  app.get("/internal/environment/config", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    try
    {
      const { rows } = await pool.query<{ kind: "zone" | "window" | "alarm"; item: Record<string, unknown> }>(`
        SELECT 'zone' AS kind, z.id AS sort_id, json_build_object(
          'id', z.id::text, 'name', z.name, 'number', z.zone_number,
          'boardId', z.board_id::text, 'boardName', b.name,
          'disabled', b.id IS NULL OR b.deleted_at IS NOT NULL OR NOT COALESCE(b.enabled, false)
            OR COALESCE(b.maintenance_disabled, false), 'connectionState', NULL,
          'sensors', COALESCE((SELECT json_agg(json_build_object(
            'id', d.id::text, 'name', d.name, 'type', d.device_type, 'enabled', d.enabled,
            'boardId', d.board_id::text, 'serialBus', d.serial_bus, 'expanderBoard', d.expander_board, 'port', d.port,
            'hardwareUnassigned', sb.id IS NULL OR sb.deleted_at IS NOT NULL OR z.board_id IS NULL
              OR d.board_id IS DISTINCT FROM z.board_id OR d.serial_bus IS NULL
              OR d.expander_board IS NULL OR d.port IS NULL
          ) ORDER BY d.id) FROM devices d LEFT JOIN boards sb ON sb.id = d.board_id
            WHERE d.assigned_zone_id = z.id AND d.deleted_at IS NULL
              AND d.device_type IN ('humidity_temperature_sensor', 'luminosity_sensor')), '[]'::json),
          'settings', json_build_object(
            'dayCoolOn', z.day_cool_on, 'dayCoolOff', z.day_cool_off,
            'nightCoolOn', z.night_cool_on, 'nightCoolOff', z.night_cool_off,
            'dayHeatOn', z.day_heat_on, 'dayHeatOff', z.day_heat_off,
            'nightHeatOn', z.night_heat_on, 'nightHeatOff', z.night_heat_off,
            'stage2Differential', z.stage2_temperature_differential, 'stage2DelaySeconds', z.stage2_delay_seconds,
            'dayHumidityTarget', z.day_humidity_target, 'nightHumidityTarget', z.night_humidity_target,
            'lightThreshold', z.light_threshold, 'lightIntervalMs', z.light_interval_ms::text,
            'climateIntervalMs', z.climate_interval_ms::text, 'automaticCooling', z.automatic_cooling,
            'automaticHeating', z.automatic_heating, 'automaticHumidity', z.automatic_humidity,
            'automaticLighting', z.automatic_lighting, 'lightingMode', z.lighting_mode,
            'multiStageHeating', z.multi_stage_heating),
          'schedules', COALESCE((SELECT json_agg(json_build_object(
            'type', s.schedule_type, 'mode', s.mode, 'manualDayStart', s.manual_day_start::text,
            'manualNightStart', s.manual_night_start::text) ORDER BY s.schedule_type)
            FROM zone_schedules s WHERE s.zone_id = z.id), '[]'::json),
          'effectiveSchedules', COALESCE((SELECT json_agg(json_build_object(
            'date', to_char((transaction_timestamp() AT TIME ZONE 'UTC')::date, 'YYYY-MM-DD'),
            'type', s.schedule_type, 'mode', s.mode,
            'dayStart', CASE
              WHEN s.mode = 'manual' AND s.manual_day_start IS NOT NULL AND s.manual_night_start IS NOT NULL
                THEN to_char(s.manual_day_start, 'HH24:MI')
              WHEN s.mode = 'automatic' AND sun.usable
                THEN to_char(sun.sunrise AT TIME ZONE 'UTC', 'HH24:MI')
            END,
            'nightStart', CASE
              WHEN s.mode = 'manual' AND s.manual_day_start IS NOT NULL AND s.manual_night_start IS NOT NULL
                THEN to_char(s.manual_night_start, 'HH24:MI')
              WHEN s.mode = 'automatic' AND sun.usable
                THEN to_char(sun.sunset AT TIME ZONE 'UTC', 'HH24:MI')
            END,
            'source', CASE
              WHEN s.mode = 'manual' AND s.manual_day_start IS NOT NULL AND s.manual_night_start IS NOT NULL THEN 'manual'
              WHEN s.mode = 'automatic' AND sun.usable THEN 'sunrise_sunset'
            END,
            'status', CASE
              WHEN s.mode = 'manual' AND s.manual_day_start IS NOT NULL AND s.manual_night_start IS NOT NULL
                OR s.mode = 'automatic' AND sun.usable THEN 'resolved'
              ELSE 'unavailable'
            END
          ) ORDER BY s.schedule_type)
            FROM zone_schedules s
            LEFT JOIN LATERAL (
              SELECT st.sunrise, st.sunset,
                COALESCE(st.sun_status = 'normal' AND st.sunrise IS NOT NULL AND st.sunset IS NOT NULL
                  AND st.sunrise < st.sunset AND st.sunset - st.sunrise < interval '24 hours'
                  AND st.sunrise >= ((transaction_timestamp() AT TIME ZONE 'UTC')::date::timestamp AT TIME ZONE 'UTC')
                    - interval '1 day'
                  AND st.sunset < ((transaction_timestamp() AT TIME ZONE 'UTC')::date::timestamp AT TIME ZONE 'UTC')
                    + interval '2 days', false) AS usable
              FROM sun_times st
              WHERE st.day = (transaction_timestamp() AT TIME ZONE 'UTC')::date
                AND st.lat = $1::double precision AND st.lng = $2::double precision
              LIMIT 1
            ) sun ON true
            WHERE s.zone_id = z.id), '[]'::json),
          'lastReportedMeasurements', json_build_object(
            'temperature', (SELECT json_build_object('value', t.value, 'device', t.device, 'zoneNumber', t.zone,
              'deviceTime', t.device_time::text, 'receivedAt', t.received_at, 'live', NULL)
              FROM temperature t WHERE t.zone_id = z.id AND t.received_at <= transaction_timestamp()
              ORDER BY t.received_at DESC, t.id DESC LIMIT 1),
            'humidity', (SELECT json_build_object('value', h.value, 'device', h.device, 'zoneNumber', h.zone,
              'deviceTime', h.device_time::text, 'receivedAt', h.received_at, 'live', NULL)
              FROM humidity h WHERE h.zone_id = z.id AND h.received_at <= transaction_timestamp()
              ORDER BY h.received_at DESC, h.id DESC LIMIT 1),
            'luminosity', (SELECT json_build_object('value', l.value, 'device', l.device, 'zoneNumber', l.zone,
              'deviceTime', l.device_time::text, 'receivedAt', l.received_at, 'live', NULL)
              FROM luminosity l WHERE l.zone_id = z.id AND l.received_at <= transaction_timestamp()
              ORDER BY l.received_at DESC, l.id DESC LIMIT 1)),
          'lastReportedEquipment', COALESCE((SELECT json_agg(json_build_object(
            'type', e.equipment, 'state', e.state, 'stage', e.stage, 'boardId', e.board_id::text,
            'zoneNumber', e.zone_number, 'deviceTime', e.device_time::text, 'receivedAt', e.received_at,
            'live', NULL) ORDER BY e.equipment) FROM (
              SELECT DISTINCT ON (r.equipment) r.equipment, r.state, r.stage, r.board_id, r.zone_number,
                r.device_time, r.received_at
              FROM equipment_state_readings r WHERE r.zone_id = z.id AND r.received_at <= transaction_timestamp()
              ORDER BY r.equipment, r.received_at DESC, r.id DESC
            ) e), '[]'::json)
        ) AS item FROM zones z LEFT JOIN boards b ON b.id = z.board_id WHERE z.deleted_at IS NULL
        UNION ALL
        SELECT 'window' AS kind, wb.board_id AS sort_id, json_build_object(
          'boardId', wb.board_id::text, 'boardName', b.name, 'zoneId', wb.zone_id::text,
          'zoneDeletedAt', z.deleted_at, 'returnToAutomatic', wb.return_to_automatic,
          'disabled', NOT b.enabled OR b.maintenance_disabled, 'connectionState', NULL,
          'settings', COALESCE((SELECT json_agg(json_build_object(
            'position', ws.position, 'automaticOpen', ws.automatic_open, 'automaticClose', ws.automatic_close,
            'openTemperature', ws.open_temperature, 'closeTemperature', ws.close_temperature) ORDER BY ws.position)
            FROM window_settings ws WHERE ws.board_id = wb.board_id), '[]'::json),
          'lastReported', json_build_object(
            'live', NULL,
            'automatic', (SELECT json_build_object(
              'frontOpen', r.front_open, 'frontClose', r.front_close,
              'sideOpen', r.side_open, 'sideClose', r.side_close,
              'topOpen', r.top_open, 'topClose', r.top_close,
              'deviceTime', r.device_time::text, 'receivedAt', r.received_at)
              FROM window_automatic_readings r WHERE r.board_id = b.id AND r.received_at >= b.created_at
              ORDER BY r.received_at DESC, r.id DESC LIMIT 1),
            'positions', COALESCE((SELECT json_agg(json_build_object(
              'position', r.position, 'state', r.state, 'deviceTime', r.device_time::text, 'receivedAt', r.received_at)
              ORDER BY r.position) FROM (
                SELECT DISTINCT ON (p.position) p.position, p.state, p.device_time, p.received_at
                FROM window_position_readings p WHERE p.board_id = b.id AND p.received_at >= b.created_at
                ORDER BY p.position, p.received_at DESC, p.id DESC
              ) r), '[]'::json))
        ) AS item FROM window_boards wb JOIN boards b ON b.id = wb.board_id
          LEFT JOIN zones z ON z.id = wb.zone_id WHERE b.deleted_at IS NULL
        UNION ALL
        SELECT 'alarm' AS kind, a.id AS sort_id, json_build_object(
          'id', a.id::text, 'name', a.name, 'measurement', a.measurement, 'zoneId', a.zone_id::text,
          'plantId', a.plant_id::text, 'lowValue', a.low_value, 'highValue', a.high_value, 'enabled', a.enabled,
          'evaluationIssue', CASE WHEN a.measurement = 'moisture' AND COALESCE((
            SELECT pm.moisture_percent IS NULL FROM plant_moisture pm WHERE pm.plant_id = a.plant_id
            ORDER BY pm.received_at DESC, pm.id DESC LIMIT 1
          ), true) THEN 'moisture_calibration_unavailable' END,
          'hasOpenAlert', EXISTS (SELECT 1 FROM alerts al WHERE al.alarm_id = a.id AND al.closed_at IS NULL)
        ) AS item FROM alarms a WHERE a.deleted_at IS NULL
        ORDER BY kind, sort_id
      `, [sunTimesSettings?.lat ?? null, sunTimesSettings?.lng ?? null]);
      let diagnosticsState: "available" | "unavailable" | "not_configured" = "not_configured";
      let boards: ParserSnapshot["boards"] = [];
      if(parserDiagnostics)
      {
        try
        {
          boards = (await readParserDiagnostics(parserDiagnostics.url, parserDiagnostics.secret)).boards;
          diagnosticsState = "available";
        }
        catch(error)
        {
          diagnosticsState = "unavailable";
          request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Environment parser diagnostics unavailable");
        }
      }
      const liveById = new Map(boards.filter((board) => board.boardId).map((board) => [board.boardId, board]));
      const attachBoardState = (item: Record<string, unknown>): Record<string, unknown> => {
        const candidate = typeof item.boardId === "string" ? liveById.get(item.boardId) : undefined;
        const live = typeof item.boardName === "string" && candidate?.device === item.boardName ? candidate : undefined;
        return { ...item, connectionState: live?.status ?? null, initializationState: live?.initialization ?? null,
          parserMaintenanceDisabled: live?.maintenanceDisabled ?? null };
      };
      return {
        diagnosticsState,
        zones: rows.filter((row) => row.kind === "zone").map((row) => attachBoardState(row.item)),
        windows: rows.filter((row) => row.kind === "window").map((row) => attachBoardState(row.item)),
        alarms: rows.filter((row) => row.kind === "alarm").map((row) => row.item),
      };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.post<{ Params: { id: string } }>("/internal/windows/:id/read-automatic", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id) ||
      (request.body !== undefined && (!isRecord(request.body) || Object.keys(request.body).length !== 0)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid window board request" } });
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser command API is not configured" } });
    let board: { name: string; enabled: boolean; maintenanceDisabled: boolean } | undefined;
    try
    {
      const { rows } = await pool.query<{ name: string; enabled: boolean; maintenanceDisabled: boolean }>(`
        SELECT b.name, b.enabled, b.maintenance_disabled AS "maintenanceDisabled"
        FROM window_boards wb JOIN boards b ON b.id = wb.board_id
        WHERE b.id = $1::bigint AND b.board_type = 'window' AND b.deleted_at IS NULL
      `, [request.params.id]);
      board = rows[0];
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!board) return reply.code(404).send({ error: { code: "not_found", message: "Window board not found" } });
    if(!board.enabled || board.maintenanceDisabled)
      return reply.code(409).send({ error: { code: "board-unavailable", message: "Window board is unavailable" } });
    try
    {
      const result = await requestParserTest(parserDiagnostics.url, parserDiagnostics.secret, board.name,
        formatCommand("window.readAutomatic").slice(0, -1), request.params.id);
      if(result.status === "reply" && (result.message.kind !== "windowAutomatic" ||
        !["frontOpen", "frontClose", "sideOpen", "sideClose", "topOpen", "topClose"]
          .every((key) => typeof result.message[key] === "boolean")))
        throw new ParserRequestError("unavailable", "Invalid window automatic state");
      return reply.code(parserTestStatus(result)).send(result);
    }
    catch(error) { return parserRequestFailure(request, reply, error, "window automatic state"); }
  });
  const changeWindow = async (
    request: FastifyRequest, boardId: string, position: "front" | "side" | "top",
    change: { kind: "mode"; automatic: boolean; action?: "open" | "close" | "stop" }
      | { kind: "temperatures"; open: number; close: number },
  ): Promise<{ statusCode: number; body: Record<string, unknown> }> => {
    if(!configurationCache)
      return { statusCode: 503, body: { error: { code: "configuration", message: "Board configuration cache is unavailable" } } };
    return configurationCache.withBoardLock(boardId, async (refresh, invalidate) => {
      let target: { name: string; enabled: boolean; maintenanceDisabled: boolean } | undefined;
      try
      {
        target = (await pool.query<{ name: string; enabled: boolean; maintenanceDisabled: boolean }>(`
          SELECT b.name, b.enabled, b.maintenance_disabled AS "maintenanceDisabled"
          FROM boards b JOIN window_boards wb ON wb.board_id = b.id
          JOIN window_settings ws ON ws.board_id = b.id AND ws.position = $2
          WHERE b.id = $1::bigint AND b.board_type = 'window' AND b.deleted_at IS NULL
        `, [boardId, position])).rows[0];
      }
      catch(error)
      {
        request.log.error({ code: databaseErrorCode(error) }, "Database operation failed");
        return { statusCode: 503, body: { error: { code: "database_unavailable", message: "Database operation failed" } } };
      }
      if(!target) return { statusCode: 404, body: { error: { code: "not_found", message: "Configured window not found" } } };
      if(!target.enabled || target.maintenanceDisabled)
        return { statusCode: 409, body: { error: { code: "board-unavailable", message: "Window board is unavailable" } } };
      let storedTemperatures: { open: number; close: number } | null = null;
      try
      {
        const updated = await pool.query<{ open: number | null; close: number | null }>(`
          UPDATE window_settings ws SET ${change.kind === "mode"
            ? "automatic_open = $3, automatic_close = $3"
            : "open_temperature = $3, close_temperature = $4"}, updated_at = now()
          FROM boards b WHERE ws.board_id = b.id AND b.id = $1::bigint AND ws.position = $2
            AND b.board_type = 'window' AND b.deleted_at IS NULL AND b.enabled AND NOT b.maintenance_disabled
          RETURNING ws.open_temperature AS open, ws.close_temperature AS close
        `, change.kind === "mode" ? [boardId, position, change.automatic] : [boardId, position, change.open, change.close]);
        if(updated.rowCount !== 1)
          return { statusCode: 409, body: { error: { code: "board-unavailable", message: "Window board is unavailable" } } };
        if(change.kind === "temperatures")
        {
          const row = updated.rows[0];
          if(!row || row.open === null || row.close === null || !Number.isFinite(row.open) || !Number.isFinite(row.close))
            throw new Error("Invalid stored window temperatures");
          storedTemperatures = { open: row.open, close: row.close };
        }
      }
      catch(error)
      {
        invalidate();
        request.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Window settings database outcome is unknown");
        return { statusCode: 503, body: { status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Window settings could not be saved or confirmed" } } };
      }
      void topicHub.publish(["environment"]).catch((error: unknown) =>
        request.log.error({ err: error }, "Failed to publish window mode refresh"));
      try { await refresh(); }
      catch(error)
      {
        request.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Saved window configuration refresh failed");
        return { statusCode: 502, body: { status: "partial_failure", persisted: true,
          error: { code: "configuration", message: "Window settings were saved, but board configuration could not be refreshed" } } };
      }
      if(!parserDiagnostics)
        return { statusCode: 502, body: { status: "partial_failure", persisted: true,
          error: { code: "parser", message: "Window settings were saved, but parser confirmation is unavailable" } } };
      try
      {
        const shortPosition = position === "front" ? "f" : position === "side" ? "s" : "t";
        if(change.kind === "temperatures")
        {
          if(!storedTemperatures) throw new Error("Missing stored window temperatures");
          await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, target.name,
            formatCommand("window.temperatures", shortPosition, storedTemperatures.open, storedTemperatures.close).slice(0, -1), boardId);
          return { statusCode: 200, body: { status: "written", persisted: true } };
        }
        if(change.action)
        {
          const shortAction = change.action === "open" ? "o" : change.action === "close" ? "c" : "s";
          const result = await moveParserWindow(parserDiagnostics.url, parserDiagnostics.secret,
            target.name, boardId, shortPosition, shortAction);
          if(result.status === "accepted") return { statusCode: 200, body: { status: "accepted", persisted: true, message: result.message } };
          return { statusCode: 502, body: { status: "partial_failure", persisted: true, confirmation: result,
            error: { code: "parser", message: result.phase === "mode"
              ? "Manual mode was saved, but not confirmed; no movement was sent"
              : "Manual mode was saved, but movement outcome is unknown; do not retry automatically" } } };
        }
        const result = await setParserWindowMode(parserDiagnostics.url, parserDiagnostics.secret,
          target.name, boardId, shortPosition, change.automatic);
        if(result.status === "confirmed") return { statusCode: 200, body: { status: "confirmed", persisted: true, message: result.message } };
        return { statusCode: 502, body: { status: "partial_failure", persisted: true, confirmation: result,
          error: { code: "parser", message: "Window mode was saved, but the board did not confirm it" } } };
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Window settings were saved but parser confirmation failed");
        return { statusCode: 502, body: { status: "partial_failure", persisted: true,
          error: { code: "parser", message: change.kind === "mode" && change.action
            ? "Manual mode was saved, but movement outcome is unknown; do not retry automatically"
            : "Window settings were saved, but parser confirmation is unavailable" } } };
      }
    });
  };
  app.post<{ Params: { id: string } }>("/internal/windows/:id/mode", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) || Object.keys(body).length !== 2 ||
      (body.position !== "front" && body.position !== "side" && body.position !== "top") ||
      typeof body.automatic !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid window mode" } });
    const result = await changeWindow(request, request.params.id, body.position, { kind: "mode", automatic: body.automatic });
    return reply.code(result.statusCode).send(result.body);
  });
  app.post<{ Params: { id: string } }>("/internal/windows/:id/move", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) || Object.keys(body).length !== 2 ||
      (body.position !== "front" && body.position !== "side" && body.position !== "top") ||
      (body.action !== "open" && body.action !== "close" && body.action !== "stop"))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid window movement" } });
    const result = await changeWindow(request, request.params.id, body.position, { kind: "mode", automatic: false, action: body.action });
    return reply.code(result.statusCode).send(result.body);
  });
  app.post<{ Params: { id: string } }>("/internal/windows/:id/temperatures", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) || Object.keys(body).length !== 3 ||
      (body.position !== "front" && body.position !== "side" && body.position !== "top") ||
      typeof body.openTemperature !== "number" || typeof body.closeTemperature !== "number")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid window temperatures" } });
    const open = Math.fround(body.openTemperature);
    const close = Math.fround(body.closeTemperature);
    if(!Number.isFinite(open) || !Number.isFinite(close) || open <= close)
      return reply.code(400).send({ error: { code: "validation", message: "Open temperature must exceed close temperature" } });
    const result = await changeWindow(request, request.params.id, body.position, { kind: "temperatures", open, close });
    return reply.code(result.statusCode).send(result.body);
  });
  app.post("/internal/windows/mode-all", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).length !== 1 || typeof body.automatic !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid window mode" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    let windows: { boardId: string; position: "front" | "side" | "top" }[];
    try
    {
      windows = (await pool.query<{ boardId: string; position: "front" | "side" | "top" }>(`
        SELECT b.id AS "boardId", ws.position
        FROM window_settings ws JOIN boards b ON b.id = ws.board_id
        JOIN window_boards wb ON wb.board_id = b.id
        WHERE b.board_type = 'window' AND b.deleted_at IS NULL
        ORDER BY b.id, CASE ws.position WHEN 'front' THEN 1 WHEN 'side' THEN 2 ELSE 3 END
      `)).rows;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    const results: { boardId: string; position: "front" | "side" | "top"; statusCode: number; result: Record<string, unknown> }[] = [];
    for(const window of windows)
    {
      const result = await changeWindow(request, window.boardId, window.position, { kind: "mode", automatic: body.automatic });
      results.push({ ...window, statusCode: result.statusCode, result: result.body });
    }
    const partial = results.some((result) => result.statusCode !== 200);
    return reply.code(partial ? 207 : 200).send({
      status: partial ? "partial_failure" : results.length ? "confirmed" : "no_windows", results,
    });
  });
  app.post<{ Params: { id: string } }>("/internal/windows/:id/return-to-automatic", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) || Object.keys(body).length !== 1 ||
      typeof body.enabled !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid return-to-automatic setting" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const boardId = request.params.id;
    const enabled = body.enabled;
    return configurationCache.withBoardLock(boardId, async () => {
      try
      {
        const updated = await pool.query(`
          UPDATE window_boards wb SET return_to_automatic = $2, updated_at = now()
          FROM boards b WHERE wb.board_id = b.id AND b.id = $1::bigint
            AND b.board_type = 'window' AND b.deleted_at IS NULL
          RETURNING wb.board_id
        `, [boardId, enabled]);
        if(updated.rowCount !== 1)
          return reply.code(404).send({ error: { code: "not_found", message: "Window board not found" } });
      }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
      void topicHub.publish(["environment"]).catch((error: unknown) =>
        request.log.error({ err: error }, "Failed to publish return-to-automatic refresh"));
      return { status: "saved", enabled, scheduling: windowScheduling ? "running" : "unavailable" };
    });
  });
  app.put<{ Params: { id: string } }>("/internal/windows/boards/:id/zone", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) || Object.keys(body).length !== 1 ||
      !validDatabaseId(body.zoneId) || !Number.isSafeInteger(Number(body.zoneId)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid window board or zone" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const zoneId = body.zoneId;
    return configurationCache.withBoardLock(request.params.id, async (refresh, invalidate) => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let board: { name: string } | undefined;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const zone = await client.query("SELECT id FROM zones WHERE id = $1::bigint AND deleted_at IS NULL FOR KEY SHARE", [zoneId]);
        if(!zone.rowCount) throw new ZoneManagementConflict("Active zone not found");
        board = (await client.query<{ name: string }>(`
          SELECT b.name FROM boards b JOIN window_boards w ON w.board_id = b.id
          WHERE b.id = $1::bigint AND b.board_type = 'window' AND b.deleted_at IS NULL FOR UPDATE OF b, w
        `, [request.params.id])).rows[0];
        if(!board) throw new ZoneManagementConflict("Configured window board not found");
        await client.query("UPDATE window_boards SET zone_id = $2::bigint, updated_at = now() WHERE board_id = $1::bigint",
          [request.params.id, zoneId]);
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        let rolledBack = !transaction;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); rolledBack = true; }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Window zone rollback failed"); }
        }
        if(error instanceof ZoneManagementConflict && rolledBack)
          return reply.code(409).send({ error: { code: "conflict", message: error.message } });
        invalidate();
        request.log.error({ code: databaseErrorCode(error) }, "Window zone database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Window zone could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      if(!board) throw new Error("Missing changed window board");
      void topicHub.publish(["environment"]).catch((error: unknown) =>
        request.log.error({ err: error }, "Failed to publish window zone refresh"));
      try
      {
        const snapshot = await refresh();
        const command = formatCommand("window.zone", Number(zoneId));
        if(snapshot.boardType !== "window" || !snapshot.commands.includes(command))
          throw new Error("Window zone is absent from the board configuration");
        if(!parserDiagnostics) throw new Error("Parser command API is unavailable");
        await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, board.name, command.slice(0, -1), request.params.id);
        return reply.send({ status: "written", persisted: true, zoneId });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Window zone was saved but board write was not confirmed");
        return reply.code(502).send({ status: "partial_failure", persisted: true, zoneId,
          error: { code: "parser", message: "Window zone was saved, but its board write is unavailable or uncertain" } });
      }
    });
  });
  const manageZone = async (
    request: FastifyRequest, reply: FastifyReply, boardId: string | null,
    action: { kind: "create"; zone: NewZone } | { kind: "delete"; zoneId: string } |
      { kind: "assign" | "release"; zoneId: string; deviceId: string },
  ): Promise<FastifyReply> => {
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const operation = async (refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void): Promise<FastifyReply> => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let zoneId = action.kind === "create" ? "" : action.zoneId;
      let alertChanged = false;
      let board: { name: string; available: boolean; deleted: boolean } | undefined;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        if(boardId)
          board = (await client.query<{ name: string; available: boolean; deleted: boolean }>(`
            SELECT name, enabled AND NOT maintenance_disabled AND deleted_at IS NULL AS available,
              deleted_at IS NOT NULL AS deleted FROM boards
            WHERE id = $1::bigint AND board_type = 'environment' FOR UPDATE
          `, [boardId])).rows[0];
        if((action.kind === "create" || action.kind === "assign") && (!board || !board.available || !boardId))
          throw new ZoneManagementConflict("Environmental board is unavailable");
        if(action.kind === "create")
        {
          if(!boardId) throw new ZoneManagementConflict("Zone has no board");
          const number = (await client.query<{ number: string }>(`
            SELECT COALESCE(max(zone_number), 0)::bigint + 1 AS number FROM zones
            WHERE board_id = $1::bigint AND deleted_at IS NULL
          `, [boardId])).rows[0]?.number;
          if(number === undefined || Number(number) > 2147483647) throw new ZoneManagementConflict("No zone number is available");
          const inserted = (await client.query<{ id: string }>(`
            INSERT INTO zones (name, board_id, zone_number, automatic_cooling, automatic_heating, automatic_humidity, automatic_lighting)
            VALUES ($1, $2::bigint, $3, false, false, false, false) RETURNING id::text AS id
          `, [action.zone.name, boardId, number])).rows[0];
          if(!inserted || !Number.isSafeInteger(Number(inserted.id))) throw new ZoneManagementConflict("Zone ID cannot be sent to the board");
          zoneId = inserted.id;
          const updates = action.zone.settings.flatMap((setting) => setting.updates);
          await client.query(`UPDATE zones SET ${updates.map(([column], index) => `${column} = $${index + 2}`).join(", ")}
            WHERE id = $1::bigint`, [zoneId, ...updates.map(([, value]) => value)]);
          for(const schedule of action.zone.schedules)
            await client.query(`INSERT INTO zone_schedules
              (zone_id, schedule_type, mode, manual_day_start, manual_night_start)
              VALUES ($1::bigint, $2, $3, $4::time, $5::time)`,
              [zoneId, schedule.type, schedule.mode, schedule.dayStart, schedule.nightStart]);
          for(const deviceId of [...action.zone.deviceIds].sort())
            if(!await assignZoneDevice(client, zoneId, boardId, deviceId))
              throw new ZoneManagementConflict("Zone equipment is unavailable or conflicts");
        }
        else
        {
          const zone = (await client.query<{ id: string }>(`
            SELECT id::text AS id FROM zones WHERE id = $1::bigint AND board_id IS NOT DISTINCT FROM $2::bigint
              AND deleted_at IS NULL FOR UPDATE
          `, [zoneId, boardId])).rows[0];
          if(!zone) throw new ZoneManagementConflict("Zone or board assignment changed");
          if(action.kind === "assign")
          {
            if(!boardId) throw new ZoneManagementConflict("Zone has no board");
            if(!await assignZoneDevice(client, zoneId, boardId, action.deviceId))
              throw new ZoneManagementConflict("Zone equipment is unavailable or conflicts");
          }
          else if(action.kind === "release")
          {
            const released = await client.query(`UPDATE devices SET assigned_zone_id = NULL, updated_at = now()
              WHERE id = $1::bigint AND assigned_zone_id = $2::bigint AND deleted_at IS NULL RETURNING id`,
              [action.deviceId, zoneId]);
            if(!released.rowCount) throw new ZoneManagementConflict("Device is not assigned to this zone");
          }
          else
          {
            const windows = await client.query("SELECT board_id FROM window_boards WHERE zone_id = $1::bigint", [zoneId]);
            if(windows.rowCount) throw new ZoneManagementConflict("A window board still uses this zone");
            await client.query("UPDATE devices SET assigned_zone_id = NULL, updated_at = now() WHERE assigned_zone_id = $1::bigint AND deleted_at IS NULL", [zoneId]);
            const closed = await client.query(`UPDATE alerts SET closed_at = GREATEST(opened_at, now()), closing_reason = 'zone_removed'
              WHERE zone_id = $1::bigint AND closed_at IS NULL`, [zoneId]);
            alertChanged = Boolean(closed.rowCount);
            await client.query("UPDATE alarms SET enabled = false, updated_at = now() WHERE zone_id = $1::bigint AND deleted_at IS NULL", [zoneId]);
            await client.query("UPDATE zones SET deleted_at = now(), updated_at = now() WHERE id = $1::bigint", [zoneId]);
          }
        }
        if(board?.available && boardId && (action.kind === "create" || action.kind === "assign"))
        {
          try { await planEnvironmentConfiguration(client, boardId, sunTimesSettings, new Date()); }
          catch(error)
          {
            if(databaseErrorCode(error) !== "UNKNOWN" || databaseConnectionFailure(error) ||
              (error instanceof Error && error.message === "timeout exceeded when trying to connect")) throw error;
            request.log.warn({ err: error }, "Zone configuration cannot be initialized");
            throw new ZoneManagementConflict("Resulting board configuration cannot be initialized");
          }
        }
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        let rolledBack = !transaction;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); rolledBack = true; }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Zone management rollback failed"); }
        }
        if(error instanceof ZoneManagementConflict && rolledBack)
          return reply.code(409).send({ error: { code: "conflict", message: error.message } });
        invalidate?.();
        request.log.error({ code: databaseErrorCode(error) }, "Zone management database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Zone change could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      void topicHub.publish(["environment", "dashboard", ...(alertChanged ? ["alert"] : [])])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish zone management refresh"));
      if(!boardId) return reply.send({ status: "unconfigured", persisted: true, id: zoneId });
      try
      {
        if(!board || board.deleted || !refresh) throw new Error("Board is unavailable");
        await refresh();
        if(!parserDiagnostics) throw new Error("Parser command API is unavailable");
        await resyncParserBoard(parserDiagnostics.url, parserDiagnostics.secret, board.name, boardId);
        return reply.code(action.kind === "create" ? 201 : 202).send({
          status: "accepted", persisted: true, id: zoneId, parser: "reinitializing",
        });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Zone change was saved but board reinitialization was not accepted");
        return reply.code(502).send({ status: "partial_failure", persisted: true, id: zoneId,
          error: { code: "parser", message: "Zone change was saved, but board reinitialization was not accepted" } });
      }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, operation) : operation();
  };
  app.post("/internal/zones", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const zone = parseNewZone(request.body);
    if(!zone) return reply.code(400).send({ error: { code: "validation", message: "Invalid zone configuration" } });
    return manageZone(request, reply, zone.boardId, { kind: "create", zone });
  });
  const changeZoneMembership = async (
    request: FastifyRequest<{ Params: { id: string; deviceId?: string } }>, reply: FastifyReply,
    kind: "delete" | "assign" | "release",
  ): Promise<FastifyReply> => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const { id, deviceId } = request.params;
    if(!validDatabaseId(id) || (kind !== "delete" && !validDatabaseId(deviceId)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid zone or device ID" } });
    let zone: { boardId: string | null } | undefined;
    try { zone = (await pool.query<{ boardId: string | null }>(
      "SELECT board_id::text AS \"boardId\" FROM zones WHERE id = $1::bigint AND deleted_at IS NULL", [id])).rows[0]; }
    catch(error) { await databaseFailure(request, reply, error); return reply; }
    if(!zone) return reply.code(404).send({ error: { code: "not_found", message: "Active zone not found" } });
    if(!zone.boardId && kind === "assign")
      return reply.code(409).send({ error: { code: "conflict", message: "Zone has no board" } });
    if(kind === "delete") return manageZone(request, reply, zone.boardId, { kind, zoneId: id });
    if(!deviceId) throw new Error("Missing validated device ID");
    return manageZone(request, reply, zone.boardId, { kind, zoneId: id, deviceId });
  };
  app.delete<{ Params: { id: string; deviceId?: string } }>("/internal/zones/:id",
    (request, reply) => changeZoneMembership(request, reply, "delete"));
  app.put<{ Params: { id: string; deviceId: string } }>("/internal/zones/:id/devices/:deviceId",
    (request, reply) => changeZoneMembership(request, reply, "assign"));
  app.delete<{ Params: { id: string; deviceId: string } }>("/internal/zones/:id/devices/:deviceId",
    (request, reply) => changeZoneMembership(request, reply, "release"));
  app.post<{ Params: { id: string } }>("/internal/zones/:id/control", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid zone ID" } });
    const body = request.body;
    if(!isRecord(body) || Object.keys(body).length !== 2)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid zone control" } });
    let commandFor: (zone: number) => string;
    if(body.target === "cooling" && typeof body.enabled === "boolean")
    {
      const enabled = body.enabled;
      commandFor = (zone) => formatCommand("environment.cooling", zone, enabled);
    }
    else if(body.target === "humidity" && typeof body.enabled === "boolean")
    {
      const enabled = body.enabled;
      commandFor = (zone) => formatCommand("environment.humidifiers", zone, enabled);
    }
    else if(body.target === "heating" && (body.stage === 0 || body.stage === 1 || body.stage === 2))
    {
      const stage = body.stage;
      commandFor = (zone) => formatCommand("environment.heating", zone, stage);
    }
    else return reply.code(400).send({ error: { code: "validation", message: "Invalid zone control" } });
    if(!parserDiagnostics)
      return reply.code(503).send({ error: { code: "parser", message: "Parser command API is not configured" } });
    let target: { zoneId: string; boardId: string | null; boardName: string | null; available: boolean } | undefined;
    try
    {
      const result = await pool.query<{ zoneId: string; boardId: string | null; boardName: string | null; available: boolean }>(`
        SELECT z.id::text AS "zoneId", b.id::text AS "boardId", b.name AS "boardName",
          COALESCE(b.board_type = 'environment' AND b.enabled AND NOT b.maintenance_disabled AND b.deleted_at IS NULL, false) AS available
        FROM zones z LEFT JOIN boards b ON b.id = z.board_id
        WHERE z.id = $1::bigint AND z.deleted_at IS NULL
      `, [request.params.id]);
      target = result.rows[0];
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!target) return reply.code(404).send({ error: { code: "not_found", message: "Active zone not found" } });
    if(!target.available || !target.boardId || !target.boardName)
      return reply.code(409).send({ error: { code: "board-unavailable", message: "Zone board is unavailable" } });
    const zoneId = Number(target.zoneId);
    if(!/^[1-9]\d*$/.test(target.zoneId) || !Number.isSafeInteger(zoneId))
      return reply.code(409).send({ error: { code: "invalid-assignment", message: "Zone ID cannot be sent to the board" } });
    try
    {
      await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, target.boardName,
        commandFor(zoneId).slice(0, -1), target.boardId, request.params.id);
      return { status: "written" };
    }
    catch(error) { return parserRequestFailure(request, reply, error, "zone control"); }
  });
  const changeZoneSetting = async (
    request: FastifyRequest, reply: FastifyReply, zoneId: string, setting: ZoneSettingChange,
    details: Record<string, string | boolean>,
  ): Promise<FastifyReply> => {
    let boardId: string | null;
    try
    {
      const zone = (await pool.query<{ boardId: string | null }>(
        `SELECT board_id AS "boardId" FROM zones WHERE id = $1::bigint AND deleted_at IS NULL`, [zoneId],
      )).rows[0];
      if(!zone) return reply.code(404).send({ error: { code: "not_found", message: "Active zone not found" } });
      boardId = zone.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const change = async (
      refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void,
    ): Promise<FastifyReply> => {
      let zoneDatabaseId: string;
      try
      {
        const zone = (await pool.query<{ id: string }>(`
          UPDATE zones SET ${setting.updates.map(([column], index) => `${column} = $${index + 3}`).join(", ")}, updated_at = now()
          WHERE id = $1::bigint AND deleted_at IS NULL AND board_id IS NOT DISTINCT FROM $2::bigint
          RETURNING id::text AS id
        `, [zoneId, boardId, ...setting.updates.map(([, value]) => value)])).rows[0];
        if(!zone)
          return reply.code(409).send({ error: { code: "assignment_changed", message: "Zone or board assignment changed" } });
        zoneDatabaseId = zone.id;
      }
      catch(error)
      {
        invalidate?.();
        request.log.error({ code: databaseErrorCode(error) }, "Zone setting database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Zone setting could not be saved or confirmed" } });
      }
      const protocolZoneId = Number(zoneDatabaseId);
      if(!/^[1-9]\d*$/.test(zoneDatabaseId) || !Number.isSafeInteger(protocolZoneId))
        return reply.code(502).send({ status: "partial_failure", persisted: true, ...details,
          error: { code: "configuration", message: "Zone setting was saved, but its ID cannot be sent to the board" } });
      void topicHub.publish(["environment", "dashboard"])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish zone settings refresh"));
      if(!boardId) return reply.send({ status: "unconfigured", persisted: true, ...details });
      let command: string;
      try
      {
        if(!refresh) throw new Error("Missing board configuration lock");
        const snapshot = await refresh();
        if(snapshot.boardType !== "environment" ||
          !snapshot.zoneIdentities.some((identity) => identity.zone === protocolZoneId && identity.zoneId === zoneId))
          throw new Error("Zone is absent from the board configuration");
        const found = snapshot.commands.find((line) => {
          const parsed = parseCommand("environment", line);
          return parsed?.name === setting.command && parsed.args[0] === protocolZoneId;
        });
        if(!found || !found.endsWith("\n")) throw new Error("Zone setting is absent from the board configuration");
        command = found.slice(0, -1);
      }
      catch(error)
      {
        request.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Saved zone configuration refresh failed");
        return reply.code(502).send({ status: "partial_failure", persisted: true, ...details,
          error: { code: "configuration", message: "Zone setting was saved, but board configuration could not be refreshed" } });
      }
      try
      {
        const board = (await pool.query<{ name: string }>(
          "SELECT name FROM boards WHERE id = $1::bigint AND deleted_at IS NULL", [boardId],
        )).rows[0];
        if(!board || !parserDiagnostics) throw new Error("Parser or board is unavailable");
        await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, board.name,
          command, boardId, zoneId);
        return reply.send({ status: "written", persisted: true, ...details });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Saved zone setting was not confirmed by parser");
        return reply.code(502).send({ status: "partial_failure", persisted: true, ...details,
          error: { code: "parser", message: "Zone setting was saved, but its board write is unavailable or uncertain" } });
      }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, change) : change();
  };
  app.post<{ Params: { id: string } }>("/internal/zones/:id/automatic", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) || Object.keys(body).length !== 2 ||
      (body.target !== "cooling" && body.target !== "heating" && body.target !== "humidity" && body.target !== "lighting") ||
      typeof body.enabled !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid zone automatic setting" } });
    const settings = {
      cooling: { column: "automatic_cooling", command: "environment.autoCooling" },
      heating: { column: "automatic_heating", command: "environment.autoHeating" },
      humidity: { column: "automatic_humidity", command: "environment.autoHumidity" },
      lighting: { column: "automatic_lighting", command: "environment.autoLighting" },
    } as const;
    const selected = settings[body.target];
    return changeZoneSetting(request, reply, request.params.id,
      { command: selected.command, updates: [[selected.column, body.enabled]] }, { target: body.target, enabled: body.enabled });
  });
  app.put<{ Params: { id: string } }>("/internal/zones/:id/settings", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    const setting = parseZoneSettings(body);
    if(!validDatabaseId(request.params.id) || !setting || !isRecord(body) || typeof body.target !== "string")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid zone settings" } });
    return changeZoneSetting(request, reply, request.params.id, setting, { target: body.target });
  });
  app.put<{ Params: { id: string } }>("/internal/zones/:id/schedule", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) ||
      Object.keys(body).some((key) => !["type", "mode", "dayStart", "nightStart"].includes(key)) ||
      (body.type !== "temperature" && body.type !== "humidity" && body.type !== "light") ||
      (body.mode !== "automatic" && body.mode !== "manual") ||
      (body.dayStart === undefined) !== (body.nightStart === undefined) ||
      (body.dayStart !== undefined && (typeof body.dayStart !== "string" ||
        typeof body.nightStart !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.dayStart) ||
        !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.nightStart))))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid zone schedule" } });
    const type = body.type;
    const mode = body.mode;
    const times = typeof body.dayStart === "string" && typeof body.nightStart === "string"
      ? { day: body.dayStart, night: body.nightStart } : null;
    const zoneId = request.params.id;
    let boardId: string | null;
    try
    {
      const zone = (await pool.query<{ boardId: string | null }>(
        `SELECT board_id AS "boardId" FROM zones WHERE id = $1::bigint AND deleted_at IS NULL`, [zoneId],
      )).rows[0];
      if(!zone) return reply.code(404).send({ error: { code: "not_found", message: "Active zone not found" } });
      boardId = zone.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const change = async (
      refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void,
    ): Promise<FastifyReply> => {
      let protocolZoneId: number;
      try { protocolZoneId = await saveZoneSchedule(pool, zoneId, boardId, type, mode, times); }
      catch(error)
      {
        if(error instanceof ZoneScheduleAssignmentChanged)
          return reply.code(409).send({ error: { code: "assignment_changed", message: error.message } });
        if(error instanceof ZoneScheduleTimesRequired)
          return reply.code(400).send({ error: { code: "validation", message: error.message } });
        if(error instanceof ZoneScheduleProtocolIdInvalid)
          return reply.code(409).send({ error: { code: "invalid_assignment", message: error.message } });
        invalidate?.();
        request.log.error({ code: databaseErrorCode(error) }, "Zone schedule database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Zone schedule could not be saved or confirmed" } });
      }
      void topicHub.publish(["environment", "dashboard"])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish zone schedule refresh"));
      if(!boardId) return reply.send({ status: "unconfigured", persisted: true, type, mode });
      let command: string;
      let day: string;
      try
      {
        if(!refresh || !configurationCache) throw new Error("Missing board configuration lock");
        const snapshot = await refresh();
        if(snapshot.boardType !== "environment" ||
          !snapshot.zoneIdentities.some((identity) => identity.zone === protocolZoneId && identity.zoneId === zoneId))
          throw new Error("Zone is absent from the board configuration");
        const name = type === "temperature" ? "environment.temperatureSchedule" :
          type === "humidity" ? "environment.humiditySchedule" : "environment.lightSchedule";
        const findCommand = (commands: string[]): string | undefined => commands.find((line) => {
          const parsed = parseCommand("environment", line);
          return parsed?.name === name && parsed.args[0] === protocolZoneId;
        });
        const selected = findCommand(snapshot.commands);
        if(!selected || !selected.endsWith("\n")) throw new Error("Zone schedule is absent from the board configuration");
        day = snapshot.plannedDay;
        if(mode === "automatic")
        {
          const today = await configurationCache.dailySchedules(boardId);
          if(today.plannedDay !== day || findCommand(today.commands) !== selected)
            throw new Error("Today's sunrise and sunset are unavailable");
        }
        command = selected.slice(0, -1);
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Saved zone schedule refresh failed");
        return reply.code(502).send({ status: "partial_failure", persisted: true, type, mode,
          error: { code: "configuration", message: "Zone schedule was saved, but its board plan is unavailable" } });
      }
      try
      {
        const board = (await pool.query<{ name: string }>(
          "SELECT name FROM boards WHERE id = $1::bigint AND deleted_at IS NULL", [boardId],
        )).rows[0];
        if(!board || !parserDiagnostics) throw new Error("Parser or board is unavailable");
        await sendParserSchedule(parserDiagnostics.url, parserDiagnostics.secret, board.name, boardId, zoneId, command, day);
        return reply.send({ status: "confirmed", persisted: true, type, mode });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Saved zone schedule was not confirmed by parser");
        return reply.code(502).send({ status: "partial_failure", persisted: true, type, mode,
          error: { code: "parser", message: "Zone schedule was saved, but board acceptance is unavailable or uncertain" } });
      }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, change) : change();
  });
  app.get("/internal/dashboard/zones", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    try
    {
      const { rows } = await pool.query<ZoneCurrentRow>(`
        SELECT z.id, z.name, z.zone_number AS number, z.board_id AS "boardId", b.name AS "boardName",
          (b.id IS NULL OR b.deleted_at IS NOT NULL OR NOT COALESCE(b.enabled, false)
            OR COALESCE(b.maintenance_disabled, false)) AS "boardDisabled",
          NOT EXISTS (SELECT 1 FROM devices d
            WHERE d.assigned_zone_id = z.id AND d.board_id = z.board_id
              AND d.device_type = 'humidity_temperature_sensor' AND d.deleted_at IS NULL AND d.enabled
              AND d.device_number IS NOT NULL AND d.serial_bus IS NOT NULL
              AND d.expander_board IS NOT NULL AND d.port IS NOT NULL) AS "sensorDisabled",
          NOT EXISTS (SELECT 1 FROM devices d
            WHERE d.assigned_zone_id = z.id AND d.board_id = z.board_id
              AND d.device_type = 'luminosity_sensor' AND d.deleted_at IS NULL AND d.enabled
              AND d.device_number IS NOT NULL AND d.serial_bus IS NOT NULL
              AND d.expander_board IS NOT NULL AND d.port IS NOT NULL) AS "luminositySensorDisabled",
          (SELECT json_build_object('value', t.value, 'device', t.device, 'zone', t.zone,
            'receivedAt', t.received_at, 'deviceTime', t.device_time::text)
            FROM temperature t WHERE t.zone_id = z.id AND t.received_at <= transaction_timestamp()
            ORDER BY t.received_at DESC, t.id DESC LIMIT 1) AS temperature,
          (SELECT json_build_object('value', h.value, 'device', h.device, 'zone', h.zone,
            'receivedAt', h.received_at, 'deviceTime', h.device_time::text)
            FROM humidity h WHERE h.zone_id = z.id AND h.received_at <= transaction_timestamp()
            ORDER BY h.received_at DESC, h.id DESC LIMIT 1) AS humidity,
          (SELECT json_build_object('value', l.value, 'device', l.device, 'zone', l.zone,
            'receivedAt', l.received_at, 'deviceTime', l.device_time::text)
            FROM luminosity l WHERE l.zone_id = z.id AND l.received_at <= transaction_timestamp()
            ORDER BY l.received_at DESC, l.id DESC LIMIT 1) AS luminosity
        FROM zones z LEFT JOIN boards b ON b.id = z.board_id
        WHERE z.deleted_at IS NULL ORDER BY z.id
      `);
      let diagnosticsState: "available" | "unavailable" | "not_configured" = "not_configured";
      let boards: ParserSnapshot["boards"] | null = null;
      if(parserDiagnostics)
      {
        try
        {
          boards = (await readParserDiagnostics(parserDiagnostics.url, parserDiagnostics.secret)).boards;
          diagnosticsState = "available";
        }
        catch(error)
        {
          diagnosticsState = "unavailable";
          request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Dashboard parser diagnostics unavailable");
        }
      }
      return {
        diagnosticsState,
        zones: rows.map((row) => ({
          id: row.id, name: row.name, number: row.number, boardId: row.boardId, boardName: row.boardName,
          boardDisabled: row.boardDisabled, sensorDisabled: row.sensorDisabled,
          luminositySensorDisabled: row.luminositySensorDisabled,
          temperature: row.temperature ? { ...row.temperature, live: zoneReadingLive(row, row.temperature, "zoneTemperature", boards) } : null,
          humidity: row.humidity ? { ...row.humidity, live: zoneReadingLive(row, row.humidity, "zoneHumidity", boards) } : null,
          luminosity: row.luminosity ? {
            ...row.luminosity,
            live: zoneReadingLive(row, row.luminosity, "zoneLight", boards, row.luminositySensorDisabled),
          } : null,
        })),
      };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Querystring: Record<string, unknown> }>("/internal/dashboard/attention", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!isRecord(request.query) || Object.keys(request.query).length)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid dashboard attention request" } });
    try
    {
      const { rows } = await pool.query<{
        asOf: Date; openAlerts: number; boardErrors: number; outOfRange: number; unknownPlants: number;
        boards: { id: string; name: string }[];
      }>(`
        WITH plant_status AS (
          SELECT CASE WHEN p.moisture_low >= 0 AND p.moisture_high <= 100 AND p.moisture_low < p.moisture_high
            AND latest.moisture_percent IS NOT NULL
            THEN latest.moisture_percent < p.moisture_low OR latest.moisture_percent > p.moisture_high
            ELSE NULL END AS outside
          FROM plants p LEFT JOIN LATERAL (
            SELECT moisture_percent FROM plant_moisture WHERE plant_id = p.id
            ORDER BY received_at DESC, id DESC LIMIT 1
          ) latest ON true WHERE p.deleted_at IS NULL
        )
        SELECT transaction_timestamp() AS "asOf",
          (SELECT count(*)::int FROM alerts WHERE closed_at IS NULL) AS "openAlerts",
          (SELECT count(*)::int FROM alerts WHERE closed_at IS NULL AND parser_error_source IS NOT NULL) AS "boardErrors",
          (SELECT count(*)::int FROM plant_status WHERE outside) AS "outOfRange",
          (SELECT count(*)::int FROM plant_status WHERE outside IS NULL) AS "unknownPlants",
          COALESCE((SELECT json_agg(json_build_object('id', id::text, 'name', name) ORDER BY id)
            FROM boards WHERE deleted_at IS NULL AND enabled AND NOT maintenance_disabled), '[]'::json) AS boards
      `);
      const result = rows[0];
      if(!result) throw new Error("Missing dashboard attention result");
      let diagnosticsState: "available" | "unavailable" | "not_configured" = "not_configured";
      let liveBoards: ParserSnapshot["boards"] | null = null;
      if(parserDiagnostics)
      {
        try
        {
          liveBoards = (await readParserDiagnostics(parserDiagnostics.url, parserDiagnostics.secret)).boards;
          diagnosticsState = "available";
        }
        catch(error)
        {
          diagnosticsState = "unavailable";
          request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Dashboard parser diagnostics unavailable");
        }
      }
      const boards = { connected: 0, disconnected: 0, unknown: 0 };
      const byId = new Map(liveBoards?.filter((board) => board.boardId).map((board) => [board.boardId, board]) ?? []);
      for(const board of result.boards)
      {
        const live = byId.get(board.id);
        if(!live || live.device !== board.name || live.maintenanceDisabled ||
          (live.status !== "connected" && live.status !== "disconnected")) boards.unknown++;
        else boards[live.status]++;
      }
      return { asOf: result.asOf, openAlerts: result.openAlerts, boardErrors: result.boardErrors,
        plants: { outOfRangeLastStored: result.outOfRange, unknown: result.unknownPlants },
        boards: { diagnosticsState, ...boards } };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Querystring: Record<string, unknown> }>("/internal/dashboard/sun", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!isRecord(request.query) || Object.keys(request.query).length)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid dashboard sun request" } });
    const timeZone = "UTC";
    try
    {
      const { rows } = await pool.query<{
        asOf: Date; day: string; status: "normal" | "midnight_sun" | "polar_night" | null;
        sunrise: Date | null; sunset: Date | null; usable: boolean;
      }>(`
        WITH period AS (
          SELECT transaction_timestamp() AS "asOf",
            (transaction_timestamp() AT TIME ZONE $1)::date AS day
        )
        SELECT period."asOf", to_char(period.day, 'YYYY-MM-DD') AS day, s.sun_status AS status,
          s.sunrise, s.sunset,
          COALESCE(s.sun_status = 'normal' AND s.sunrise IS NOT NULL AND s.sunset IS NOT NULL
            AND s.sunrise < s.sunset AND s.sunset - s.sunrise < interval '24 hours'
            AND s.sunrise >= (period.day::timestamp AT TIME ZONE $1) - interval '1 day'
            AND s.sunset < (period.day::timestamp AT TIME ZONE $1) + interval '2 days', false) AS usable
        FROM period LEFT JOIN sun_times s ON s.day = period.day AND s.lat = $2::double precision AND s.lng = $3::double precision
      `, [timeZone, sunTimesSettings?.lat ?? null, sunTimesSettings?.lng ?? null]);
      const row = rows[0];
      if(!row) throw new Error("Missing dashboard sun result");
      const status = !sunTimesSettings ? "not_configured" : !row.status ? "missing" :
        row.status === "normal" && !row.usable ? "invalid" : row.status;
      return { asOf: row.asOf, day: row.day, timeZone, status,
        sunrise: status === "invalid" ? null : row.sunrise, sunset: status === "invalid" ? null : row.sunset };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>("/internal/zones/:id/climate-history", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id) || !isRecord(request.query) || Object.keys(request.query).length)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid zone climate history request" } });
    const timeZone = "UTC";
    try
    {
      const { rows } = await pool.query<{
        id: string; name: string; deletedAt: Date | null; asOf: Date; from: Date; days: object[];
      }>(`
        WITH period AS (
          SELECT transaction_timestamp() AS "asOf",
            (transaction_timestamp() AT TIME ZONE $2)::date AS today
        ), days AS (
          SELECT period.today - n AS day, period."asOf",
            s.sunrise, s.sunset,
            COALESCE(s.sun_status = 'normal' AND s.sunrise IS NOT NULL AND s.sunset IS NOT NULL
              AND s.sunrise < s.sunset AND s.sunset - s.sunrise < interval '24 hours'
              AND s.sunrise >= ((period.today - n)::timestamp AT TIME ZONE $2) - interval '1 day'
              AND s.sunset < ((period.today - n)::timestamp AT TIME ZONE $2) + interval '2 days', false) AS usable
          FROM period CROSS JOIN generate_series(0, 29) AS n
          LEFT JOIN sun_times s ON s.day = period.today - n AND s.lat = $3::double precision AND s.lng = $4::double precision
        ), boundaries AS (
          SELECT day, "asOf", NOT usable AS fallback,
            CASE WHEN usable THEN (day + (sunrise AT TIME ZONE $2)::time) AT TIME ZONE $2
              ELSE (day::timestamp + interval '6 hours') AT TIME ZONE $2 END AS sunrise,
            CASE WHEN usable THEN (day + (sunset AT TIME ZONE $2)::time) AT TIME ZONE $2
              ELSE (day::timestamp + interval '18 hours') AT TIME ZONE $2 END AS sunset
          FROM days
        ), readings AS (
          SELECT 'temperature' AS kind, value, received_at FROM temperature, period
          WHERE zone_id = $1::bigint AND received_at >= ((period.today - 29)::timestamp AT TIME ZONE $2)
            AND received_at < period."asOf"
          UNION ALL
          SELECT 'humidity' AS kind, value, received_at FROM humidity, period
          WHERE zone_id = $1::bigint AND received_at >= ((period.today - 29)::timestamp AT TIME ZONE $2)
            AND received_at < period."asOf"
        ), classified AS (
          SELECT b.*, r.kind, r.value,
            CASE WHEN b.sunrise < b.sunset THEN r.received_at >= b.sunrise AND r.received_at < b.sunset
              ELSE r.received_at >= b.sunrise OR r.received_at < b.sunset END AS is_day
          FROM boundaries b LEFT JOIN readings r ON (r.received_at AT TIME ZONE $2)::date = b.day
        ), summaries AS (
          SELECT day, sunrise, sunset, fallback,
            avg(value) FILTER (WHERE kind = 'temperature' AND is_day) AS temp_day,
            avg(value) FILTER (WHERE kind = 'temperature' AND NOT is_day) AS temp_night,
            avg(value) FILTER (WHERE kind = 'humidity' AND is_day) AS humidity_day,
            avg(value) FILTER (WHERE kind = 'humidity' AND NOT is_day) AS humidity_night
          FROM classified GROUP BY day, sunrise, sunset, fallback
        )
        SELECT z.id, z.name, z.deleted_at AS "deletedAt", period."asOf",
          ((period.today - 29)::timestamp AT TIME ZONE $2) AS "from",
          (SELECT json_agg(json_build_object(
            'day', to_char(day, 'YYYY-MM-DD'), 'sunrise', sunrise, 'sunset', sunset, 'fallback', fallback,
            'temperature', json_build_object('day', temp_day, 'night', temp_night),
            'humidity', json_build_object('day', humidity_day, 'night', humidity_night)
          ) ORDER BY day DESC) FROM summaries) AS days
        FROM zones z CROSS JOIN period WHERE z.id = $1::bigint
      `, [request.params.id, timeZone, sunTimesSettings?.lat ?? null, sunTimesSettings?.lng ?? null]);
      const result = rows[0];
      if(!result) return reply.code(404).send({ error: { code: "not_found", message: "Zone not found" } });
      return { zone: { id: result.id, name: result.name, deletedAt: result.deletedAt }, timeZone,
        range: { from: result.from, to: result.asOf }, days: result.days };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  async function saveAlarm(request: FastifyRequest<{ Params: { id?: string } }>, reply: FastifyReply)
  {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const id = request.params.id;
    const input = parseAlarmInput(request.body);
    if((id !== undefined && !validDatabaseId(id)) || !input)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid alarm settings" } });
    let client: pg.PoolClient | undefined;
    let transaction = false;
    let discard = false;
    try
    {
      client = await pool.connect();
      await client.query("BEGIN");
      transaction = true;
      let previous: AlarmReading | undefined;
      if(id !== undefined)
      {
        const found = await client.query<{
          measurement: AlarmReading["measurement"]; plant_id: string | null; zone_id: string | null;
        }>("SELECT measurement, plant_id, zone_id FROM alarms WHERE id = $1::bigint AND deleted_at IS NULL", [id]);
        if(!found.rows[0])
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(404).send({ error: { code: "not_found", message: "Active alarm not found" } });
        }
        previous = alarmTarget(found.rows[0]);
      }
      const locks = [input.target, ...(previous ? [previous] : [])]
        .sort((a, b) => alarmTargetKey(a).localeCompare(alarmTargetKey(b)));
      let lastLock: string | undefined;
      for(const target of locks)
      {
        if(alarmTargetKey(target) !== lastLock)
          await lockAlarmReading(client, target);
        lastLock = alarmTargetKey(target);
      }

      const resource = input.target.resource === "plant" ? "plants" : "zones";
      const active = await client.query(`SELECT id FROM ${resource} WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE`,
        [input.target.id]);
      if(!active.rows[0])
      {
        await client.query("ROLLBACK");
        transaction = false;
        return reply.code(404).send({ error: { code: "not_found", message: "Active alarm resource not found" } });
      }
      let alertChanged = false;
      if(id !== undefined && previous)
      {
        const current = await client.query<{
          measurement: AlarmReading["measurement"]; plant_id: string | null; zone_id: string | null;
        }>("SELECT measurement, plant_id, zone_id FROM alarms WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE", [id]);
        if(!current.rows[0] || alarmTargetKey(alarmTarget(current.rows[0])) !== alarmTargetKey(previous))
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "conflict", message: "Alarm changed during edit" } });
        }
        if(alarmTargetKey(previous) !== alarmTargetKey(input.target))
        {
          await client.query(`UPDATE alerts SET alarm_measurement = $2
            WHERE alarm_id = $1::bigint AND alarm_measurement IS NULL`, [id, previous.measurement]);
          const closed = await client.query(`UPDATE alerts SET closed_at = now(), closing_reason = 'alarm_target_changed'
            WHERE alarm_id = $1::bigint AND closed_at IS NULL`, [id]);
          alertChanged = Boolean(closed.rowCount);
        }
      }
      const parameters = [input.name, input.target.measurement,
        input.target.resource === "zone" ? input.target.id : null,
        input.target.resource === "plant" ? input.target.id : null, input.low, input.high];
      const fields = `id, name, measurement, zone_id AS "zoneId", plant_id AS "plantId",
        low_value AS "low", high_value AS "high", enabled`;
      const saved = id === undefined
        ? await client.query<{ id: string; enabled: boolean }>(`
          INSERT INTO alarms (name, measurement, zone_id, plant_id, low_value, high_value, enabled)
          VALUES ($1, $2, $3::bigint, $4::bigint, $5::real, $6::real, true) RETURNING ${fields}
        `, parameters)
        : await client.query<{ id: string; enabled: boolean }>(`
          UPDATE alarms SET name = $1, measurement = $2, zone_id = $3::bigint, plant_id = $4::bigint,
            low_value = $5::real, high_value = $6::real, updated_at = now()
          WHERE id = $7::bigint AND deleted_at IS NULL RETURNING ${fields}
        `, [...parameters, id]);
      const alarm = saved.rows[0];
      if(!alarm) throw new Error("Alarm disappeared during save");
      if(alarm.enabled)
        alertChanged = await checkReadingAlarms(client, input.target, alarm.id) || alertChanged;
      await client.query("COMMIT");
      transaction = false;
      void topicHub.publish(alertChanged ? ["environment", "alert"] : ["environment"]).catch((error: unknown) => {
        request.log.error({ err: error }, "Failed to publish alarm save refresh");
      });
      return reply.code(id === undefined ? 201 : 200).send(alarm);
    }
    catch(error)
    {
      discard = true;
      if(transaction && client)
      {
        try { await client.query("ROLLBACK"); }
        catch(rollbackError) { request.log.error({ err: rollbackError }, "Alarm save rollback failed"); }
      }
      await databaseFailure(request, reply, error);
      return reply;
    }
    finally { client?.release(discard); }
  }
  app.post<{ Params: { id?: string } }>("/internal/alarms", (request, reply) => saveAlarm(request, reply));
  app.put<{ Params: { id: string } }>("/internal/alarms/:id", (request, reply) => saveAlarm(request, reply));

  async function changeAlarm(request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, action: "delete" | "disable" | "enable")
  {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid alarm ID" } });
    let client: pg.PoolClient | undefined;
    let transaction = false;
    let discard = false;
    try
    {
      client = await pool.connect();
      await client.query("BEGIN");
      transaction = true;
      let target: AlarmReading | undefined;
      if(action === "enable")
      {
        const found = await client.query<{
          measurement: AlarmReading["measurement"]; plant_id: string | null; zone_id: string | null;
        }>("SELECT measurement, plant_id, zone_id FROM alarms WHERE id = $1::bigint AND deleted_at IS NULL", [request.params.id]);
        const alarm = found.rows[0];
        if(!alarm)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(404).send({ error: { code: "not_found", message: "Active alarm not found" } });
        }
        target = alarmTarget(alarm);
        await lockAlarmReading(client, target);
      }
      const update = action === "delete" ? "deleted_at = now(), updated_at = now()" :
        action === "disable" ? "enabled = false, updated_at = now()" : "enabled = true, updated_at = now()";
      const { rows } = await client.query<{ id: string }>(`
        UPDATE alarms SET ${update} WHERE id = $1::bigint AND deleted_at IS NULL
          AND ($2::text IS NULL OR (measurement = $2 AND
            (($3::text = 'plant' AND plant_id = $4::bigint) OR ($3::text = 'zone' AND zone_id = $4::bigint))))
        RETURNING id
      `, [request.params.id, target?.measurement ?? null, target?.resource ?? null, target?.id ?? null]);
      if(!rows[0])
      {
        const current = target ? await client.query("SELECT id FROM alarms WHERE id = $1::bigint AND deleted_at IS NULL",
          [request.params.id]) : null;
        await client.query("ROLLBACK");
        transaction = false;
        if(current?.rows.length)
          return reply.code(409).send({ error: { code: "conflict", message: "Alarm changed during enable" } });
        return reply.code(404).send({ error: { code: "not_found", message: "Active alarm not found" } });
      }
      let alertChanged: boolean;
      if(action === "enable")
      {
        if(!target) throw new Error("Missing alarm resource");
        alertChanged = await checkReadingAlarms(client, target, rows[0].id);
      }
      else
      {
        const closed = await client.query(`
          UPDATE alerts SET closed_at = now(), closing_reason = $2
          WHERE alarm_id = $1::bigint AND closed_at IS NULL
        `, [rows[0].id, action === "delete" ? "alarm_deleted" : "alarm_disabled"]);
        alertChanged = Boolean(closed.rowCount);
      }
      await client.query("COMMIT");
      transaction = false;
      void topicHub.publish(alertChanged ? ["environment", "alert"] : ["environment"]).catch((error: unknown) => {
        request.log.error({ err: error }, "Failed to publish alarm change refresh");
      });
      return action === "delete" ? { id: rows[0].id, deleted: true } : { id: rows[0].id, enabled: action === "enable" };
    }
    catch(error)
    {
      discard = true;
      if(transaction && client)
      {
        try { await client.query("ROLLBACK"); }
        catch(rollbackError) { request.log.error({ err: rollbackError }, "Alarm update rollback failed"); }
        transaction = false;
      }
      await databaseFailure(request, reply, error);
      return reply;
    }
    finally
    {
      client?.release(discard);
    }
  }
  app.delete<{ Params: { id: string } }>("/internal/alarms/:id", (request, reply) => changeAlarm(request, reply, "delete"));
  app.post<{ Params: { id: string } }>("/internal/alarms/:id/disable", (request, reply) => changeAlarm(request, reply, "disable"));
  app.post<{ Params: { id: string } }>("/internal/alarms/:id/enable", (request, reply) => changeAlarm(request, reply, "enable"));
  const loadPlantCurrentRows = (plantId: string | null) => pool.query<PlantCurrentRow>(`
    SELECT p.id, p.name, p.image_url AS "imageUrl", p.board_id::text AS "boardId", b.name AS "boardName",
      p.device AS "recordedBoard", p.plant AS "plantNumber", p.created_at AS "createdAt",
      p.deleted_at AS "deletedAt", p.moisture_low AS "moistureLow", p.moisture_high AS "moistureHigh",
      p.watering_enabled AS "wateringEnabled", p.watering_sync_pending AS "wateringSyncPending",
      p.pot_size AS "potSize", p.plant_type AS "plantType", p.plant_sensor_id::text AS "legacySensorId",
      b.id IS NULL OR b.deleted_at IS NOT NULL OR NOT COALESCE(b.enabled, false)
        OR COALESCE(b.maintenance_disabled, false) AS "boardDisabled",
      NULL AS "connectionState",
      (SELECT json_build_object(
        'value', m.value, 'moisturePercent', m.moisture_percent, 'device', m.device,
        'plantNumber', m.plant, 'sensorId', m.sensor_id::text, 'wateringAttempt', m.watering_attempt,
        'deviceTime', m.device_time::text, 'receivedAt', m.received_at,
        'calibrationDry', m.calibration_dry, 'calibrationWet', m.calibration_wet
      ) FROM plant_moisture m
        WHERE m.plant_id = p.id AND m.received_at <= transaction_timestamp()
        ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS "lastStoredMoisture",
      CASE WHEN s.id IS NULL THEN NULL ELSE json_build_object(
        'id', s.id::text, 'name', s.name, 'boardId', s.board_id::text, 'enabled', s.enabled,
        'serialBus', s.serial_bus, 'expanderBoard', s.expander_board, 'port', s.port,
        'hardwareUnassigned', b.id IS NULL OR b.deleted_at IS NOT NULL OR p.board_id IS NULL
          OR s.board_id IS DISTINCT FROM p.board_id OR s.serial_bus IS NULL
          OR s.expander_board IS NULL OR s.port IS NULL,
        'calibrationLow', s.calibration_low, 'calibrationHigh', s.calibration_high
      ) END AS sensor,
      CASE WHEN v.id IS NULL THEN NULL ELSE json_build_object(
        'id', v.id::text, 'name', v.name, 'boardId', v.board_id::text, 'enabled', v.enabled
      ) END AS valve,
      CASE WHEN pump.id IS NULL THEN NULL ELSE json_build_object(
        'id', pump.id::text, 'name', pump.name, 'boardId', pump.board_id::text, 'enabled', pump.enabled
      ) END AS pump,
      (SELECT json_build_object(
        'id', e.id::text, 'code', e.code, 'description', e.description, 'receivedAt', e.received_at
      ) FROM device_errors e
        WHERE e.device = p.device AND e.scope = 'plant' AND e.cleared_at IS NULL
          AND (e.plant_sensor_id = s.id OR (e.plant_sensor_id IS NULL AND e.plant = p.plant))
          AND EXISTS (
            SELECT 1 FROM alerts a
            WHERE a.kind = 'board' AND a.closed_at IS NULL
              AND a.parser_error_source = jsonb_build_object(
                'board', e.device, 'scope', e.scope, 'code', e.code, 'plant', e.plant,
                'sensorId', e.plant_sensor_id, 'pump', e.pump, 'target', e.target_type,
                'targetId', e.target, 'targetIdIsDatabaseId', e.target_is_database_id)
          )
        ORDER BY e.received_at DESC, e.id DESC LIMIT 1
      ) AS error
    FROM plants p
    LEFT JOIN boards b ON b.id = p.board_id
    LEFT JOIN devices s ON s.assigned_plant_id = p.id AND s.device_type = 'moisture_sensor' AND s.deleted_at IS NULL
    LEFT JOIN devices v ON v.assigned_plant_id = p.id AND v.device_type = 'valve' AND v.deleted_at IS NULL
    LEFT JOIN plant_water_pumps pw ON pw.plant_id = p.id AND pw.deleted_at IS NULL
    LEFT JOIN devices pump ON pump.id = pw.pump_device_id AND pump.deleted_at IS NULL
    WHERE ($1::bigint IS NULL AND p.deleted_at IS NULL) OR p.id = $1::bigint
    ORDER BY p.id
  `, [plantId]);
  app.get("/internal/plants/config", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    try
    {
      const { rows } = await loadPlantCurrentRows(null);
      let diagnosticsState: "available" | "unavailable" | "not_configured" = "not_configured";
      let boards: ParserSnapshot["boards"] | null = null;
      if(parserDiagnostics)
      {
        try
        {
          boards = (await readParserDiagnostics(parserDiagnostics.url, parserDiagnostics.secret)).boards;
          diagnosticsState = "available";
        }
        catch(error)
        {
          diagnosticsState = "unavailable";
          request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Plant parser diagnostics unavailable");
        }
      }
      return { diagnosticsState, items: rows.map((row) => plantCurrentView(row, boards)) };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Params: { id: string } }>("/internal/plants/:id", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant ID" } });
    try
    {
      const { rows } = await loadPlantCurrentRows(request.params.id);
      const plant = rows[0];
      if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Plant not found" } });
      let diagnosticsState: "available" | "unavailable" | "not_configured" = "not_configured";
      let boards: ParserSnapshot["boards"] | null = null;
      if(parserDiagnostics)
      {
        try
        {
          boards = (await readParserDiagnostics(parserDiagnostics.url, parserDiagnostics.secret)).boards;
          diagnosticsState = "available";
        }
        catch(error)
        {
          diagnosticsState = "unavailable";
          request.log.warn({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Plant parser diagnostics unavailable");
        }
      }
      return { diagnosticsState, ...plantCurrentView(plant, boards) };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Querystring: Record<string, unknown> }>("/internal/plants/history", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const query = request.query;
    if(!query || typeof query !== "object" || Array.isArray(query) ||
      Object.keys(query).some((key) => key !== "status" && key !== "before") ||
      (query.status !== undefined && (typeof query.status !== "string" || !["all", "active", "deleted"].includes(query.status))) ||
      (query.before !== undefined && !validDatabaseId(query.before)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant history filters" } });
    try
    {
      const { rows } = await pool.query<{ id: string }>(`
        SELECT p.id, p.name, p.board_id AS "boardId", b.name AS "boardName", p.device AS "recordedBoard",
          p.plant AS "plantNumber", p.created_at AS "createdAt", p.deleted_at AS "deletedAt"
        FROM plants p LEFT JOIN boards b ON b.id = p.board_id
        WHERE ($1::text = 'all' OR ($1::text = 'active' AND p.deleted_at IS NULL)
          OR ($1::text = 'deleted' AND p.deleted_at IS NOT NULL))
          AND ($2::bigint IS NULL OR p.id < $2::bigint)
        ORDER BY p.id DESC LIMIT 51
      `, [query.status ?? "all", query.before ?? null]);
      const items = rows.slice(0, 50);
      const last = items.at(-1);
      if(rows.length > 50 && !last) throw new Error("Missing plant pagination cursor");
      return { items, nextBefore: rows.length > 50 && last ? last.id : null };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Params: { id: string }; Querystring: Record<string, unknown> }>("/internal/plants/:id/moisture-history", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const query = request.query;
    if(!validDatabaseId(request.params.id) || !isRecord(query) ||
      Object.keys(query).some((key) => key !== "before") ||
      (query.before !== undefined && !validDatabaseId(query.before)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant moisture history request" } });
    try
    {
      const { rows } = await pool.query<{
        id: string; name: string; deletedAt: Date | null; asOf: Date; from: Date;
        validCursor: boolean; readings: { id: string }[]; previous: object | null; daily: object[];
      }>(`
        WITH period AS (
          SELECT transaction_timestamp() AS "asOf", transaction_timestamp() - interval '720 hours' AS "from"
        ), cursor_row AS (
          SELECT m.received_at, m.id FROM plant_moisture m CROSS JOIN period
          WHERE m.id = $2::bigint AND m.plant_id = $1::bigint
            AND m.received_at >= period."from" AND m.received_at < period."asOf"
        ), prior_attempt AS (
          SELECT m.watering_attempt FROM plant_moisture m CROSS JOIN period
          WHERE m.plant_id = $1::bigint AND m.received_at < period."from"
          ORDER BY m.received_at DESC, m.id DESC LIMIT 1
        ), daily_readings AS (
          SELECT m.id, m.received_at, m.value, m.moisture_percent, m.watering_attempt,
            lag(m.watering_attempt) OVER (ORDER BY m.received_at, m.id) AS prior_attempt
          FROM plant_moisture m CROSS JOIN period
          WHERE m.plant_id = $1::bigint AND m.received_at >= period."from" AND m.received_at < period."asOf"
        ), daily_deltas AS (
          SELECT r.*, CASE
            WHEN COALESCE(r.prior_attempt, prior_attempt.watering_attempt) IS NULL THEN 0
            WHEN r.watering_attempt >= COALESCE(r.prior_attempt, prior_attempt.watering_attempt)
              THEN r.watering_attempt - COALESCE(r.prior_attempt, prior_attempt.watering_attempt)
            ELSE r.watering_attempt
          END AS waterings
          FROM daily_readings r LEFT JOIN prior_attempt ON true
        ), daily_summary AS (
          SELECT to_char((m.received_at AT TIME ZONE $3)::date, 'YYYY-MM-DD') AS day,
            count(*)::int AS readings, min(m.value) AS minimum,
            avg(m.value)::double precision AS average, max(m.value) AS maximum,
            count(m.moisture_percent)::int AS calibrated_readings,
            min(m.moisture_percent) AS percent_minimum,
            avg(m.moisture_percent)::double precision AS percent_average,
            max(m.moisture_percent) AS percent_maximum, sum(m.waterings)::int AS waterings
          FROM daily_deltas m
          GROUP BY (m.received_at AT TIME ZONE $3)::date
        )
        SELECT p.id, p.name, p.deleted_at AS "deletedAt", period."asOf", period."from",
          ($2::bigint IS NULL OR EXISTS (SELECT 1 FROM cursor_row)) AS "validCursor",
          COALESCE((SELECT json_agg(json_build_object(
            'id', page.id::text, 'value', page.value, 'moisturePercent', page.moisture_percent,
            'wateringAttempt', page.watering_attempt,
            'deviceTime', page.device_time::text, 'receivedAt', page.received_at
          ) ORDER BY page.received_at DESC, page.id DESC) FROM (
            SELECT m.id, m.value, m.moisture_percent, m.watering_attempt, m.device_time, m.received_at
            FROM plant_moisture m
            WHERE m.plant_id = p.id AND m.received_at >= period."from" AND m.received_at < period."asOf"
              AND ($2::bigint IS NULL OR (m.received_at, m.id) < (SELECT received_at, id FROM cursor_row))
            ORDER BY m.received_at DESC, m.id DESC LIMIT 101
          ) page), '[]'::json) AS readings,
          (SELECT json_build_object(
            'id', m.id::text, 'value', m.value, 'moisturePercent', m.moisture_percent,
            'wateringAttempt', m.watering_attempt,
            'deviceTime', m.device_time::text, 'receivedAt', m.received_at
          ) FROM plant_moisture m
            WHERE m.plant_id = p.id AND m.received_at < period."from"
            ORDER BY m.received_at DESC, m.id DESC LIMIT 1) AS previous,
          COALESCE((SELECT json_agg(json_build_object(
            'day', summary.day, 'readings', summary.readings,
            'minimum', summary.minimum, 'average', summary.average, 'maximum', summary.maximum,
            'waterings', summary.waterings,
            'calibratedReadings', summary.calibrated_readings,
            'percentMinimum', summary.percent_minimum, 'percentAverage', summary.percent_average,
            'percentMaximum', summary.percent_maximum
          ) ORDER BY summary.day DESC) FROM daily_summary summary), '[]'::json) AS daily
        FROM plants p CROSS JOIN period WHERE p.id = $1::bigint
      `, [request.params.id, query.before ?? null, "UTC"]);
      const result = rows[0];
      if(!result) return reply.code(404).send({ error: { code: "not_found", message: "Plant not found" } });
      if(!result.validCursor) return reply.code(400).send({ error: { code: "validation", message: "Invalid plant moisture cursor" } });
      const readings = result.readings.slice(0, 100);
      const last = readings.at(-1);
      if(result.readings.length > 100 && !last) throw new Error("Missing plant moisture pagination cursor");
      return {
        plant: { id: result.id, name: result.name, deletedAt: result.deletedAt },
        range: { from: result.from, to: result.asOf }, readings, previous: result.previous, daily: result.daily,
        nextBefore: result.readings.length > 100 && last ? last.id : null,
      };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.post("/internal/plants", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    const optionalId = (value: unknown): boolean => value === undefined || value === null ||
      (validDatabaseId(value) && Number.isSafeInteger(Number(value)));
    const optionalInteger = (value: unknown): boolean => value === undefined || value === null ||
      (typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 2147483647);
    if(!isRecord(body) || Object.keys(body).some((key) =>
      !["name", "sensorId", "low", "high", "valveId", "pumpId", "potSize", "plantType"].includes(key)) ||
      typeof body.name !== "string" || !body.name.trim() || body.name.includes("\0") ||
      !validDatabaseId(body.sensorId) || !Number.isSafeInteger(Number(body.sensorId)) ||
      typeof body.low !== "number" || typeof body.high !== "number" ||
      !Number.isFinite(body.low) || !Number.isFinite(body.high) || body.low < 0 || body.high > 100 ||
      Math.fround(body.low) >= Math.fround(body.high) ||
      !optionalId(body.valveId) || !optionalId(body.pumpId) ||
      !optionalInteger(body.potSize) || !optionalInteger(body.plantType))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant configuration" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const name = body.name.trim();
    const sensorId = body.sensorId;
    const low = Math.fround(body.low);
    const high = Math.fround(body.high);
    const valveId = typeof body.valveId === "string" ? body.valveId : null;
    const pumpId = typeof body.pumpId === "string" ? body.pumpId : null;
    const potSize = typeof body.potSize === "number" ? body.potSize : null;
    const plantType = typeof body.plantType === "number" ? body.plantType : null;
    let boardId: string;
    try
    {
      const sensor = (await pool.query<{ boardId: string | null }>(`
        SELECT board_id::text AS "boardId" FROM devices
        WHERE id = $1::bigint AND device_type = 'moisture_sensor' AND deleted_at IS NULL
      `, [sensorId])).rows[0];
      if(!sensor?.boardId)
        return reply.code(409).send({ error: { code: "conflict", message: "Moisture sensor is unavailable" } });
      boardId = sensor.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    return configurationCache.withBoardLock(boardId, async (refresh, invalidate) => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let saved: { id: string; sensor: AvailableMoistureSensor } | undefined;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const sensor = await lockAvailableMoistureSensor(client, sensorId, boardId);
        const equipment = await client.query<{
          id: string; type: string; boardId: string | null; enabled: boolean; assigned: string | null;
          serialBus: number | null; expander: number | null; relay: number | null; relayConflict: boolean;
        }>(`
          SELECT d.id::text, d.device_type AS type, d.board_id::text AS "boardId", d.enabled,
            d.assigned_plant_id::text AS assigned, d.serial_bus AS "serialBus", d.expander_board AS expander, d.relay,
            EXISTS (SELECT 1 FROM devices other WHERE other.id <> d.id AND other.deleted_at IS NULL
              AND other.board_id = d.board_id AND other.expander_board = d.expander_board AND other.relay = d.relay
              AND (other.serial_bus = d.serial_bus OR other.serial_bus IS NULL OR d.serial_bus IS NULL)) AS "relayConflict"
          FROM devices d WHERE d.id = ANY($1::bigint[]) AND d.deleted_at IS NULL ORDER BY d.id FOR UPDATE
        `, [[valveId, pumpId].filter((id): id is string => id !== null)]);
        const valve = equipment.rows.find((row) => row.id === valveId);
        const pump = equipment.rows.find((row) => row.id === pumpId);
        const validLocation = (value: number | null): boolean => value !== null && Number.isSafeInteger(value) && value >= 0;
        if(!sensor ||
          (valveId !== null && (!valve || valve.type !== "valve" || valve.boardId !== boardId || !valve.enabled ||
            valve.assigned !== null || !validLocation(valve.expander) || !validLocation(valve.relay) || valve.relayConflict)) ||
          (pumpId !== null && (!pump || pump.type !== "water_pump" || pump.boardId !== boardId || !pump.enabled ||
            !validLocation(pump.serialBus) || !validLocation(pump.expander) || !validLocation(pump.relay) || pump.relayConflict)))
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "conflict", message: "Plant hardware is unavailable or conflicts" } });
        }
        const number = await availablePlantNumber(client, boardId, sensor.board);
        const inserted = await client.query<{ id: string }>(`
          INSERT INTO plants (name, device, plant, board_id, moisture_low, moisture_high,
            watering_enabled, pot_size, plant_type)
          VALUES ($1, $2, $3::integer, $4::bigint, $5, $6, false, $7::integer, $8::integer)
          RETURNING id::text
        `, [name, sensor.board, number, boardId, low, high, potSize, plantType]);
        const id = inserted.rows[0]?.id;
        if(!id) throw new Error("Missing created plant ID");
        await client.query("UPDATE devices SET assigned_plant_id = $2::bigint, updated_at = now() WHERE id = $1::bigint",
          [sensorId, id]);
        if(valveId) await client.query(
          "UPDATE devices SET assigned_plant_id = $2::bigint, updated_at = now() WHERE id = $1::bigint", [valveId, id]);
        if(pumpId) await client.query(
          "INSERT INTO plant_water_pumps (plant_id, pump_device_id) VALUES ($1::bigint, $2::bigint)", [id, pumpId]);
        await client.query("COMMIT");
        transaction = false;
        saved = { id, sensor };
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Plant creation rollback failed"); }
        }
        invalidate();
        if(databaseErrorCode(error) === "23505")
          return reply.code(409).send({ error: { code: "conflict", message: "Plant or hardware conflicts with an active record" } });
        request.log.error({ code: databaseErrorCode(error) }, "Plant creation database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Plant creation could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      if(!saved) throw new Error("Missing created plant");
      invalidate();
      void topicHub.publish(["plant", `plant/${saved.id}`, "dashboard"], saved.id)
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant creation refresh"));
      try
      {
        if(!parserDiagnostics) throw new Error("Parser is unavailable");
        const configured = await configurePlantSensor(refresh, parserDiagnostics, saved.id, sensorId, saved.sensor, low, high);
        if((valveId && !configured.valve) || (pumpId && !configured.pump))
          return reply.code(502).send({ id: saved.id, status: "partial_failure", persisted: true,
            sensorId, parser: "confirmed", wateringEnabled: false,
            error: { code: "configuration", message: "Plant was created, but watering equipment requires synchronization" } });
        return reply.code(201).send({ id: saved.id, status: "created", persisted: true,
          sensorId, parser: "confirmed", wateringEnabled: false });
      }
      catch(error)
      {
        request.log.warn({ boardId, code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Plant was created but sensor configuration was not confirmed");
        return reply.code(502).send({ id: saved.id, status: "partial_failure", persisted: true, sensorId,
          wateringEnabled: false, error: { code: "parser", message: "Plant was created, but its sensor configuration was not confirmed" } });
      }
    });
  });
  app.put<{ Params: { id: string } }>("/internal/plants/:id/name", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant ID" } });
    const body = request.body;
    if(!body || typeof body !== "object" || Array.isArray(body) ||
      !("name" in body) || typeof body.name !== "string" || !body.name.trim() || body.name.includes("\0"))
      return reply.code(400).send({ error: { code: "validation", message: "Plant name is required" } });
    try
    {
      const { rows } = await pool.query<{ id: string; name: string; updatedAt: Date }>(`
        UPDATE plants SET name = $2, updated_at = now()
        WHERE id = $1::bigint AND deleted_at IS NULL
        RETURNING id, name, updated_at AS "updatedAt"
      `, [request.params.id, body.name.trim()]);
      if(!rows[0]) return reply.code(404).send({ error: { code: "not_found", message: "Active plant not found" } });
      void topicHub.publish(["plant", `plant/${rows[0].id}`], rows[0].id).catch((error: unknown) => {
        request.log.error({ err: error }, "Failed to publish plant rename refresh");
      });
      return rows[0];
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.delete<{ Params: { id: string } }>("/internal/plants/:id", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant ID" } });
    let boardId: string | null;
    try
    {
      const plant = (await pool.query<{ boardId: string | null }>(
        "SELECT board_id AS \"boardId\" FROM plants WHERE id = $1::bigint AND deleted_at IS NULL", [request.params.id],
      )).rows[0];
      if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Active plant not found" } });
      boardId = plant.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const change = async (
      _refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void,
    ): Promise<FastifyReply> => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let plant: {
        id: string; boardId: string | null; boardName: string | null; number: number; sensorId: string | null;
      } | undefined;
      let alertChanged = false;
      try
      {
        const activeClient = await pool.connect();
        client = activeClient;
        await activeClient.query("BEGIN");
        transaction = true;
        await lockAlarmReading(activeClient, { measurement: "moisture", resource: "plant", id: request.params.id });
        plant = (await activeClient.query<{
          id: string; boardId: string | null; boardName: string | null; number: number; sensorId: string | null;
        }>(`
          SELECT p.id, p.board_id::text AS "boardId", b.name AS "boardName", p.plant AS number,
            (SELECT d.id::text FROM devices d
              WHERE d.assigned_plant_id = p.id AND d.device_type = 'moisture_sensor' AND d.deleted_at IS NULL
              ORDER BY d.id LIMIT 1) AS "sensorId"
          FROM plants p LEFT JOIN boards b ON b.id = p.board_id AND b.deleted_at IS NULL
          WHERE p.id = $1::bigint AND p.deleted_at IS NULL FOR UPDATE OF p
        `, [request.params.id])).rows[0];
        if(!plant)
        {
          await activeClient.query("ROLLBACK");
          transaction = false;
          return reply.code(404).send({ error: { code: "not_found", message: "Active plant not found" } });
        }
        if(plant.boardId !== boardId)
        {
          await activeClient.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "assignment_changed", message: "Plant board assignment changed" } });
        }
        await activeClient.query("UPDATE plants SET deleted_at = now(), updated_at = now() WHERE id = $1::bigint", [plant.id]);
        await activeClient.query(`UPDATE devices SET assigned_plant_id = NULL, updated_at = now()
          WHERE assigned_plant_id = $1::bigint AND device_type = 'moisture_sensor' AND deleted_at IS NULL`, [plant.id]);
        const closed = await activeClient.query(`UPDATE alerts SET closed_at = now(), closing_reason = 'plant_deleted'
          WHERE plant_id = $1::bigint AND closed_at IS NULL`, [plant.id]);
        alertChanged = Boolean(closed.rowCount);
        await activeClient.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Plant removal rollback failed"); }
        }
        await databaseFailure(request, reply, error);
        return reply;
      }
      finally { client?.release(discard); }
      if(!plant) throw new Error("Missing removed plant");
      invalidate?.();
      void topicHub.publish(["plant", "dashboard", ...(alertChanged ? ["alert"] : [])])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant removal refresh"));
      void topicHub.publish([`plant/${plant.id}`], plant.id)
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant removal detail refresh"));
      if(!boardId || !plant.boardName || !plant.sensorId)
        return reply.send({ id: plant.id, status: "deleted", persisted: true, parser: "unconfigured" });
      try
      {
        if(!parserDiagnostics) throw new Error("Parser command API is not configured");
        const sensorId = Number(plant.sensorId);
        if(!Number.isSafeInteger(sensorId) || sensorId <= 0)
          throw new Error("Sensor ID cannot be represented by the serial protocol");
        await removeParserPlant(parserDiagnostics.url, parserDiagnostics.secret,
          plant.boardName, boardId, sensorId, plant.id);
        return reply.send({ id: plant.id, status: "deleted", persisted: true, parser: "confirmed" });
      }
      catch(error)
      {
        request.log.warn({ boardId, code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Plant was deleted but board removal was not confirmed");
        return reply.code(502).send({ status: "partial_failure", persisted: true, id: plant.id,
          error: { code: "parser", message: "Plant was deleted, but its board removal was not confirmed" } });
      }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, change) : change();
  });
  app.put<{ Params: { id: string } }>("/internal/plants/:id/sensor", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id) || !isRecord(request.body) || Object.keys(request.body).length !== 1 ||
      !validDatabaseId(request.body.sensorId) || !Number.isSafeInteger(Number(request.body.sensorId)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant or sensor ID" } });
    if(!configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const plantId = request.params.id;
    const sensorId = request.body.sensorId;
    let originalBoard: string | null;
    let targetBoard: string;
    try
    {
      const plant = (await pool.query<{ boardId: string | null }>(`
        SELECT board_id::text AS "boardId" FROM plants WHERE id = $1::bigint AND deleted_at IS NULL
      `, [plantId])).rows[0];
      if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Active plant not found" } });
      const sensor = (await pool.query<{ boardId: string | null }>(`
        SELECT board_id::text AS "boardId" FROM devices
        WHERE id = $1::bigint AND device_type = 'moisture_sensor' AND deleted_at IS NULL
      `, [sensorId])).rows[0];
      if(!sensor?.boardId)
        return reply.code(409).send({ error: { code: "conflict", message: "Moisture sensor is unavailable" } });
      originalBoard = plant.boardId;
      targetBoard = sensor.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    return withPlantBoardLocks(configurationCache, [originalBoard, targetBoard], async (locks) => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let saved: {
        sensor: AvailableMoistureSensor; low: number; high: number; wateringPending: boolean;
        hasValve: boolean; hasPump: boolean; previous: { id: string; boardId: string | null; board: string | null } | null;
      } | undefined;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const plant = (await client.query<{
          boardId: string | null; low: number | null; high: number | null; watering: boolean;
          wateringPending: boolean; hasValve: boolean; hasPump: boolean;
        }>(`
          SELECT p.board_id::text AS "boardId", p.moisture_low AS low, p.moisture_high AS high,
            p.watering_enabled AS watering, p.watering_sync_pending AS "wateringPending",
            EXISTS (SELECT 1 FROM devices d WHERE d.assigned_plant_id = p.id AND d.device_type = 'valve'
              AND d.deleted_at IS NULL) AS "hasValve",
            EXISTS (SELECT 1 FROM plant_water_pumps pw WHERE pw.plant_id = p.id AND pw.deleted_at IS NULL) AS "hasPump"
          FROM plants p WHERE p.id = $1::bigint AND p.deleted_at IS NULL FOR UPDATE OF p
        `, [plantId])).rows[0];
        const previous = (await client.query<{ id: string; boardId: string | null; board: string | null }>(`
          SELECT d.id::text, d.board_id::text AS "boardId", b.name AS board
          FROM devices d LEFT JOIN boards b ON b.id = d.board_id AND b.deleted_at IS NULL
          WHERE d.assigned_plant_id = $1::bigint AND d.device_type = 'moisture_sensor' AND d.deleted_at IS NULL
          FOR UPDATE OF d
        `, [plantId])).rows[0] ?? null;
        if(!plant || plant.boardId !== originalBoard ||
          (previous?.boardId !== null && previous?.boardId !== undefined && previous.boardId !== originalBoard))
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "assignment_changed", message: "Plant or sensor assignment changed" } });
        }
        if(previous?.id === sensorId)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.send({ id: plantId, status: "unchanged", sensorId, persisted: true });
        }
        const sensor = await lockAvailableMoistureSensor(client, sensorId, targetBoard);
        if(!sensor || plant.low === null || plant.high === null ||
          !Number.isFinite(plant.low) || !Number.isFinite(plant.high) ||
          plant.low < 0 || plant.high > 100 || Math.fround(plant.low) >= Math.fround(plant.high))
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "conflict", message: "Plant or calibrated sensor is unavailable" } });
        }
        const number = originalBoard === targetBoard ? null : await availablePlantNumber(client, targetBoard, sensor.board);
        if(previous) await client.query("UPDATE devices SET assigned_plant_id = NULL, updated_at = now() WHERE id = $1::bigint",
          [previous.id]);
        await client.query(`UPDATE plants SET board_id = $2::bigint, device = $3,
          plant = COALESCE($4::integer, plant), watering_sync_pending = watering_sync_pending OR watering_enabled,
          updated_at = now() WHERE id = $1::bigint`, [plantId, targetBoard, sensor.board, number]);
        await client.query("UPDATE devices SET assigned_plant_id = $2::bigint, updated_at = now() WHERE id = $1::bigint",
          [sensorId, plantId]);
        await client.query("COMMIT");
        transaction = false;
        saved = { sensor, low: plant.low, high: plant.high, previous,
          wateringPending: plant.wateringPending || plant.watering, hasValve: plant.hasValve, hasPump: plant.hasPump };
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Plant sensor change rollback failed"); }
        }
        for(const lock of locks.values()) lock.invalidate();
        if(databaseErrorCode(error) === "23505")
          return reply.code(409).send({ error: { code: "conflict", message: "Plant or sensor conflicts with an active record" } });
        request.log.error({ code: databaseErrorCode(error) }, "Plant sensor change database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Sensor change could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      if(!saved) throw new Error("Missing changed plant sensor");
      for(const lock of locks.values()) lock.invalidate();
      void topicHub.publish(["plant", `plant/${plantId}`, "dashboard"], plantId)
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant sensor change refresh"));
      let removed: "confirmed" | "unconfigured" | "unconfirmed" = "unconfigured";
      if(saved.previous?.boardId)
      {
        try
        {
          const number = Number(saved.previous.id);
          const refresh = locks.get(saved.previous.boardId)?.refresh;
          if(!saved.previous.board || !Number.isSafeInteger(number) || !parserDiagnostics || !refresh)
            throw new Error("Previous board or sensor is unavailable");
          const previousSnapshot = await refresh();
          if(previousSnapshot.moistureIdentities.some((identity) => identity.plant === number))
            throw new Error("Previous sensor remains in the board configuration");
          await removeParserPlant(parserDiagnostics.url, parserDiagnostics.secret,
            saved.previous.board, saved.previous.boardId, number, plantId);
          removed = "confirmed";
        }
        catch(error)
        {
          removed = "unconfirmed";
          request.log.warn({ boardId: saved.previous.boardId,
            code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Previous plant sensor removal was not confirmed");
        }
      }
      let added: "confirmed" | "unconfirmed" = "unconfirmed";
      let configured = { pump: false, valve: false };
      try
      {
        const refresh = locks.get(targetBoard)?.refresh;
        if(!refresh || !parserDiagnostics) throw new Error("Board configuration or parser is unavailable");
        configured = await configurePlantSensor(refresh, parserDiagnostics, plantId, sensorId, saved.sensor, saved.low, saved.high);
        added = "confirmed";
      }
      catch(error)
      {
        request.log.warn({ boardId: targetBoard,
          code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
        "New plant sensor configuration was not confirmed");
      }
      if(removed === "unconfirmed" || added === "unconfirmed" || saved.wateringPending ||
        (saved.hasValve && !configured.valve) || (saved.hasPump && !configured.pump))
        return reply.code(502).send({ id: plantId, status: "partial_failure", persisted: true, sensorId,
          previousSensor: removed, sensor: added, wateringSyncPending: saved.wateringPending,
          error: { code: removed === "unconfirmed" || added === "unconfirmed" ? "parser" : "configuration",
            message: "Sensor assignment was saved, but board synchronization is incomplete" } });
      return reply.send({ id: plantId, status: "confirmed", persisted: true, sensorId,
        previousSensor: removed, sensor: added, wateringSyncPending: false });
    });
  });
  app.delete<{ Params: { id: string } }>("/internal/plants/:id/sensor", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant ID" } });
    const plantId = request.params.id;
    let boardId: string | null;
    try
    {
      const plant = (await pool.query<{ boardId: string | null }>(`
        SELECT board_id::text AS "boardId" FROM plants WHERE id = $1::bigint AND deleted_at IS NULL
      `, [plantId])).rows[0];
      if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Active plant not found" } });
      boardId = plant.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const change = async (refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void): Promise<FastifyReply> => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      let sensor: { id: string; boardId: string | null; boardName: string | null } | undefined;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const plant = (await client.query<{ boardId: string | null }>(`
          SELECT board_id::text AS "boardId" FROM plants
          WHERE id = $1::bigint AND deleted_at IS NULL FOR UPDATE
        `, [plantId])).rows[0];
        if(!plant || plant.boardId !== boardId)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "assignment_changed", message: "Plant or board assignment changed" } });
        }
        sensor = (await client.query<{ id: string; boardId: string | null; boardName: string | null }>(`
          SELECT d.id::text, d.board_id::text AS "boardId", b.name AS "boardName"
          FROM devices d LEFT JOIN boards b ON b.id = d.board_id AND b.deleted_at IS NULL
          WHERE d.assigned_plant_id = $1::bigint AND d.device_type = 'moisture_sensor' AND d.deleted_at IS NULL
          FOR UPDATE OF d
        `, [plantId])).rows[0];
        if(sensor?.boardId && sensor.boardId !== boardId)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "assignment_changed", message: "Sensor is assigned to a different board" } });
        }
        if(sensor)
        {
          await client.query("UPDATE devices SET assigned_plant_id = NULL, updated_at = now() WHERE id = $1::bigint", [sensor.id]);
          await client.query(`UPDATE plants SET watering_sync_pending = watering_sync_pending OR watering_enabled,
            updated_at = now() WHERE id = $1::bigint`, [plantId]);
        }
        await client.query("COMMIT");
        transaction = false;
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Plant sensor removal rollback failed"); }
        }
        invalidate?.();
        request.log.error({ code: databaseErrorCode(error) }, "Plant sensor removal database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Sensor removal could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
      if(!sensor) return reply.send({ id: plantId, status: "unconfigured", persisted: true, sensorId: null });
      invalidate?.();
      void topicHub.publish(["plant", `plant/${plantId}`, "dashboard"], plantId)
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant sensor removal refresh"));
      if(!sensor.boardId || !sensor.boardName)
        return reply.send({ id: plantId, status: "unconfigured", persisted: true, sensorId: null });
      try
      {
        if(!parserDiagnostics || !refresh) throw new Error("Parser or board configuration is not available");
        const sensorId = Number(sensor.id);
        if(!Number.isSafeInteger(sensorId) || sensorId <= 0)
          throw new Error("Sensor ID cannot be represented by the serial protocol");
        const snapshot = await refresh();
        if(snapshot.moistureIdentities.some((identity) => identity.plant === sensorId))
          throw new Error("Removed sensor remains in the board configuration");
        await removeParserPlant(parserDiagnostics.url, parserDiagnostics.secret,
          sensor.boardName, sensor.boardId, sensorId, plantId);
        return reply.send({ id: plantId, status: "confirmed", persisted: true, sensorId: null });
      }
      catch(error)
      {
        request.log.warn({ boardId, code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Plant sensor was released but board removal was not confirmed");
        return reply.code(502).send({ status: "partial_failure", persisted: true, id: plantId, sensorId: null,
          error: { code: "parser", message: "Sensor was released, but its board removal was not confirmed" } });
      }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, change) : change();
  });
  app.post<{ Params: { id: string } }>("/internal/plants/:id/restore", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id) || !isRecord(request.body) ||
      Object.keys(request.body).length !== 1 ||
      (request.body.sensorId !== null && !validDatabaseId(request.body.sensorId)))
      return reply.code(400).send({ error: { code: "validation", message: "Restore requires a plant ID and sensor ID or null" } });
    const selectedSensor = request.body.sensorId;
    if(selectedSensor !== null)
    {
      if(!configurationCache)
        return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
      const sensorNumber = Number(selectedSensor);
      if(!Number.isSafeInteger(sensorNumber))
        return reply.code(400).send({ error: { code: "validation", message: "Sensor ID cannot be represented by the serial protocol" } });
      let originalBoard: string | null;
      let targetBoard: string;
      try
      {
        const plant = (await pool.query<{ boardId: string | null }>(`
          SELECT board_id::text AS "boardId" FROM plants WHERE id = $1::bigint AND deleted_at IS NOT NULL
        `, [request.params.id])).rows[0];
        if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Deleted plant not found" } });
        const sensor = (await pool.query<{ boardId: string | null }>(`
          SELECT board_id::text AS "boardId" FROM devices
          WHERE id = $1::bigint AND device_type = 'moisture_sensor' AND deleted_at IS NULL
        `, [selectedSensor])).rows[0];
        if(!sensor?.boardId)
          return reply.code(409).send({ error: { code: "conflict", message: "Moisture sensor is unavailable" } });
        originalBoard = plant.boardId;
        targetBoard = sensor.boardId;
      }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
      return withPlantBoardLocks(configurationCache, [originalBoard, targetBoard], async (locks) => {
        let client: pg.PoolClient | undefined;
        let transaction = false;
        let discard = false;
        let saved: {
          sensor: AvailableMoistureSensor; low: number; high: number;
          wateringPending: boolean; hasValve: boolean; hasPump: boolean;
        } | undefined;
        try
        {
          client = await pool.connect();
          await client.query("BEGIN");
          transaction = true;
          const plant = (await client.query<{
            boardId: string | null; low: number | null; high: number | null; watering: boolean;
            wateringPending: boolean; hasValve: boolean; hasPump: boolean;
          }>(`
            SELECT p.board_id::text AS "boardId", p.moisture_low AS low, p.moisture_high AS high,
              p.watering_enabled AS watering, p.watering_sync_pending AS "wateringPending",
              EXISTS (SELECT 1 FROM devices d WHERE d.assigned_plant_id = p.id AND d.device_type = 'valve'
                AND d.deleted_at IS NULL) AS "hasValve",
              EXISTS (SELECT 1 FROM plant_water_pumps pw WHERE pw.plant_id = p.id AND pw.deleted_at IS NULL) AS "hasPump"
            FROM plants p WHERE p.id = $1::bigint AND p.deleted_at IS NOT NULL FOR UPDATE OF p
          `, [request.params.id])).rows[0];
          const sensor = await lockAvailableMoistureSensor(client, selectedSensor, targetBoard);
          const assigned = await client.query(`SELECT id FROM devices
            WHERE assigned_plant_id = $1::bigint AND device_type = 'moisture_sensor' AND deleted_at IS NULL
            FOR UPDATE`, [request.params.id]);
          if(!plant || plant.boardId !== originalBoard || !sensor || assigned.rowCount !== 0 ||
            plant.low === null || plant.high === null || !Number.isFinite(plant.low) || !Number.isFinite(plant.high) ||
            plant.low < 0 || plant.high > 100 || Math.fround(plant.low) >= Math.fround(plant.high))
          {
            await client.query("ROLLBACK");
            transaction = false;
            return reply.code(409).send({ error: { code: "conflict", message: "Plant or calibrated sensor is unavailable" } });
          }
          const number = await availablePlantNumber(client, targetBoard, sensor.board);
          await client.query(`UPDATE plants SET deleted_at = NULL, board_id = $2::bigint, device = $3, plant = $4::integer,
            watering_sync_pending = watering_sync_pending OR watering_enabled, updated_at = now()
            WHERE id = $1::bigint`, [request.params.id, targetBoard, sensor.board, number]);
          await client.query("UPDATE devices SET assigned_plant_id = $2::bigint, updated_at = now() WHERE id = $1::bigint",
            [selectedSensor, request.params.id]);
          await client.query("COMMIT");
          transaction = false;
          saved = { sensor, low: plant.low, high: plant.high,
            wateringPending: plant.wateringPending || plant.watering, hasValve: plant.hasValve, hasPump: plant.hasPump };
        }
        catch(error)
        {
          discard = true;
          if(transaction && client)
          {
            try { await client.query("ROLLBACK"); }
            catch(rollbackError) { request.log.error({ err: rollbackError }, "Plant restore rollback failed"); }
          }
          for(const lock of locks.values()) lock.invalidate();
          if(databaseErrorCode(error) === "23505")
            return reply.code(409).send({ error: { code: "conflict", message: "Plant or sensor conflicts with an active record" } });
          request.log.error({ code: databaseErrorCode(error) }, "Plant restore database outcome is unknown");
          return reply.code(503).send({ status: "partial_failure", persisted: null,
            error: { code: "database_unavailable", message: "Plant restoration could not be saved or confirmed" } });
        }
        finally { client?.release(discard); }
        if(!saved) throw new Error("Missing restored plant configuration");
        for(const lock of locks.values()) lock.invalidate();
        void topicHub.publish(["plant", `plant/${request.params.id}`, "dashboard"], request.params.id)
          .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant restore refresh"));
        try
        {
          const refresh = locks.get(targetBoard)?.refresh;
          if(!refresh || !parserDiagnostics) throw new Error("Board configuration or parser is unavailable");
          const configured = await configurePlantSensor(refresh, parserDiagnostics, request.params.id, selectedSensor,
            saved.sensor, saved.low, saved.high);
          if(saved.wateringPending || (saved.hasValve && !configured.valve) || (saved.hasPump && !configured.pump))
            return reply.code(502).send({ id: request.params.id, status: "partial_failure", persisted: true,
              sensorId: selectedSensor, parser: "confirmed", wateringSyncPending: saved.wateringPending,
              error: { code: "configuration", message: "Sensor was restored, but saved watering configuration requires synchronization" } });
          return reply.send({ id: request.params.id, status: "restored", persisted: true, sensorId: selectedSensor,
            parser: "confirmed", wateringSyncPending: saved.wateringPending });
        }
        catch(error)
        {
          request.log.warn({ boardId: targetBoard, code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
            "Plant was restored but sensor configuration was not confirmed");
          return reply.code(502).send({ id: request.params.id, status: "partial_failure", persisted: true,
            sensorId: selectedSensor, wateringSyncPending: saved.wateringPending,
            error: { code: "parser", message: "Plant was restored, but its sensor configuration was not confirmed" } });
        }
      });
    }
    let boardId: string | null;
    try
    {
      const plant = (await pool.query<{ boardId: string | null }>(
        `SELECT board_id::text AS "boardId" FROM plants WHERE id = $1::bigint AND deleted_at IS NOT NULL`,
        [request.params.id],
      )).rows[0];
      if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Deleted plant not found" } });
      boardId = plant.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });
    const restore = async (_refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void) => {
      let client: pg.PoolClient | undefined;
      let transaction = false;
      let discard = false;
      try
      {
        client = await pool.connect();
        await client.query("BEGIN");
        transaction = true;
        const plant = (await client.query<{ device: string; number: number; boardId: string | null }>(`
          SELECT device, plant AS number, board_id::text AS "boardId" FROM plants
          WHERE id = $1::bigint AND deleted_at IS NOT NULL FOR UPDATE
        `, [request.params.id])).rows[0];
        const assigned = await client.query(`SELECT id FROM devices
          WHERE assigned_plant_id = $1::bigint AND device_type = 'moisture_sensor' AND deleted_at IS NULL FOR UPDATE`,
        [request.params.id]);
        if(!plant || plant.boardId !== boardId || assigned.rowCount !== 0)
        {
          await client.query("ROLLBACK");
          transaction = false;
          return reply.code(409).send({ error: { code: "conflict", message: "Plant or sensor assignment changed" } });
        }
        const conflict = await client.query<{ present: boolean }>(`
          SELECT EXISTS (SELECT 1 FROM plants WHERE deleted_at IS NULL AND plant = $3::integer
            AND (board_id = $1::bigint OR device = $2)) AS present
        `, [boardId, plant.device, plant.number]);
        const number = conflict.rows[0]?.present ? await availablePlantNumber(client, boardId, plant.device) : String(plant.number);
        await client.query(`UPDATE plants SET deleted_at = NULL, plant = $2::integer, updated_at = now()
          WHERE id = $1::bigint`, [request.params.id, number]);
        await client.query("COMMIT");
        transaction = false;
        invalidate?.();
        void topicHub.publish(["plant", "dashboard"])
          .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant restore refresh"));
        void topicHub.publish([`plant/${request.params.id}`], request.params.id)
          .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant restore detail refresh"));
        return reply.send({ id: request.params.id, status: "restored", persisted: true, sensorId: null });
      }
      catch(error)
      {
        discard = true;
        if(transaction && client)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Plant restore rollback failed"); }
        }
        invalidate?.();
        if(databaseErrorCode(error) === "23505")
          return reply.code(409).send({ error: { code: "conflict", message: "Plant conflicts with an active record" } });
        request.log.error({ code: databaseErrorCode(error) }, "Plant restore database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Plant restoration could not be saved or confirmed" } });
      }
      finally { client?.release(discard); }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, restore) : restore();
  });
  app.put<{ Params: { id: string } }>("/internal/plants/:id/watering", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) ||
      Object.keys(body).length !== 1 || typeof body.enabled !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid watering setting" } });
    const plantId = request.params.id;
    const enabled = body.enabled;
    let boardId: string | null;
    try
    {
      const plant = (await pool.query<{ boardId: string | null }>(
        `SELECT board_id AS "boardId" FROM plants WHERE id = $1::bigint AND deleted_at IS NULL`, [plantId],
      )).rows[0];
      if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Active plant not found" } });
      boardId = plant.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(enabled && (!boardId || !configurationCache?.allowsWatering()))
      return reply.code(409).send({ error: { code: "configuration", message: "Watering is unavailable or disabled by deployment" } });
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });

    const change = async (
      refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void,
    ): Promise<FastifyReply> => {
      if(enabled)
      {
        try
        {
          if(!refresh) throw new Error("Missing board configuration lock");
          const snapshot = await refresh();
          const identity = snapshot.moistureIdentities.find((item) => item.plantId === plantId);
          const commands = snapshot.commands.map((line) => parseCommand("plant", line));
          if(snapshot.boardType !== "plant" || !identity ||
            !commands.some((item) => item?.name === "plant.updatePump" && item.args[0] === identity.plant) ||
            !commands.some((item) => item?.name === "plant.valve" && item.args[0] === identity.plant))
            return reply.code(409).send({ error: { code: "configuration", message: "Complete pump, valve and sensor configuration is required" } });
        }
        catch(error)
        {
          request.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Watering configuration preflight failed");
          return reply.code(503).send({ error: { code: "configuration", message: "Watering configuration could not be verified" } });
        }
      }
      try
      {
        const result = await pool.query(`UPDATE plants SET watering_enabled = $3,
          watering_sync_pending = ($2::bigint IS NOT NULL), updated_at = now()
          WHERE id = $1::bigint AND deleted_at IS NULL AND board_id IS NOT DISTINCT FROM $2::bigint RETURNING id`,
          [plantId, boardId, enabled]);
        if(!result.rowCount)
          return reply.code(409).send({ error: { code: "assignment_changed", message: "Plant or board assignment changed" } });
      }
      catch(error)
      {
        invalidate?.();
        request.log.error({ code: databaseErrorCode(error) }, "Watering database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Watering setting could not be saved or confirmed" } });
      }
      void topicHub.publish(["plant", `plant/${plantId}`, "dashboard"], plantId)
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish watering setting refresh"));
      if(!boardId) return reply.send({ status: "unconfigured", persisted: true, enabled });
      try
      {
        if(!refresh) throw new Error("Missing board configuration lock");
        const snapshot = await refresh();
        const identity = snapshot.moistureIdentities.find((item) => item.plantId === plantId);
        if(!identity) throw new Error("Plant sensor configuration is unavailable");
        const commands = snapshot.commands.map((line) => parseCommand("plant", line));
        if(enabled && (!commands.some((command) => command?.name === "plant.updatePump" && command.args[0] === identity.plant) ||
          !commands.some((command) => command?.name === "plant.valve" && command.args[0] === identity.plant)))
          throw new Error("Enabled watering configuration is unavailable");
        const board = (await pool.query<{ name: string }>(
          "SELECT name FROM boards WHERE id = $1::bigint AND deleted_at IS NULL", [boardId],
        )).rows[0];
        if(!board || !parserDiagnostics) throw new Error("Parser or board is unavailable");
        await setParserWatering(parserDiagnostics.url, parserDiagnostics.secret, board.name, boardId,
          identity.plant, plantId, enabled, enabled ? wateringConfigurationFingerprint(snapshot.commands) : undefined);
        const cleared = await pool.query(`UPDATE plants SET watering_sync_pending = false, updated_at = now()
          WHERE id = $1::bigint AND deleted_at IS NULL AND board_id = $2::bigint
            AND watering_enabled = $3 AND watering_sync_pending = true RETURNING id`, [plantId, boardId, enabled]);
        if(!cleared.rowCount) throw new Error("Plant watering setting changed before synchronization was recorded");
        await refresh();
        void topicHub.publish(["plant", `plant/${plantId}`, "dashboard"], plantId)
          .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish watering synchronization refresh"));
        return reply.send({ status: "written", persisted: true, enabled });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Saved watering setting was not synchronized");
        return reply.code(502).send({ status: "partial_failure", persisted: true, enabled,
          error: { code: "parser", message: "Watering setting was saved, but board synchronization could not be confirmed" } });
      }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, change) : change();
  });
  app.put<{ Params: { id: string } }>("/internal/plants/:id/moisture-range", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!validDatabaseId(request.params.id) || !isRecord(body) ||
      Object.keys(body).some((key) => key !== "low" && key !== "high") ||
      typeof body.low !== "number" || typeof body.high !== "number" ||
      !Number.isFinite(body.low) || !Number.isFinite(body.high) || body.low < 0 || body.high > 100 ||
      Math.fround(body.low) >= Math.fround(body.high))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid plant moisture range" } });
    const plantId = request.params.id;
    const low = body.low;
    const high = body.high;
    let boardId: string | null;
    try
    {
      const plant = (await pool.query<{ boardId: string | null }>(
        `SELECT board_id AS "boardId" FROM plants WHERE id = $1::bigint AND deleted_at IS NULL`, [plantId],
      )).rows[0];
      if(!plant) return reply.code(404).send({ error: { code: "not_found", message: "Active plant not found" } });
      boardId = plant.boardId;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(boardId && !configurationCache)
      return reply.code(503).send({ error: { code: "configuration", message: "Board configuration cache is unavailable" } });

    const change = async (
      refresh?: () => Promise<BoardConfigurationSnapshot>, invalidate?: () => void,
    ): Promise<FastifyReply> => {
      let saved: Awaited<ReturnType<typeof savePlantMoistureRange>>;
      try { saved = await savePlantMoistureRange(pool, plantId, boardId, low, high); }
      catch(error)
      {
        if(error instanceof PlantAssignmentChanged)
          return reply.code(409).send({ error: { code: "assignment_changed", message: error.message } });
        invalidate?.();
        request.log.error({ code: databaseErrorCode(error) }, "Plant range database outcome is unknown");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Plant range could not be saved or confirmed" } });
      }
      void topicHub.publish(["plant", `plant/${plantId}`], plantId)
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant range refresh"));
      void topicHub.publish(["dashboard", ...(saved.alertChanged ? ["alert"] : [])])
        .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish plant alert refresh"));
      const range = { low: saved.low, high: saved.high };
      if(!boardId) return reply.send({ status: "unconfigured", persisted: true, range });

      let snapshot: BoardConfigurationSnapshot;
      try
      {
        if(!refresh) throw new Error("Missing board configuration lock");
        snapshot = await refresh();
      }
      catch(error)
      {
        request.log.error({ code: error instanceof Error ? error.name : "UNKNOWN" }, "Saved plant configuration refresh failed");
        return reply.code(502).send({ status: "partial_failure", persisted: true, range,
          error: { code: "configuration", message: "Plant range was saved, but board configuration could not be refreshed" } });
      }
      const identity = snapshot.moistureIdentities.find((item) => item.plantId === plantId);
      if(!identity) return reply.send({ status: "unconfigured", persisted: true, range });
      try
      {
        const command = snapshot.commands.map((line) => parseCommand("plant", line))
          .find((item) => item?.name === "plant.addPlant" && item.args[0] === identity.plant);
        const args = command?.args;
        if(!args || args.length !== 8 || !args.every((value) => typeof value === "number"))
          throw new Error("Missing configured plant command");
        const [plant, bus, expander, port, dry, wet, low, high] = args;
        if(typeof plant !== "number" || typeof bus !== "number" || typeof expander !== "number" ||
          typeof port !== "number" || typeof dry !== "number" || typeof wet !== "number" ||
          typeof low !== "number" || typeof high !== "number") throw new Error("Invalid configured plant command");
        const board = (await pool.query<{ name: string }>(
          "SELECT name FROM boards WHERE id = $1::bigint AND deleted_at IS NULL", [boardId],
        )).rows[0];
        if(!board || !parserDiagnostics) throw new Error("Parser or board is unavailable");
        await sendParserCommand(parserDiagnostics.url, parserDiagnostics.secret, board.name,
          formatCommand("plant.updatePlant", plant, bus, expander, port, dry, wet, low, high).slice(0, -1),
          boardId, undefined, plantId);
        return reply.send({ status: "written", persisted: true, range });
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN" },
          "Saved plant range was not confirmed by parser");
        return reply.code(502).send({ status: "partial_failure", persisted: true, range,
          error: { code: "parser", message: "Plant range was saved, but its board write is unavailable or uncertain" } });
      }
    };
    return boardId && configurationCache ? configurationCache.withBoardLock(boardId, change) : change();
  });
  for(const mode of ["full", "recent"] as const) app.get<{ Querystring: Record<string, unknown> }>(`/internal/history/${mode}`, async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const filter = mode === "recent" && request.query && typeof request.query === "object" && !Array.isArray(request.query)
      ? parseRecentHistoryFilter(request.query) : mode === "full" ? {} : null;
    if(!filter)
      return reply.code(400).send({ error: { code: "validation", message: "Invalid recent history filter" } });
    const iterator = downloadHistory(historyPool, mode, filter.kind, filter.selection);
    let first: IteratorResult<string>;
    try
    {
      first = await iterator.next();
      if(first.done) throw new Error("Missing history download header");
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(reply.raw.destroyed)
    {
      await iterator.return(undefined);
      return reply;
    }
    async function* lines(): AsyncGenerator<string>
    {
      try
      {
        yield first.value;
        yield* iterator;
      }
      finally { await iterator.return(undefined); }
    }
    reply.hijack();
    reply.raw.statusCode = 200;
    reply.raw.setHeader("content-type", "application/x-ndjson; charset=utf-8");
    reply.raw.setHeader("cache-control", "no-store");
    try { await pipeline(Readable.from(lines(), { objectMode: false }), reply.raw); }
    catch(error)
    {
      request.log.error({ code: error instanceof Error && "code" in error ? error.code : "UNKNOWN" }, "History transfer failed");
      if(!reply.raw.destroyed) reply.raw.destroy();
    }
    return reply;
  });
  app.get("/internal/me/temperature-unit", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    let rows: { unit: "F" | "C" }[];
    try
    {
      rows = (await pool.query<{ unit: "F" | "C" }>(
        "SELECT temperature_unit AS unit FROM app_users WHERE id = $1 AND enabled AND deleted_at IS NULL", [userId],
      )).rows;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!rows[0]) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
    return { unit: rows[0].unit };
  });
  app.get("/internal/me/notifications-enabled", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    try
    {
      const { rows } = await pool.query<{ enabled: boolean }>(
        "SELECT notifications_enabled AS enabled FROM app_users WHERE id = $1 AND enabled AND deleted_at IS NULL", [userId],
      );
      if(!rows[0]) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
      return { enabled: rows[0].enabled };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.put("/internal/me/notifications-enabled", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!body || typeof body !== "object" || Array.isArray(body) || !("enabled" in body) || typeof body.enabled !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Enabled must be a boolean" } });
    try
    {
      const { rows } = await pool.query<{ enabled: boolean }>(`
        UPDATE app_users SET notifications_enabled = $1, updated_at = now()
        WHERE id = $2 AND enabled AND deleted_at IS NULL RETURNING notifications_enabled AS enabled
      `, [body.enabled, userId]);
      if(!rows[0]) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
      return { enabled: rows[0].enabled };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get("/internal/me/notification-preferences", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    try
    {
      const { rows } = await pool.query<{ category: string | null; enabled: boolean | null; whileClosed: boolean | null }>(`
        SELECT p.category, p.enabled, p.notify_while_closed AS "whileClosed"
        FROM app_users u LEFT JOIN notification_preferences p
          ON p.user_id = u.id AND p.category = ANY($2::text[])
        WHERE u.id = $1 AND u.enabled AND u.deleted_at IS NULL
      `, [userId, notificationCategories]);
      if(!rows.length) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
      return { categories: notificationCategories.map((category) => {
        const preference = rows.find((row) => row.category === category);
        return { category, enabled: preference?.enabled ?? null, whileClosed: preference?.whileClosed ?? null };
      }) };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.put<{ Params: { category: string } }>("/internal/me/notification-preferences/:category", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!notificationCategories.some((category) => category === request.params.category) ||
      !isRecord(body) || Object.keys(body).some((key) => key !== "enabled" && key !== "whileClosed") ||
      typeof body.enabled !== "boolean" || typeof body.whileClosed !== "boolean")
      return reply.code(400).send({ error: { code: "validation", message: "Invalid notification preference" } });
    try
    {
      const { rows } = await pool.query<{ category: string; enabled: boolean; whileClosed: boolean }>(`
        INSERT INTO notification_preferences (user_id, category, enabled, notify_while_closed)
        SELECT u.id, $2, $3, $4 FROM app_users u
        WHERE u.id = $1 AND u.enabled AND u.deleted_at IS NULL
        ON CONFLICT (user_id, category) DO UPDATE
          SET enabled = EXCLUDED.enabled, notify_while_closed = EXCLUDED.notify_while_closed
        RETURNING category, enabled, notify_while_closed AS "whileClosed"
      `, [userId, request.params.category, body.enabled, body.whileClosed]);
      if(!rows[0]) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
      return rows[0];
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get("/internal/alerts/open", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const query = request.query;
    const before = query && typeof query === "object" && "before" in query ? query.before : undefined;
    if(before !== undefined && !validDatabaseId(before))
    {
      return reply.code(400).send({ error: { code: "validation", message: "Invalid alert cursor" } });
    }
    try
    {
      const { rows } = await pool.query<OpenAlert>(`
        SELECT ${alertColumns}
        FROM alerts a LEFT JOIN alarms ON alarms.id = a.alarm_id
        WHERE a.closed_at IS NULL AND ($1::bigint IS NULL OR a.id < $1::bigint)
        ORDER BY a.id DESC
        LIMIT 51
      `, [before ?? null]);
      const alerts = rows.slice(0, 50);
      const last = alerts.at(-1);
      if(rows.length > 50 && !last) throw new Error("Missing alert pagination cursor");
      return { alerts, nextBefore: rows.length > 50 && last ? last.id : null };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.get<{ Querystring: Record<string, unknown> }>("/internal/alerts/history", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const query = request.query;
    if(!query || typeof query !== "object" || Array.isArray(query))
    {
      return reply.code(400).send({ error: { code: "validation", message: "Invalid history filters" } });
    }
    const allowed = new Set(["before", "from", "to", "plantId", "zoneId", "deviceId", "recent"]);
    const params = Object.entries(query);
    if(params.some(([key]) => !allowed.has(key)))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid history filters" } });
    const filters = Object.fromEntries(params);
    const { before, from, to, plantId, zoneId, deviceId, recent } = filters;
    if((before !== undefined && !validDatabaseId(before)) ||
      (plantId !== undefined && !validDatabaseId(plantId)) ||
      (zoneId !== undefined && !validDatabaseId(zoneId)) ||
      (deviceId !== undefined && !validDatabaseId(deviceId)) ||
      (from !== undefined && !validUtcTimestamp(from)) ||
      (to !== undefined && !validUtcTimestamp(to)) ||
      (recent !== undefined && (recent !== "true" || from !== undefined || to !== undefined)) ||
      (from !== undefined && to !== undefined && new Date(from).valueOf() >= new Date(to).valueOf()))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid history filters" } });
    const end = recent === "true" ? new Date() : null;
    const start = end ? new Date(end.getTime() - 7 * 24 * 60 * 60 * 1000) : null;
    try
    {
      const { rows } = await pool.query<AlertHistory>(`
        SELECT ${alertColumns}, a.closed_at AS "closedAt", a.closing_reason AS "closingReason",
          a.acknowledged_by AS "acknowledgedBy"
        FROM alerts a LEFT JOIN alarms ON alarms.id = a.alarm_id
        WHERE ($1::bigint IS NULL OR a.id < $1::bigint)
          AND ($2::timestamptz IS NULL OR a.closed_at IS NULL OR a.closed_at > $2::timestamptz)
          AND ($3::timestamptz IS NULL OR a.opened_at < $3::timestamptz)
          AND ($4::bigint IS NULL OR a.plant_id = $4::bigint)
          AND ($5::bigint IS NULL OR a.zone_id = $5::bigint)
          AND ($6::bigint IS NULL OR a.device_id = $6::bigint)
        ORDER BY a.id DESC
        LIMIT 51
      `, [before ?? null, start?.toISOString() ?? from ?? null, end?.toISOString() ?? to ?? null,
        plantId ?? null, zoneId ?? null, deviceId ?? null]);
      const alerts = rows.slice(0, 50);
      const last = alerts.at(-1);
      if(rows.length > 50 && !last) throw new Error("Missing alert pagination cursor");
      return {
        alerts, nextBefore: rows.length > 50 && last ? last.id : null,
        ...(start && end ? { range: { from: start.toISOString(), to: end.toISOString() } } : {}),
      };
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.post<{ Params: { id: string } }>("/internal/alerts/:id/acknowledge", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid alert ID" } });
    try
    {
      const { rows } = await pool.query<{
        id: string; acknowledgedAt: Date; acknowledgedBy: string; closedAt: Date | null;
      }>(`
        UPDATE alerts
        SET acknowledged_at = COALESCE(acknowledged_at, now()),
            acknowledged_by = COALESCE(acknowledged_by, $2::bigint)
        WHERE id = $1::bigint
        RETURNING id, acknowledged_at AS "acknowledgedAt", acknowledged_by AS "acknowledgedBy", closed_at AS "closedAt"
      `, [request.params.id, userId]);
      if(!rows[0]) return reply.code(404).send({ error: { code: "not_found", message: "Alert not found" } });
      void topicHub.publish(["alert"], rows[0].id).catch((error: unknown) => {
        request.log.error({ err: error }, "Failed to publish alert acknowledgement refresh");
      });
      return rows[0];
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.post<{ Params: { id: string } }>("/internal/device-errors/:id/clear", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    if(!validDatabaseId(request.params.id))
      return reply.code(400).send({ error: { code: "validation", message: "Invalid device error ID" } });
    if(!configurationCache || !parserDiagnostics)
      return reply.code(503).send({ error: { code: "unavailable", message: "Board error clearing is unavailable" } });
    type ClearTarget = {
      id: string; device: string; boardId: string | null;
      command: string | null; target: { plantId: string } | { zone: number; zoneId: string } | null;
      source: BoardErrorSource; clearedAt: Date | null;
    };
    const loadTarget = async (): Promise<ClearTarget | null> => {
      const error = (await pool.query<{
        id: string; device: string; boardId: string | null; boardType: string | null; scope: string; code: string;
        plant: number | null; pump: number | null; targetType: string | null;
        targetId: string | null; targetIdIsDatabaseId: boolean;
        sensorId: string | null;
        clearedAt: Date | null; plantId: string | null; zoneId: string | null;
      }>(`
        SELECT e.id, e.device, b.id::text AS "boardId", b.board_type AS "boardType", e.scope, e.code,
          e.plant, e.plant_sensor_id::text AS "sensorId", e.pump, e.target_type AS "targetType",
          e.target::text AS "targetId", e.target_is_database_id AS "targetIdIsDatabaseId",
          e.cleared_at AS "clearedAt",
          p.id::text AS "plantId", z.id::text AS "zoneId"
        FROM device_errors e
        LEFT JOIN boards b ON b.name = e.device AND b.deleted_at IS NULL AND e.received_at >= b.created_at
        LEFT JOIN devices ms ON ms.id = e.plant_sensor_id AND ms.device_type = 'moisture_sensor' AND ms.deleted_at IS NULL
        LEFT JOIN plants p ON p.deleted_at IS NULL AND (p.id = ms.assigned_plant_id OR
          (e.plant_sensor_id IS NULL AND p.device = e.device AND p.plant = e.plant))
          AND (p.board_id IS NULL OR p.board_id = b.id)
        LEFT JOIN devices d ON e.target_is_database_id AND d.id = e.target AND d.board_id = b.id AND d.deleted_at IS NULL
          AND d.enabled AND d.device_type = CASE e.target_type
            WHEN 'fan' THEN 'fan' WHEN 'heater' THEN 'heater' WHEN 'humidifier' THEN 'humidifier'
            WHEN 'humidityTempSensor' THEN 'humidity_temperature_sensor'
            WHEN 'luminositySensor' THEN 'luminosity_sensor' WHEN 'light' THEN 'light' END
        LEFT JOIN zones z ON z.id = d.assigned_zone_id AND z.board_id = b.id AND z.deleted_at IS NULL
        WHERE e.id = $1::bigint
      `, [request.params.id])).rows[0];
      if(!error) return null;
      const scopes = ["plant", "environment", "window", "board"] as const;
      const targets: readonly BoardErrorSource["target"][] = [
        null, "waterLevelSensor", "zone", "fan", "heater", "humidifier", "humidityTempSensor",
        "luminositySensor", "light",
      ];
      const scope = scopes.find((item) => item === error.scope);
      const targetType = targets.find((item) => item === error.targetType);
      if(!scope || targetType === undefined || (targetType === null) !== (error.targetId === null)) return null;
      const sensorId = error.sensorId === null ? null : Number(error.sensorId);
      if(sensorId !== null && (!Number.isSafeInteger(sensorId) || sensorId <= 0)) return null;
      if(error.targetId !== null &&
        (!/^[1-9]\d*$/.test(error.targetId) || !Number.isSafeInteger(Number(error.targetId)))) return null;
      const targetId = error.targetId === null ? null : Number(error.targetId);
      const source: BoardErrorSource = { board: error.device, scope, code: error.code, plant: error.plant, sensorId,
        pump: error.pump, target: targetType, targetId, targetIdIsDatabaseId: error.targetIdIsDatabaseId };
      const zoneProtocolId = Number(error.zoneId);
      let command: string | null = null;
      let target: ClearTarget["target"] = null;
      if(error.boardType === "plant" && scope === "plant" && sensorId !== null && error.plantId)
      {
        command = formatCommand("plant.clearError", sensorId).slice(0, -1);
        target = { plantId: error.plantId };
      }
      const selectors = {
        fan: "F", humidifier: "H", humidityTempSensor: "h", light: "L", luminositySensor: "l", heater: "T",
      } as const;
      if(error.boardType === "environment" && scope === "environment" && error.targetIdIsDatabaseId &&
        targetType && targetId !== null && error.zoneId !== null &&
        /^[1-9]\d*$/.test(error.zoneId) && Number.isSafeInteger(zoneProtocolId))
      {
        const selector = targetType === "fan" ? selectors.fan : targetType === "humidifier" ? selectors.humidifier :
          targetType === "humidityTempSensor" ? selectors.humidityTempSensor : targetType === "light" ? selectors.light :
            targetType === "luminositySensor" ? selectors.luminositySensor : targetType === "heater" ? selectors.heater : null;
        if(selector)
        {
          command = formatCommand("environment.clearError", selector, targetId).slice(0, -1);
          target = { zone: zoneProtocolId, zoneId: error.zoneId };
        }
      }
      return { id: error.id, device: error.device, boardId: error.boardId, command, target, source,
        clearedAt: error.clearedAt };
    };
    let initial: ClearTarget | null;
    try { initial = await loadTarget(); }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!initial) return reply.code(404).send({ error: { code: "not_found", message: "Device error not found" } });
    if(initial.clearedAt) return { id: initial.id, status: "already_cleared", clearedAt: initial.clearedAt };
    if(!initial.command || !initial.boardId || !initial.target)
      return reply.code(409).send({ error: { code: "not_clearable", message: "This board error has no supported clear command" } });
    const change = async (): Promise<FastifyReply> => {
      let current: ClearTarget | null;
      try { current = await loadTarget(); }
      catch(error)
      {
        await databaseFailure(request, reply, error);
        return reply;
      }
      if(!current) return reply.code(404).send({ error: { code: "not_found", message: "Device error not found" } });
      if(current.clearedAt) return reply.send({ id: current.id, status: "already_cleared", clearedAt: current.clearedAt });
      if(current.boardId !== initial.boardId || current.command !== initial.command ||
        JSON.stringify(current.source) !== JSON.stringify(initial.source))
        return reply.code(409).send({ error: { code: "conflict", message: "Board error identity changed" } });
      if(!current.boardId || !current.command || !current.target)
        return reply.code(409).send({ error: { code: "not_clearable", message: "This board error has no supported clear command" } });
      try
      {
        const board = (await pool.query<{ enabled: boolean; maintenanceDisabled: boolean }>(
          "SELECT enabled, maintenance_disabled AS \"maintenanceDisabled\" FROM boards WHERE id = $1::bigint AND deleted_at IS NULL",
          [current.boardId])).rows[0];
        if(!board?.enabled || board.maintenanceDisabled)
          return reply.code(409).send({ error: { code: "board_unavailable", message: "Board is disabled or in maintenance" } });
        await clearParserBoardError(parserDiagnostics.url, parserDiagnostics.secret,
          current.device, current.boardId, current.command, current.target);
      }
      catch(error)
      {
        request.log.warn({ code: error instanceof ParserRequestError ? error.code : error instanceof Error ? error.name : "UNKNOWN",
          detail: error instanceof Error ? error.message : String(error) },
          "Board error clear was not confirmed");
        return reply.code(502).send({ status: "partial_failure", persisted: false,
          error: { code: "parser", message: "Board error clear was not confirmed" } });
      }
      const client = await pool.connect();
      let transaction = false;
      let discard = false;
      try
      {
        await client.query("BEGIN");
        transaction = true;
        const cleared = await client.query<{ clearedAt: Date }>(`
          UPDATE device_errors SET cleared_at = now()
          WHERE id = $1::bigint AND cleared_at IS NULL RETURNING cleared_at AS "clearedAt"
        `, [current.id]);
        if(!cleared.rows[0])
          throw new Error("Board acknowledged clear but the device error row changed");
        const alert = await client.query(`UPDATE alerts SET closed_at = now(), closing_reason = 'board_error_cleared'
          WHERE parser_error_source = $1::jsonb AND board_id = $2::bigint AND closed_at IS NULL`,
        [JSON.stringify(current.source), current.boardId]);
        await client.query("COMMIT");
        transaction = false;
        void topicHub.publish(alert.rowCount ? ["alert", ...boardAlertTopics(current.source.scope)] : ["alert"])
          .catch((error: unknown) => request.log.error({ err: error }, "Failed to publish cleared board error"));
        return reply.send({ id: current.id, status: "cleared", clearedAt: cleared.rows[0].clearedAt });
      }
      catch(error)
      {
        discard = true;
        if(transaction)
        {
          try { await client.query("ROLLBACK"); }
          catch(rollbackError) { request.log.error({ err: rollbackError }, "Board error clear rollback failed"); }
        }
        request.log.error({ code: databaseErrorCode(error) }, "Board acknowledged error clear but persistence failed");
        return reply.code(503).send({ status: "partial_failure", persisted: null,
          error: { code: "database_unavailable", message: "Board accepted the clear, but its result could not be saved" } });
      }
      finally { client.release(discard); }
    };
    try { return await configurationCache.withBoardLock(initial.boardId, change); }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
  });
  app.put("/internal/me/temperature-unit", async (request, reply) => {
    const userId = await authorize(request, reply, pool, websiteSecret, "USER");
    if(userId === null) return reply;
    const body = request.body;
    if(!body || typeof body !== "object" || Array.isArray(body) || !("unit" in body) ||
      (body.unit !== "F" && body.unit !== "C"))
    {
      return reply.code(400).send({ error: { code: "validation", message: "Unit must be F or C" } });
    }
    let rows: { unit: "F" | "C" }[];
    try
    {
      rows = (await pool.query<{ unit: "F" | "C" }>(`
        UPDATE app_users SET temperature_unit = $1, updated_at = now()
        WHERE id = $2 AND enabled AND deleted_at IS NULL RETURNING temperature_unit AS unit
      `, [body.unit, userId])).rows;
    }
    catch(error)
    {
      await databaseFailure(request, reply, error);
      return reply;
    }
    if(!rows[0]) return reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
    return { unit: rows[0].unit };
  });
  return app;
}
