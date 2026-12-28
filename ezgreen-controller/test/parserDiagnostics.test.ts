import { once } from "node:events";
import { createServer as createHttpServer, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createDiagnosticsServer } from "../../ezgreen-parser/src/diagnostics/server.ts";
import { createPool } from "../src/db.ts";
import { readParserDiagnostics } from "../src/parserDiagnostics.ts";
import { createServer } from "../src/server.ts";

const parserSecret = "parser-secret-".padEnd(32, "p");
const websiteSecret = "website-secret-".padEnd(32, "w");

async function listen(server: Server): Promise<URL>
{
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if(!address || typeof address === "string") throw new Error("Expected TCP address");
  return new URL(`http://127.0.0.1:${address.port}`);
}

async function close(server: Server): Promise<void>
{
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
}

describe("controller parser diagnostics", () =>
{
  it("allows only ADMIN to read the real parser API, with failures reported explicitly", async () =>
  {
    const snapshot = vi.fn(() => ({
      boards: [{ device: "board", boardId: "7", path: "serial-path", status: "connected" as const,
        wasConnected: true, maintenanceDisabled: false, initialization: "initialized" as const,
        outputStatus: "warning" as const, readings: [], errors: [{
          device: "board", key: "error:P007", kind: "error" as const, line: "P007;1",
          message: { kind: "error" as const, scope: "plant" as const, code: "P007", description: "sensor error",
            plant: 1, pump: null, target: null, targetId: null, detail: null },
          receivedAt: new Date("2026-01-01T00:00:00Z"),
        }] }],
      controllerState: "connected" as const,
    }));
    const parser = createDiagnosticsServer(parserSecret, snapshot);
    const url = await listen(parser);
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ allowed: false }] })
      .mockResolvedValue({ rows: [{ allowed: true }] });
    const app = await createServer(pool, websiteSecret, pool, { url, secret: parserSecret });
    try
    {
      const path = "/internal/admin/diagnostics/live";
      expect((await app.inject({ method: "GET", url: path })).statusCode).toBe(401);
      expect(query).not.toHaveBeenCalled();
      const headers = { "x-ezgreen-secret": websiteSecret, "x-ezgreen-user-id": "1" };
      expect((await app.inject({ method: "GET", url: path, headers })).statusCode).toBe(403);
      expect(snapshot).not.toHaveBeenCalled();
      const response = await app.inject({ method: "GET", url: path, headers });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toEqual(JSON.parse(JSON.stringify(snapshot.mock.results[0]?.value)));
      await close(parser);
      const unavailable = await app.inject({ method: "GET", url: path, headers });
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.body).not.toContain(parserSecret);
      expect(unavailable.json()).toEqual({ error: { code: "parser", message: "Parser diagnostics are unavailable" } });
    }
    finally
    {
      await app.close();
      if(parser.listening) await close(parser);
    }
  });

  it("returns an explicit error when parser diagnostics are not configured", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: true }] });
    const app = await createServer(pool, websiteSecret);
    try
    {
      const response = await app.inject({ method: "GET", url: "/internal/admin/diagnostics/live",
        headers: { "x-ezgreen-secret": websiteSecret, "x-ezgreen-user-id": "1" } });
      expect(response.statusCode).toBe(503);
      expect(response.json().error.message).toBe("Parser diagnostics are not configured");
    }
    finally { await app.close(); }
  });

  it("rejects malformed, oversized, redirected, and timed-out parser responses", async () =>
  {
    let mode = "malformed";
    const server = createHttpServer((_request, response) => {
      if(mode === "timeout") return;
      if(mode === "redirect")
      {
        response.writeHead(302, { location: "http://127.0.0.1:1/" });
        response.end();
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(mode === "oversized" ? "x".repeat(1024 * 1024 + 1) : mode === "bad-initialization"
        ? JSON.stringify({ boards: [{ device: "board", path: "path", status: "connected", wasConnected: true,
          maintenanceDisabled: false, initialization: "unknown", readings: [], errors: [] }], controllerState: "connected" })
        : mode === "bad-output"
        ? JSON.stringify({ boards: [{ device: "board", path: "path", status: "connected", wasConnected: true,
          maintenanceDisabled: false, outputStatus: "unknown", readings: [], errors: [] }], controllerState: "connected" })
        : mode === "bad-record"
        ? JSON.stringify({ boards: [{ device: "board", path: "path", status: "connected", wasConnected: true, maintenanceDisabled: false,
          readings: [{}], errors: [] }], controllerState: "connected" })
        : mode === "duplicate"
          ? JSON.stringify({ boards: [1, 2].map(() => ({ device: "board", path: "path", status: "connected",
            wasConnected: true, maintenanceDisabled: false, readings: [], errors: [] })), controllerState: "connected" })
        : mode === "bad-board-id" || mode === "duplicate-board-id"
          ? JSON.stringify({ boards: [1, 2].map((id) => ({ device: `board-${id}`, boardId: mode === "bad-board-id" ? "01" : "1",
            path: "path", status: "connected", wasConnected: true, maintenanceDisabled: false, readings: [], errors: [] })),
            controllerState: "connected" })
        : JSON.stringify({ boards: [], controllerState: "unknown" }));
    });
    const url = await listen(server);
    try
    {
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("Invalid parser diagnostics response");
      mode = "bad-record";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("Invalid parser diagnostics response");
      mode = "bad-initialization";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("Invalid parser diagnostics response");
      mode = "bad-output";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("Invalid parser diagnostics response");
      mode = "duplicate";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("Invalid parser diagnostics response");
      mode = "bad-board-id";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("Invalid parser diagnostics response");
      mode = "duplicate-board-id";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("Invalid parser diagnostics response");
      mode = "oversized";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow("too large");
      mode = "redirect";
      await expect(readParserDiagnostics(url, parserSecret)).rejects.toThrow();
      mode = "timeout";
      await expect(readParserDiagnostics(url, parserSecret, 20)).rejects.toThrow();
      await expect(readParserDiagnostics(new URL("http://192.0.2.1:8782"), parserSecret)).rejects.toThrow("Invalid parser");
    }
    finally { await close(server); }
  });
});
