import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import { ParserApiRequestError, validPlantWateringSetup, type BoardTestResult, type DeviceSnapshot, type ScheduleGuard,
  type PlantWateringSetup,
  type WindowModeResult, type WindowMoveResult } from "../collector.js";
import { validMoistureCalibration, validPlantId as validId } from "../sinks/sink.js";

export interface DiagnosticsSettings
{
  port: number;
  secret: string;
}

export interface DiagnosticsSnapshot
{
  boards: DeviceSnapshot[];
  controllerState: "connected" | "disconnected" | null;
}

export function diagnosticsSettingsFromEnv(env: NodeJS.ProcessEnv): DiagnosticsSettings | null
{
  const enabled = env.PARSER_API_ENABLED ?? "0";
  if(enabled === "0") return null;
  if(enabled !== "1") throw new Error("PARSER_API_ENABLED must be 0 or 1");
  const port = env.PARSER_API_PORT ?? "8782";
  if(!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)
    throw new Error("PARSER_API_PORT must be an integer from 1 to 65535");
  const secret = env.PARSER_API_SECRET;
  if(!secret || !/^[\x21-\x7e]{32,256}$/.test(secret))
    throw new Error("PARSER_API_SECRET must contain 32 to 256 printable ASCII characters without spaces");
  if(secret === env.PARSER_NOTIFICATION_SECRET)
    throw new Error("PARSER_API_SECRET must differ from PARSER_NOTIFICATION_SECRET");
  return { port: Number(port), secret };
}

function authorized(request: IncomingMessage, secret: string): boolean
{
  let count = 0;
  for(let i = 0; i < request.rawHeaders.length; i += 2)
  {
    if(request.rawHeaders[i]?.toLowerCase() === "x-ezgreen-parser-api-secret") count++;
  }
  const value = request.headers["x-ezgreen-parser-api-secret"];
  if(count !== 1 || typeof value !== "string") return false;
  const received = Buffer.from(value);
  const expected = Buffer.from(secret);
  return received.length === expected.length && timingSafeEqual(received, expected);
}

export interface ParserApiHandlers
{
  test?: TestHandler;
  command?: (board: string, command: string, boardId?: string, zoneId?: string, plantId?: string) => Promise<void>;
  schedule?: (board: string, boardId: string, zoneId: string, command: string, day: string) => Promise<void>;
  clearError?: (board: string, boardId: string, command: string, plantId?: string, zone?: number, zoneId?: string) => Promise<void>;
  removePlant?: (board: string, boardId: string, plant: number, plantId: string) => Promise<void>;
  addPlant?: (board: string, boardId: string, plant: number, plantId: string, bus: number, expander: number,
    port: number, dry: number, wet: number, low: number, high: number, setup?: PlantWateringSetup) => Promise<void>;
  watering?: (board: string, boardId: string, plant: number, plantId: string, enabled: boolean, fingerprint?: string) => Promise<void>;
  maintenance?: (board: string, disabled: boolean, boardId?: string) => Promise<void>;
  resync?: (board: string, boardId: string) => Promise<void>;
  windowMode?: (board: string, boardId: string, position: "f" | "s" | "t", automatic: boolean,
    guard?: ScheduleGuard) => Promise<WindowModeResult>;
  windowMove?: (board: string, boardId: string, position: "f" | "s" | "t", action: "o" | "c" | "s") => Promise<WindowMoveResult>;
}

export function createDiagnosticsServer(
  secret: string, snapshot: () => DiagnosticsSnapshot, handlers: ParserApiHandlers = {},
): Server
{
  const server = createServer((request, response) => {
    void handleRequest(request, response).catch((error: unknown) => {
      console.error("[parser api] request failed:", error instanceof Error ? error.message : error);
      if(!response.headersSent)
      {
        response.writeHead(500);
        response.end(JSON.stringify({ error: "Internal parser API error" }));
      }
      else response.destroy();
    });
  });
  return server;

  async function handleRequest(request: IncomingMessage, response: import("node:http").ServerResponse): Promise<void>
  {
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    if(!authorized(request, secret))
    {
      request.resume();
      response.writeHead(401);
      response.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if(request.method === "GET" && request.url === "/internal/diagnostics")
    {
      request.resume();
      try
      {
        const body = JSON.stringify(snapshot());
        response.writeHead(200);
        response.end(body);
      }
      catch(error)
      {
        console.error("[diagnostics] snapshot failed:", error instanceof Error ? error.message : error);
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Diagnostics unavailable" }));
      }
      return;
    }
    if(request.method !== "POST" ||
      !["/internal/test", "/internal/command", "/internal/maintenance", "/internal/window-mode", "/internal/window-move",
        "/internal/schedule", "/internal/clear-error", "/internal/remove-plant", "/internal/add-plant",
        "/internal/watering", "/internal/resync"].includes(request.url ?? ""))
    {
      request.resume();
      response.writeHead(404);
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }
    if(request.headers["content-type"]?.split(";")[0].trim().toLowerCase() !== "application/json")
    {
      request.resume();
      response.writeHead(415);
      response.end(JSON.stringify({ error: "Expected application/json" }));
      return;
    }
    let body: string;
    try { body = await readBody(request); }
    catch(error)
    {
      if(error instanceof RequestTooLargeError)
      {
        response.writeHead(413);
        response.end(JSON.stringify({ error: "Request body too large" }));
        return;
      }
      throw error;
    }
    let value: unknown;
    try { value = JSON.parse(body); }
    catch
    {
      response.writeHead(400);
      response.end(JSON.stringify({ error: "Invalid JSON" }));
      return;
    }
    if(request.url === "/internal/watering")
    {
      if(!isWateringRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid watering request" }));
        return;
      }
      if(!handlers.watering)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Watering API unavailable" }));
        return;
      }
      try
      {
        await handlers.watering(value.board, value.boardId, value.plant, value.plantId, value.enabled, value.fingerprint);
        response.writeHead(200);
        response.end(JSON.stringify({ status: "written" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/schedule")
    {
      if(!isScheduleRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid schedule request" }));
        return;
      }
      if(!handlers.schedule)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Schedule API unavailable" }));
        return;
      }
      try
      {
        await handlers.schedule(value.board, value.boardId, value.zoneId, value.command, value.day);
        response.writeHead(200);
        response.end(JSON.stringify({ status: "confirmed" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/clear-error")
    {
      if(!isClearErrorRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid board error clear request" }));
        return;
      }
      if(!handlers.clearError)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Board error clear API unavailable" }));
        return;
      }
      try
      {
        await handlers.clearError(value.board, value.boardId, value.command,
          value.plantId, value.zone, value.zoneId);
        response.writeHead(200);
        response.end(JSON.stringify({ status: "confirmed" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/add-plant")
    {
      if(!isAddPlantRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid plant add request" }));
        return;
      }
      if(!handlers.addPlant)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Plant add API unavailable" }));
        return;
      }
      try
      {
        await handlers.addPlant(value.board, value.boardId, value.plant, value.plantId,
          value.bus, value.expander, value.port, value.dry, value.wet, value.low, value.high, value.setup);
        response.writeHead(200);
        response.end(JSON.stringify({ status: "confirmed" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/remove-plant")
    {
      if(!isRemovePlantRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid plant removal request" }));
        return;
      }
      if(!handlers.removePlant)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Plant removal API unavailable" }));
        return;
      }
      try
      {
        await handlers.removePlant(value.board, value.boardId, value.plant, value.plantId);
        response.writeHead(200);
        response.end(JSON.stringify({ status: "confirmed" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/window-move")
    {
      if(!isWindowMoveRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid window movement request" }));
        return;
      }
      if(!handlers.windowMove)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Command API unavailable" }));
        return;
      }
      try
      {
        const result = await handlers.windowMove(value.board, value.boardId, value.position, value.action);
        response.writeHead(result.status === "accepted" ? 200 : 502);
        response.end(JSON.stringify(result));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/window-mode")
    {
      if(!isWindowModeRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid window mode request" }));
        return;
      }
      if(!handlers.windowMode)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Command API unavailable" }));
        return;
      }
      try
      {
        const result = value.guard
          ? await handlers.windowMode(value.board, value.boardId, value.position, value.automatic, value.guard)
          : await handlers.windowMode(value.board, value.boardId, value.position, value.automatic);
        response.writeHead(result.status === "confirmed" ? 200 : 502);
        response.end(JSON.stringify(result));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/resync")
    {
      if(!isResyncRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid resync request" }));
        return;
      }
      if(!handlers.resync)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Resync API unavailable" }));
        return;
      }
      try
      {
        await handlers.resync(value.board, value.boardId);
        // The port was reopened; initialization outcome arrives via status events.
        response.writeHead(202);
        response.end(JSON.stringify({ status: "accepted" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(request.url === "/internal/maintenance")
    {
      if(!isMaintenanceRequest(value))
      {
        response.writeHead(400);
        response.end(JSON.stringify({ error: "Invalid maintenance request" }));
        return;
      }
      if(!handlers.maintenance)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Command API unavailable" }));
        return;
      }
      try
      {
        if(value.boardId === undefined) await handlers.maintenance(value.board, value.disabled);
        else await handlers.maintenance(value.board, value.disabled, value.boardId);
        response.writeHead(200);
        response.end(JSON.stringify({ status: value.disabled ? "disabled" : "resumed" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(!isBoardCommand(value, request.url === "/internal/command"))
    {
      response.writeHead(400);
      response.end(JSON.stringify({ error: "Invalid parser command request" }));
      return;
    }
    if(request.url === "/internal/command")
    {
      if(!handlers.command)
      {
        response.writeHead(503);
        response.end(JSON.stringify({ error: "Command API unavailable" }));
        return;
      }
      try
      {
        if(value.plantId !== undefined) await handlers.command(value.board, value.command, value.boardId, undefined, value.plantId);
        else if(value.boardId === undefined) await handlers.command(value.board, value.command);
        else if(value.zoneId === undefined) await handlers.command(value.board, value.command, value.boardId);
        else await handlers.command(value.board, value.command, value.boardId, value.zoneId);
        response.writeHead(200);
        response.end(JSON.stringify({ status: "written" }));
      }
      catch(error) { sendCommandError(response, error); }
      return;
    }
    if(!handlers.test)
    {
      response.writeHead(503);
      response.end(JSON.stringify({ error: "Command API unavailable" }));
      return;
    }
    try
    {
      const result = value.plantId !== undefined
        ? await handlers.test(value.board, value.command, value.boardId, value.plantId)
        : value.boardId !== undefined
          ? await handlers.test(value.board, value.command, value.boardId)
          : await handlers.test(value.board, value.command);
      const status = result.status === "timeout" ? 504 : result.status === "disconnected" ? 409 :
        result.status === "boardError" ? 422 : 200;
      response.writeHead(status);
      response.end(JSON.stringify(result));
    }
    catch(error)
    {
      if(error instanceof ParserApiRequestError) { sendCommandError(response, error); return; }
      console.error("[parser api] test command failed:", error instanceof Error ? error.message : error);
      response.writeHead(502);
      response.end(JSON.stringify({ error: "Test command could not be written" }));
    }
  }
}

export type TestHandler = (board: string, command: string, boardId?: string, plantId?: string) => Promise<BoardTestResult>;

class RequestTooLargeError extends Error {}

function isWateringRequest(value: unknown): value is {
  board: string; boardId: string; plant: number; plantId: string; enabled: boolean; fingerprint?: string;
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  return Object.keys(request).every((key) => ["board", "boardId", "plant", "plantId", "enabled", "fingerprint"].includes(key)) &&
    isBoardCommand({ board: request.board, boardId: request.boardId, plantId: request.plantId, command: "pe;1;0" }, false) &&
    validId(request.boardId) && validId(request.plantId) &&
    typeof request.plant === "number" && Number.isSafeInteger(request.plant) && request.plant > 0 &&
    typeof request.enabled === "boolean" &&
    (request.enabled ? typeof request.fingerprint === "string" && /^[0-9a-f]{64}$/.test(request.fingerprint)
      : request.fingerprint === undefined);
}

function isAddPlantRequest(value: unknown): value is {
  board: string; boardId: string; plant: number; plantId: string; bus: number; expander: number; port: number;
  dry: number; wet: number; low: number; high: number; setup?: PlantWateringSetup;
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  const integers = [request.plant, request.bus, request.expander, request.port];
  return Object.keys(request).every((key) =>
    ["board", "boardId", "plant", "plantId", "bus", "expander", "port", "dry", "wet", "low", "high", "setup"].includes(key)) &&
    isBoardCommand({ board: request.board, boardId: request.boardId, plantId: request.plantId, command: "ap;1;1;1;1;1;2;40;70" }, false) &&
    validId(request.boardId) && validId(request.plantId) &&
    integers.every((item) => typeof item === "number" && Number.isSafeInteger(item) && item >= 0) &&
    typeof request.plant === "number" && request.plant > 0 &&
    validMoistureCalibration({ dry: request.dry, wet: request.wet }) &&
    (request.setup === undefined || validPlantWateringSetup(request.setup)) &&
    typeof request.low === "number" && typeof request.high === "number" &&
    Number.isFinite(request.low) && Number.isFinite(request.high) &&
    request.low >= 0 && request.high <= 100 && request.low < request.high;
}

function isRemovePlantRequest(value: unknown): value is {
  board: string; boardId: string; plant: number; plantId: string;
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  return Object.keys(request).length === 4 &&
    isBoardCommand({ board: request.board, boardId: request.boardId, command: "rd;p;1" }, false) &&
    validId(request.boardId) && validId(request.plantId) &&
    typeof request.plant === "number" && Number.isSafeInteger(request.plant) && request.plant > 0;
}

function isClearErrorRequest(value: unknown): value is {
  board: string; boardId: string; command: string; plantId?: string; zone?: number; zoneId?: string;
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  const hasPlant = request.plantId !== undefined;
  const hasZone = request.zone !== undefined || request.zoneId !== undefined;
  return Object.keys(request).every((key) =>
    ["board", "boardId", "command", "plantId", "zone", "zoneId"].includes(key)) &&
    isBoardCommand({ board: request.board, boardId: request.boardId, command: request.command }, false) &&
    validId(request.boardId) && !hasPlant !== !hasZone &&
    typeof request.command === "string" &&
    (hasPlant ? /^ce;\d+$/.test(request.command) : /^ce;[FHhLlT];\d+$/.test(request.command)) &&
    (!hasPlant || validId(request.plantId)) &&
    (!hasZone || (validId(request.zoneId) && typeof request.zone === "number" &&
      Number.isSafeInteger(request.zone) && request.zone >= 0));
}

function isScheduleRequest(value: unknown): value is {
  board: string; boardId: string; zoneId: string; command: string; day: string;
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  return Object.keys(request).length === 5 &&
    isBoardCommand({ board: request.board, boardId: request.boardId, zoneId: request.zoneId, command: request.command }, true) &&
    validId(request.boardId) && validId(request.zoneId) && typeof request.day === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(request.day);
}

function isBoardCommand(value: unknown, allowZoneId: boolean): value is {
  board: string; command: string; boardId?: string; zoneId?: string; plantId?: string;
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  return Object.keys(request).every((key) => key === "board" || key === "command" || key === "boardId" ||
      key === "plantId" || (allowZoneId && key === "zoneId")) &&
    (request.boardId === undefined || validId(request.boardId)) &&
    (request.zoneId === undefined || (allowZoneId && validId(request.boardId) && validId(request.zoneId))) &&
    (request.plantId === undefined || (validId(request.boardId) && validId(request.plantId))) &&
    (request.zoneId === undefined || request.plantId === undefined) &&
    typeof request.board === "string" && request.board.length > 0 && request.board.length <= 128 &&
    !/[\0\r\n]/.test(request.board) &&
    typeof request.command === "string" && request.command.length > 0 && request.command.length <= 128 &&
    !/[\0\r\n]/.test(request.command);
}

function isResyncRequest(value: unknown): value is { board: string; boardId: string }
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  return Object.keys(request).every((key) => key === "board" || key === "boardId") &&
    validId(request.boardId) &&
    typeof request.board === "string" && request.board.length > 0 && request.board.length <= 128 &&
    !/[\0\r\n]/.test(request.board);
}

function isMaintenanceRequest(value: unknown): value is { board: string; disabled: boolean; boardId?: string }
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  return Object.keys(request).every((key) => key === "board" || key === "disabled" || key === "boardId") &&
    (request.boardId === undefined || validId(request.boardId)) &&
    typeof request.board === "string" && request.board.length > 0 && request.board.length <= 128 &&
    !/[\0\r\n]/.test(request.board) && typeof request.disabled === "boolean";
}

function isWindowModeRequest(value: unknown): value is {
  board: string; boardId: string; position: "f" | "s" | "t"; automatic: boolean; guard?: ScheduleGuard;
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  const guard = request.guard;
  if(guard !== undefined)
  {
    if(!guard || typeof guard !== "object" || Array.isArray(guard) || request.automatic !== true ||
      !("board" in guard) || typeof guard.board !== "string" || !guard.board || guard.board.length > 128 ||
      /[\0\r\n]/.test(guard.board) || !("boardId" in guard) || !validId(guard.boardId) ||
      !("generation" in guard) || typeof guard.generation !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(guard.generation) ||
      Object.keys(guard).some((key) => !["board", "boardId", "generation"].includes(key))) return false;
  }
  return Object.keys(request).every((key) => ["board", "boardId", "position", "automatic", "guard"].includes(key)) &&
    typeof request.board === "string" && request.board.length > 0 && request.board.length <= 128 &&
    !/[\0\r\n]/.test(request.board) && validId(request.boardId) &&
    (request.position === "f" || request.position === "s" || request.position === "t") &&
    typeof request.automatic === "boolean";
}

function isWindowMoveRequest(value: unknown): value is {
  board: string; boardId: string; position: "f" | "s" | "t"; action: "o" | "c" | "s";
}
{
  if(value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const request = value as { [key: string]: unknown };
  return Object.keys(request).every((key) => ["board", "boardId", "position", "action"].includes(key)) &&
    isWindowModeRequest({ board: request.board, boardId: request.boardId, position: request.position, automatic: false }) &&
    (request.action === "o" || request.action === "c" || request.action === "s");
}

function sendCommandError(response: import("node:http").ServerResponse, error: unknown): void
{
  if(error instanceof ParserApiRequestError)
  {
    const status = error.code === "invalid-command" ? 400 : 409;
    response.writeHead(status);
    response.end(JSON.stringify({ error: { code: error.code, message: error.message } }));
    return;
  }
  console.error("[parser api] command operation failed:", error instanceof Error ? error.message : error);
  response.writeHead(502);
  response.end(JSON.stringify({ error: "Parser command operation failed" }));
}

async function readBody(request: IncomingMessage): Promise<string>
{
  const chunks: Buffer[] = [];
  let length = 0;
  let tooLarge = false;
  for await (const chunk of request)
  {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    length += buffer.length;
    if(length > 4096) tooLarge = true;
    else if(!tooLarge) chunks.push(buffer);
  }
  if(tooLarge) throw new RequestTooLargeError("Parser API request body exceeds 4096 bytes");
  return Buffer.concat(chunks).toString("utf8");
}
