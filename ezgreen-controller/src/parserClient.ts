export type ParserTestResult =
  | { status: "reply"; message: Record<string, unknown> }
  | { status: "boardError"; message: Record<string, unknown> }
  | { status: "timeout" }
  | { status: "disconnected" };

export type ParserWindowModeResult =
  | { status: "confirmed"; message: Record<string, unknown> }
  | { status: "unconfirmed"; written: number; writeUncertain: boolean;
      reason: "operation_failed" | "ack_timeout" | "timeout" | "boardError" | "disconnected" | "unexpected_reply" | "mismatch";
      boardError?: Record<string, unknown> };

export type ParserWindowMoveResult =
  | { status: "accepted"; message: Record<string, unknown> }
  | { status: "unconfirmed"; phase: "mode"; mode: Extract<ParserWindowModeResult, { status: "unconfirmed" }> }
  | { status: "unconfirmed"; phase: "movement"; writeUncertain: boolean };

export interface ParserScheduleGuard
{
  board: string;
  boardId: string;
  generation: string;
}

export class ParserRequestError extends Error
{
  readonly code: "busy" | "board-unavailable" | "invalid-command" | "unavailable" | "schedule-guard-rejected" |
    "timeout" | "disconnected" | "board-error";

  constructor(code: "busy" | "board-unavailable" | "invalid-command" | "unavailable" | "schedule-guard-rejected" |
    "timeout" | "disconnected" | "board-error", message: string)
  {
    super(message);
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parserEndpoint(baseUrl: URL): URL
{
  const url = new URL("/internal/test", baseUrl);
  if(url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username || url.password || url.port === "0")
    throw new ParserRequestError("unavailable", "Invalid parser API URL");
  if(url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

async function responseJson(response: Response): Promise<unknown>
{
  if(!response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""))
    throw new ParserRequestError("unavailable", "Invalid parser API response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try
  {
    for(;;)
    {
      const { done, value } = await reader.read();
      if(done) break;
      bytes += value.byteLength;
      if(bytes > 8192)
      {
        await reader.cancel();
        throw new ParserRequestError("unavailable", "Parser API response is too large");
      }
      chunks.push(value);
    }
  }
  finally
  {
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ParserRequestError("unavailable", "Invalid parser API response"); }
}

export async function requestParserTest(
  baseUrl: URL, secret: string, board: string, command: string, boardId?: string, plantId?: string,
): Promise<ParserTestResult>
{
  const response = await fetch(parserEndpoint(baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "x-ezgreen-parser-api-secret": secret },
    body: JSON.stringify({ board, command, ...(boardId === undefined ? {} : { boardId }),
      ...(plantId === undefined ? {} : { plantId }) }),
    redirect: "error",
    signal: AbortSignal.timeout(32000),
  });
  const body: unknown = await responseJson(response);
  if(!isRecord(body)) throw new ParserRequestError("unavailable", "Invalid parser API response");
  if(response.status === 200 && body.status === "reply" && isRecord(body.message))
    return { status: "reply", message: body.message };
  if(response.status === 422 && body.status === "boardError" && isRecord(body.message))
    return { status: "boardError", message: body.message };
  if(response.status === 504 && body.status === "timeout") return { status: "timeout" };
  if(response.status === 409 && body.status === "disconnected") return { status: "disconnected" };
  if(isRecord(body.error) && typeof body.error.code === "string")
  {
    if(body.error.code === "busy") throw new ParserRequestError("busy", "A test request is already in progress");
    if(body.error.code === "unavailable") throw new ParserRequestError("board-unavailable", "Board is unavailable");
    if(body.error.code === "invalid-command") throw new ParserRequestError("invalid-command", "Invalid test request");
  }
  throw new ParserRequestError("unavailable", "Parser API rejected the test request");
}

async function postParserOperation(
  baseUrl: URL, secret: string,
  route: "command" | "maintenance" | "window-mode" | "window-move" | "schedule" | "clear-error" | "remove-plant" |
    "add-plant" | "watering" | "resync", body: object,
  timeout = 5000,
): Promise<{ response: Response; body: Record<string, unknown> }>
{
  const url = parserEndpoint(baseUrl);
  url.pathname = `/internal/${route}`;
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json", "x-ezgreen-parser-api-secret": secret },
    body: JSON.stringify(body),
    redirect: "error",
    signal: AbortSignal.timeout(timeout),
  });
  const result = await responseJson(response);
  if(!isRecord(result)) throw new ParserRequestError("unavailable", "Invalid parser API response");
  return { response, body: result };
}

function validWindowConfirmation(message: unknown, position: "f" | "s" | "t", automatic: boolean): message is Record<string, unknown>
{
  if(!isRecord(message)) return false;
  const keys = ["frontOpen", "frontClose", "sideOpen", "sideClose", "topOpen", "topClose"] as const;
  const prefix = position === "f" ? "front" : position === "s" ? "side" : "top";
  return message.kind === "windowAutomatic" && keys.every((key) => typeof message[key] === "boolean") &&
    message[`${prefix}Open`] === automatic && message[`${prefix}Close`] === automatic;
}

function unconfirmedWindowMode(body: unknown): Extract<ParserWindowModeResult, { status: "unconfirmed" }> | null
{
  if(!isRecord(body) || body.status !== "unconfirmed" ||
    typeof body.written !== "number" || !Number.isInteger(body.written) || body.written < 0 || body.written > 2 ||
    typeof body.writeUncertain !== "boolean" ||
    (body.reason !== "operation_failed" && body.reason !== "ack_timeout" && body.reason !== "timeout" &&
      body.reason !== "boardError" && body.reason !== "disconnected" &&
      body.reason !== "unexpected_reply" && body.reason !== "mismatch") ||
    (body.reason === "boardError" ? !isRecord(body.boardError) : body.boardError !== undefined)) return null;
  return { status: "unconfirmed", written: body.written, writeUncertain: body.writeUncertain,
    reason: body.reason, ...(isRecord(body.boardError) ? { boardError: body.boardError } : {}) };
}

export async function setParserWindowMode(
  baseUrl: URL, secret: string, board: string, boardId: string, position: "f" | "s" | "t", automatic: boolean,
  guard?: ParserScheduleGuard,
): Promise<ParserWindowModeResult>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "window-mode",
    { board, boardId, position, automatic, ...(guard ? { guard } : {}) }, 125000);
  if(response.status === 200 && body.status === "confirmed")
  {
    if(!validWindowConfirmation(body.message, position, automatic))
      throw new ParserRequestError("unavailable", "Invalid window mode confirmation");
    return { status: "confirmed", message: body.message };
  }
  const unconfirmed = response.status === 502 ? unconfirmedWindowMode(body) : null;
  if(unconfirmed) return unconfirmed;
  if(guard && response.status === 409 && isRecord(body.error) && body.error.code === "schedule-guard-rejected")
    throw new ParserRequestError("schedule-guard-rejected", "Schedule guard rejected before the window operation");
  if((response.status === 409 && isRecord(body.error) &&
      (body.error.code === "busy" || body.error.code === "unavailable")) ||
    (response.status === 400 && isRecord(body.error) && body.error.code === "invalid-command"))
    throwParserRejection(body, "Parser window mode request was rejected");
  throw new ParserRequestError("unavailable", "Parser window mode outcome is unavailable");
}

export async function moveParserWindow(
  baseUrl: URL, secret: string, board: string, boardId: string, position: "f" | "s" | "t", action: "o" | "c" | "s",
): Promise<ParserWindowMoveResult>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "window-move",
    { board, boardId, position, action }, 155000);
  if(response.status === 200 && body.status === "accepted")
  {
    if(!validWindowConfirmation(body.message, position, false))
      throw new ParserRequestError("unavailable", "Invalid window movement confirmation");
    return { status: "accepted", message: body.message };
  }
  if(response.status === 502 && body.status === "unconfirmed")
  {
    if(body.phase === "mode")
    {
      const mode = unconfirmedWindowMode(body.mode);
      if(mode) return { status: "unconfirmed", phase: "mode", mode };
    }
    if(body.phase === "movement" && typeof body.writeUncertain === "boolean")
      return { status: "unconfirmed", phase: "movement", writeUncertain: body.writeUncertain };
  }
  throwParserRejection(body, "Parser window movement request was rejected");
}

function throwParserRejection(body: Record<string, unknown>, fallback: string): never
{
  if(body.status === "timeout") throw new ParserRequestError("timeout", "Parser command timed out waiting for the board");
  if(body.status === "disconnected") throw new ParserRequestError("disconnected", "Board is disconnected");
  if(body.status === "boardError" && isRecord(body.message))
    throw new ParserRequestError("board-error", "Board reported an operation error");
  if(isRecord(body.error) && typeof body.error.code === "string")
  {
    if(body.error.code === "busy") throw new ParserRequestError("busy", "A parser operation is already in progress");
    if(body.error.code === "unavailable") throw new ParserRequestError("board-unavailable", "Board is unavailable");
    if(body.error.code === "invalid-command") throw new ParserRequestError("invalid-command", "Invalid parser command");
  }
  throw new ParserRequestError("unavailable", fallback);
}

export async function sendParserCommand(
  baseUrl: URL, secret: string, board: string, command: string, boardId?: string, zoneId?: string, plantId?: string,
): Promise<{ status: "written" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "command", {
    board, command, ...(boardId === undefined ? {} : { boardId }), ...(zoneId === undefined ? {} : { zoneId }),
    ...(plantId === undefined ? {} : { plantId }),
  });
  if(response.status === 200 && body.status === "written") return { status: "written" };
  throwParserRejection(body, "Parser command was rejected");
}

export async function setParserWatering(
  baseUrl: URL, secret: string, board: string, boardId: string, plant: number, plantId: string,
  enabled: boolean, fingerprint?: string,
): Promise<{ status: "written" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "watering",
    { board, boardId, plant, plantId, enabled, ...(fingerprint === undefined ? {} : { fingerprint }) });
  if(response.status === 200 && body.status === "written") return { status: "written" };
  throwParserRejection(body, "Parser watering write is unavailable or uncertain");
}

export async function sendParserSchedule(
  baseUrl: URL, secret: string, board: string, boardId: string, zoneId: string, command: string, day: string,
): Promise<{ status: "confirmed" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "schedule",
    { board, boardId, zoneId, command, day }, 65000);
  if(response.status === 200 && body.status === "confirmed") return { status: "confirmed" };
  throwParserRejection(body, "Parser schedule outcome is unavailable");
}

export async function clearParserBoardError(
  baseUrl: URL, secret: string, board: string, boardId: string, command: string,
  target: { plantId: string } | { zone: number; zoneId: string },
): Promise<{ status: "confirmed" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "clear-error",
    { board, boardId, command, ...target }, 65000);
  if(response.status === 200 && body.status === "confirmed") return { status: "confirmed" };
  throwParserRejection(body, "Parser board error clear outcome is unavailable");
}

export async function removeParserPlant(
  baseUrl: URL, secret: string, board: string, boardId: string, plant: number, plantId: string,
): Promise<{ status: "confirmed" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "remove-plant",
    { board, boardId, plant, plantId }, 65000);
  if(response.status === 200 && body.status === "confirmed") return { status: "confirmed" };
  throwParserRejection(body, "Parser plant removal outcome is unavailable");
}

export interface PlantWateringSetup
{
  pump?: number;
  valve?: { id: number; potSize: number; plantType: number; expander: number; relay: number };
}

export async function addParserPlant(
  baseUrl: URL, secret: string, board: string, boardId: string, plant: number, plantId: string,
  bus: number, expander: number, port: number, dry: number, wet: number, low: number, high: number,
  setup?: PlantWateringSetup,
): Promise<{ status: "confirmed" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "add-plant",
    { board, boardId, plant, plantId, bus, expander, port, dry, wet, low, high, ...(setup ? { setup } : {}) }, 65000);
  if(response.status === 200 && body.status === "confirmed") return { status: "confirmed" };
  throwParserRejection(body, "Parser plant add outcome is unavailable");
}

export async function setParserMaintenance(
  baseUrl: URL, secret: string, board: string, disabled: boolean, boardId?: string,
): Promise<{ status: "disabled" | "resumed" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "maintenance", {
    board, disabled, ...(boardId === undefined ? {} : { boardId }),
  });
  const status = disabled ? "disabled" : "resumed";
  if(response.status === 200 && body.status === status) return { status };
  throwParserRejection(body, "Parser maintenance request was rejected");
}

/**
 * Asks the parser to re-apply the Controller's committed snapshot to a connected
 * board by reopening its port. `accepted` means the reconnect was initiated; the
 * board's initialization outcome is reported separately through status events.
 */
export async function resyncParserBoard(
  baseUrl: URL, secret: string, board: string, boardId: string,
): Promise<{ status: "accepted" }>
{
  const { response, body } = await postParserOperation(baseUrl, secret, "resync", { board, boardId }, 15000);
  if(response.status === 202 && body.status === "accepted") return { status: "accepted" };
  throwParserRejection(body, "Parser board resync request was rejected");
}
