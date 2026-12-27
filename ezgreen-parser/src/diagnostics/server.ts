import { timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { DeviceSnapshot } from "../collector.js";

export interface DiagnosticsSettings
{
  port: number;
  secret: string;
}

export interface DiagnosticsSnapshot
{
  boards: DeviceSnapshot[];
  databaseState: "connected" | "disconnected" | null;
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

export function createDiagnosticsServer(secret: string, snapshot: () => DiagnosticsSnapshot): Server
{
  return createServer((request, response) => {
    request.resume();
    response.setHeader("content-type", "application/json");
    response.setHeader("cache-control", "no-store");
    if(!authorized(request, secret))
    {
      response.writeHead(401);
      response.end(JSON.stringify({ error: "Unauthorized" }));
      return;
    }
    if(request.method !== "GET" || request.url !== "/internal/diagnostics")
    {
      response.writeHead(404);
      response.end(JSON.stringify({ error: "Not found" }));
      return;
    }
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
  });
}
