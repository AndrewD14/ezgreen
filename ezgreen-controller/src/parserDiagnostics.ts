import { validDatabaseId } from "./authorization.ts";

const MAX_SNAPSHOT_BYTES = 1024 * 1024;

export interface ParserSnapshot
{
  boards: {
    device: string;
    boardId?: string | null;
    path: string;
    wasConnected: boolean;
    connectedAt?: string | null;
    maintenanceDisabled: boolean;
    status: "disconnected" | "connecting" | "connected" | "error";
    initialization?: "waiting" | "initializing" | "initialized" | "failed" | null;
    scheduleGeneration?: string | null;
    outputStatus?: "normal" | "warning" | "alert" | null;
    readings: object[];
    errors: object[];
  }[];
  controllerState: "connected" | "disconnected" | null;
}

function object(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function validRecord(value: unknown, device: string, error: boolean): boolean
{
  return object(value) && value.device === device && typeof value.key === "string" &&
    typeof value.kind === "string" && (value.kind === "error") === error &&
    typeof value.line === "string" && typeof value.receivedAt === "string" &&
    Number.isFinite(Date.parse(value.receivedAt)) && object(value.message) && value.message.kind === value.kind;
}

function validSnapshot(value: unknown): value is ParserSnapshot
{
  if(!object(value) || !Array.isArray(value.boards) ||
    (value.controllerState !== null && value.controllerState !== "connected" && value.controllerState !== "disconnected")) return false;
  const devices = new Set<string>();
  const boardIds = new Set<string>();
  return value.boards.every((board: unknown) => {
    if(!object(board) || typeof board.device !== "string" || !board.device || board.device.includes("\0") ||
      devices.has(board.device) || typeof board.path !== "string" ||
      typeof board.wasConnected !== "boolean" || typeof board.maintenanceDisabled !== "boolean" || typeof board.status !== "string" ||
      !["disconnected", "connecting", "connected", "error"].includes(board.status)) return false;
    if(board.boardId !== undefined && board.boardId !== null)
    {
      if(!validDatabaseId(board.boardId) || boardIds.has(board.boardId)) return false;
      boardIds.add(board.boardId);
    }
    if(board.initialization !== undefined && board.initialization !== null &&
      board.initialization !== "waiting" && board.initialization !== "initializing" &&
      board.initialization !== "initialized" && board.initialization !== "failed") return false;
    if(board.scheduleGeneration !== undefined && board.scheduleGeneration !== null &&
      (typeof board.scheduleGeneration !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(board.scheduleGeneration)))
      return false;
    if(board.connectedAt !== undefined && board.connectedAt !== null &&
      (typeof board.connectedAt !== "string" || !Number.isFinite(Date.parse(board.connectedAt)))) return false;
    if(board.outputStatus !== undefined && board.outputStatus !== null &&
      board.outputStatus !== "normal" && board.outputStatus !== "warning" && board.outputStatus !== "alert") return false;
    const device = board.device;
    devices.add(device);
    return Array.isArray(board.readings) && board.readings.every((record: unknown) => validRecord(record, device, false)) &&
      Array.isArray(board.errors) && board.errors.every((record: unknown) => validRecord(record, device, true));
  });
}

export async function readParserDiagnostics(baseUrl: URL, secret: string, timeoutMs = 2000): Promise<ParserSnapshot>
{
  const url = new URL("/internal/diagnostics", baseUrl);
  if(url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username || url.password || url.port === "0")
    throw new Error("Invalid parser diagnostics URL");
  if(url.hostname === "localhost") url.hostname = "127.0.0.1";
  const response = await fetch(url, {
    headers: { "x-ezgreen-parser-api-secret": secret },
    redirect: "error",
    signal: AbortSignal.timeout(timeoutMs),
  });
  if(!response.ok || !response.body ||
    !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""))
  {
    await response.body?.cancel();
    throw new Error("Parser diagnostics response unavailable");
  }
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
      if(bytes > MAX_SNAPSHOT_BYTES)
      {
        await reader.cancel();
        throw new Error("Parser diagnostics response is too large");
      }
      chunks.push(value);
    }
  }
  finally
  {
    reader.releaseLock();
  }
  const snapshot: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if(!validSnapshot(snapshot)) throw new Error("Invalid parser diagnostics response");
  return snapshot;
}
