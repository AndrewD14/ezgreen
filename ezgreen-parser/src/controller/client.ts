import type { BoardType } from "../serial/boardType.js";
import type { RecoveryEvent } from "../recovery/record.js";

export class ControllerTransportError extends Error
{
  constructor(cause: unknown)
  {
    super("Controller API is unreachable", { cause });
  }
}

export interface ControllerBoard
{
  id: string;
  name: string;
  type: BoardType;
  portPath: string;
  baudRate: number;
  enabled: boolean;
  maintenanceDisabled: boolean;
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isBoard(value: unknown): value is ControllerBoard
{
  if(!isRecord(value)) return false;
  return typeof value.id === "string" && /^[1-9]\d{0,18}$/.test(value.id) &&
    BigInt(value.id) <= 9223372036854775807n &&
    typeof value.name === "string" && value.name.length > 0 &&
    (value.type === "plant" || value.type === "environment" || value.type === "window") &&
    typeof value.portPath === "string" && value.portPath.length > 0 &&
    typeof value.baudRate === "number" && Number.isSafeInteger(value.baudRate) && value.baudRate > 0 &&
    typeof value.enabled === "boolean" && typeof value.maintenanceDisabled === "boolean";
}

export class ParserControllerClient
{
  private readonly url: URL;
  private readonly eventsUrl: URL;
  private readonly secret: string;

  constructor(address: string, secret: string | undefined, private readonly timeoutMs = 3000)
  {
    let url: URL;
    try { url = new URL(address); }
    catch(error)
    {
      if(error instanceof TypeError) throw new Error("Controller API URL must be a valid HTTP loopback URL");
      throw error;
    }
    if(url.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) ||
      url.username || url.password || url.search || url.hash)
      throw new Error("Controller API URL must be an HTTP loopback URL without credentials, query, or fragment");
    if(!secret || !/^[\x21-\x7e]{32,256}$/.test(secret))
      throw new Error("PARSER_NOTIFICATION_SECRET must contain 32 to 256 printable ASCII characters without spaces");
    if(!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("Controller API timeout must be a positive integer");
    if(url.hostname === "localhost") url.hostname = "127.0.0.1";
    this.url = new URL("/internal/parser/boards", url);
    this.eventsUrl = new URL("/internal/parser/events", url);
    this.secret = secret;
  }

  async boards(): Promise<ControllerBoard[]>
  {
    const response = await fetch(this.url, {
      headers: { "x-ezgreen-parser-secret": this.secret },
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if(!response.ok)
    {
      if(response.body) await response.body.cancel();
      throw new Error(`Controller board registry request failed with HTTP ${response.status}`);
    }
    let body: unknown;
    try { body = await response.json(); }
    catch(error)
    {
      if(error instanceof SyntaxError) throw new Error("Controller returned invalid board registry JSON");
      throw error;
    }
    if(!isRecord(body) || !Array.isArray(body.boards) || !body.boards.every(isBoard))
      throw new Error("Controller returned an invalid board registry");
    return body.boards;
  }

  async submitEvent(event: RecoveryEvent): Promise<boolean>
  {
    let response: Response;
    try
    {
      response = await fetch(this.eventsUrl, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ezgreen-parser-secret": this.secret },
        body: JSON.stringify({ eventId: event.id, type: event.type, record: event.record }),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    }
    catch(error)
    {
      throw new ControllerTransportError(error);
    }
    if(!response.ok)
    {
      if(response.body) await response.body.cancel();
      throw new Error(`Controller parser event request failed with HTTP ${response.status}`);
    }

    let body: unknown;
    try { body = await response.json(); }
    catch(error)
    {
      if(error instanceof SyntaxError) throw new Error("Controller returned invalid parser event JSON");
      throw error;
    }
    if(!isRecord(body) || body.accepted !== true || typeof body.changed !== "boolean")
      throw new Error("Controller returned an invalid parser event result");
    return body.changed;
  }
}
