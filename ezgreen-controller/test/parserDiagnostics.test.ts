import { once } from "node:events";
import { createServer as createHttpServer, type Server } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { ParserApiRequestError } from "../../ezgreen-parser/src/collector.ts";
import { createDiagnosticsServer } from "../../ezgreen-parser/src/diagnostics/server.ts";
import { createPool } from "../src/db.ts";
import { readParserDiagnostics } from "../src/parserDiagnostics.ts";
import { moveParserWindow, sendParserCommand, setParserWindowMode } from "../src/parserClient.ts";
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
      expect(response.json()).toEqual({ ...JSON.parse(JSON.stringify(snapshot.mock.results[0]?.value)),
        databaseState: "connected" });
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

  it("reports Controller database health when the diagnostics snapshot is available", async () =>
  {
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: [], controllerState: "connected" }));
    const url = await listen(parser);
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ allowed: true }] })
      .mockRejectedValueOnce(new Error("database unavailable"));
    const app = await createServer(pool, websiteSecret, pool, { url, secret: parserSecret });
    try
    {
      const response = await app.inject({ method: "GET", url: "/internal/admin/diagnostics/live",
        headers: { "x-ezgreen-secret": websiteSecret, "x-ezgreen-user-id": "1" } });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ controllerState: "connected", databaseState: "unavailable" });
    }
    finally
    {
      await app.close();
      await close(parser);
    }
  });

  it("validates window mode confirmations and preserves unconfirmed outcomes", async () =>
  {
    let confirmed = true;
    const message = { kind: "windowAutomatic" as const, frontOpen: false, frontClose: false,
      sideOpen: true, sideClose: true, topOpen: false, topClose: false };
    const windowMode = vi.fn(async () => confirmed
      ? { status: "confirmed" as const, message }
      : { status: "unconfirmed" as const, written: 1, writeUncertain: true, reason: "operation_failed" as const });
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: [], controllerState: "connected" }), { windowMode });
    const url = await listen(parser);
    try
    {
      expect(await setParserWindowMode(url, parserSecret, "window", "7", "s", true))
        .toEqual({ status: "confirmed", message });
      expect(windowMode).toHaveBeenCalledWith("window", "7", "s", true);
      const guard = { board: "environment", boardId: "8", generation: "93a4c484-3ec9-4a40-a3bc-756464d473e2" };
      expect(await setParserWindowMode(url, parserSecret, "window", "7", "s", true, guard))
        .toEqual({ status: "confirmed", message });
      expect(windowMode).toHaveBeenCalledWith("window", "7", "s", true, guard);
      windowMode.mockRejectedValueOnce(new ParserApiRequestError("unavailable", "Schedule generation changed"));
      await expect(setParserWindowMode(url, parserSecret, "window", "7", "s", true, guard))
        .rejects.toMatchObject({ code: "board-unavailable" });
      windowMode.mockRejectedValueOnce(new ParserApiRequestError("schedule-guard-rejected", "Schedule generation changed"));
      await expect(setParserWindowMode(url, parserSecret, "window", "7", "s", true, guard))
        .rejects.toMatchObject({ code: "schedule-guard-rejected" });
      await expect(setParserWindowMode(url, parserSecret, "window", "7", "f", true))
        .rejects.toThrow("Invalid window mode confirmation");
      confirmed = false;
      expect(await setParserWindowMode(url, parserSecret, "window", "7", "s", true))
        .toEqual({ status: "unconfirmed", written: 1, writeUncertain: true, reason: "operation_failed" });
      await expect(setParserWindowMode(new URL("http://192.0.2.1:8782"), parserSecret, "window", "7", "s", true))
        .rejects.toThrow("Invalid parser API URL");
    }
    finally { await close(parser); }
  });

  it("does not treat an inconsistent parser error as a safe pre-write rejection", async () =>
  {
    const parser = createHttpServer((_request, response) => {
      response.writeHead(500, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { code: "unavailable" } }));
    });

    const url = await listen(parser);
    try
    {
      await expect(setParserWindowMode(url, parserSecret, "window", "7", "s", true))
        .rejects.toMatchObject({ code: "unavailable" });
    }
    finally { await close(parser); }
  });

  it("forwards the plant identity guard on a plant update", async () =>
  {
    const command = vi.fn(async () => {});
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: [], controllerState: "connected" }), { command });
    const url = await listen(parser);
    try
    {
      await sendParserCommand(url, parserSecret, "plant", "up;1;p;1;2;3;1;2;40;70", "7", undefined, "8");
      expect(command).toHaveBeenCalledWith("plant", "up;1;p;1;2;3;1;2;40;70", "7", undefined, "8");
    }
    finally { await close(parser); }
  });

  it("validates manual confirmation and forwards uncertain movement outcomes", async () =>
  {
    let response: "accepted" | "mode" | "movement" = "accepted";
    const message = { kind: "windowAutomatic" as const, frontOpen: false, frontClose: false,
      sideOpen: true, sideClose: true, topOpen: false, topClose: false };
    const windowMove = vi.fn(async () => response === "accepted"
      ? { status: "accepted" as const, message }
      : response === "mode"
        ? { status: "unconfirmed" as const, phase: "mode" as const,
          mode: { status: "unconfirmed" as const, written: 2, writeUncertain: false, reason: "mismatch" as const } }
        : { status: "unconfirmed" as const, phase: "movement" as const, writeUncertain: true });
    const parser = createDiagnosticsServer(parserSecret, () => ({ boards: [], controllerState: "connected" }), { windowMove });
    const url = await listen(parser);
    try
    {
      expect(await moveParserWindow(url, parserSecret, "window", "7", "f", "o"))
        .toEqual({ status: "accepted", message });
      expect(windowMove).toHaveBeenCalledWith("window", "7", "f", "o");
      await expect(moveParserWindow(url, parserSecret, "window", "7", "s", "c"))
        .rejects.toThrow("Invalid window movement confirmation");
      response = "mode";
      expect(await moveParserWindow(url, parserSecret, "window", "7", "f", "c"))
        .toMatchObject({ status: "unconfirmed", phase: "mode", mode: { reason: "mismatch" } });
      response = "movement";
      expect(await moveParserWindow(url, parserSecret, "window", "7", "f", "s"))
        .toEqual({ status: "unconfirmed", phase: "movement", writeUncertain: true });
    }
    finally { await close(parser); }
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
        : mode === "bad-generation"
        ? JSON.stringify({ boards: [{ device: "board", path: "path", status: "connected", wasConnected: true,
          maintenanceDisabled: false, scheduleGeneration: "invalid", readings: [], errors: [] }], controllerState: "connected" })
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
      mode = "bad-generation";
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
