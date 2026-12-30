import { once } from "node:events";
import { request } from "node:http";
import { createInterface } from "node:readline";
import { createServer as createTcpServer, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiagnosticsServer, diagnosticsSettingsFromEnv } from "../../src/diagnostics/server.js";
import { Collector, ParserApiRequestError } from "../../src/collector.js";

const secret = "parser-api-test-secret-0123456789";

afterEach(() => vi.restoreAllMocks());

describe("parser diagnostics API", () =>
{
  it("is opt-in and requires a separate valid secret and valid port", () =>
  {
    expect(diagnosticsSettingsFromEnv({})).toBeNull();
    expect(diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "0" })).toBeNull();
    expect(diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "1", PARSER_API_SECRET: secret }))
      .toEqual({ port: 8782, secret });
    expect(() => diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "true" })).toThrow("PARSER_API_ENABLED");
    for(const port of ["0", "65536", "1.5", "-1", ""])
      expect(() => diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "1", PARSER_API_PORT: port })).toThrow("PARSER_API_PORT");
    for(const invalid of [undefined, "short", `${secret} `, "x".repeat(257)])
      expect(() => diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "1", PARSER_API_SECRET: invalid })).toThrow("PARSER_API_SECRET");
    expect(() => diagnosticsSettingsFromEnv({
      PARSER_API_ENABLED: "1", PARSER_API_SECRET: secret, PARSER_NOTIFICATION_SECRET: secret,
    })).toThrow("must differ");
  });

  it("requires exactly one secret and exposes authenticated diagnostics", async () =>
  {
    let controllerState: "connected" | "disconnected" | null = null;
    const snapshot = vi.fn(() => ({ boards: [], controllerState }));
    const server = createDiagnosticsServer(secret, snapshot);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    try
    {
      expect((await fetch(`${base}/internal/diagnostics`)).status).toBe(401);
      expect((await fetch(`${base}/internal/diagnostics`, {
        headers: { "x-ezgreen-parser-api-secret": "wrong" },
      })).status).toBe(401);
      const duplicate = await new Promise<number | undefined>((resolve, reject) => {
        const req = request({
          hostname: "127.0.0.1", port: address.port, path: "/internal/diagnostics",
          headers: { "x-ezgreen-parser-api-secret": [secret, secret] },
        }, (response) => { response.resume(); resolve(response.statusCode); });
        req.on("error", reject);
        req.end();
      });
      expect(duplicate).toBe(401);
      expect(snapshot).not.toHaveBeenCalled();
      const headers = { "x-ezgreen-parser-api-secret": secret };
      expect((await fetch(`${base}/internal/diagnostics`, { method: "POST", headers })).status).toBe(404);
      expect((await fetch(`${base}/internal/commands`, { method: "POST", headers })).status).toBe(404);
      expect((await fetch(`${base}/internal/command`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ board: "plant", command: "sp;1" }),
      })).status).toBe(503);
      expect((await fetch(`${base}/internal/test`, {
        method: "POST", headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify({ board: "plant", command: "sp;1" }),
      })).status).toBe(503);
      const first = await fetch(`${base}/internal/diagnostics`, { headers });
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(await first.json()).toEqual({ boards: [], controllerState: null });
      controllerState = "disconnected";
      expect(await (await fetch(`${base}/internal/diagnostics`, { headers })).json())
        .toEqual({ boards: [], controllerState: "disconnected" });
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("authenticates test commands and returns reply, board error, and timeout results", async () =>
  {
    const test = vi.fn()
      .mockResolvedValueOnce({ status: "reply", message: { kind: "plantMoisture", plant: 1 } })
      .mockResolvedValueOnce({ status: "boardError", message: { kind: "error", code: "P007" } })
      .mockResolvedValueOnce({ status: "timeout" });
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { test });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/test`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    try
    {
      const reply = await fetch(url, { method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1" }) });
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual({ status: "reply", message: { kind: "plantMoisture", plant: 1 } });
      expect(await (await fetch(url, { method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1" }) })).json())
        .toEqual({ status: "boardError", message: { kind: "error", code: "P007" } });
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1" }) })).status)
        .toBe(504);
      expect(test).toHaveBeenCalledTimes(3);
      test.mockResolvedValueOnce({ status: "reply", message: { kind: "plantMoisture", plant: 1 } });
      expect((await fetch(url, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1", boardId: "42" }),
      })).status).toBe(200);
      expect(test).toHaveBeenLastCalledWith("plant", "sp;1", "42");
      test.mockResolvedValueOnce({ status: "reply", message: { kind: "plantMoisture", plant: 1 } });
      expect((await fetch(url, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1", boardId: "42", plantId: "7" }),
      })).status).toBe(200);
      expect(test).toHaveBeenLastCalledWith("plant", "sp;1", "42", "7");
      for(const payload of [
        { board: "plant", command: "sp;1", plantId: "7" },
        { board: "plant", command: "sp;1", boardId: "42", plantId: "0" },
      ]) expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })).status).toBe(400);
      for(const boardId of ["0", "01", "9223372036854775808", 42, null])
        expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1", boardId }) })).status)
          .toBe(400);
      expect((await fetch(url, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1", boardId: "42", zoneId: "3" }),
      })).status).toBe(400);
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1", extra: true }) })).status)
        .toBe(400);
      expect((await fetch(url, { method: "POST", headers, body: "x".repeat(4097) })).status).toBe(413);
      expect(test).toHaveBeenCalledTimes(5);
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("validates window mode operations and reports unconfirmed outcomes", async () =>
  {
    const windowMode = vi.fn()
      .mockResolvedValueOnce({ status: "confirmed", message: { kind: "windowAutomatic", frontOpen: true } })
      .mockResolvedValueOnce({ status: "unconfirmed", written: 1, writeUncertain: false, reason: "operation_failed" })
      .mockResolvedValueOnce({ status: "confirmed", message: { kind: "windowAutomatic", frontOpen: true } });
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { windowMode });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/window-mode`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const payload = { board: "window", boardId: "7", position: "f", automatic: true };
    try
    {
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })).status).toBe(200);
      expect(windowMode).toHaveBeenLastCalledWith("window", "7", "f", true);
      const failed = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
      expect(failed.status).toBe(502);
      expect(await failed.json()).toMatchObject({ status: "unconfirmed", written: 1, reason: "operation_failed" });
      const guard = { board: "environment", boardId: "8", generation: "93a4c484-3ec9-4a40-a3bc-756464d473e2" };
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ ...payload, guard }) })).status).toBe(200);
      expect(windowMode).toHaveBeenLastCalledWith("window", "7", "f", true, guard);
      for(const invalid of [
        { ...payload, boardId: "0" }, { ...payload, position: "a" }, { ...payload, automatic: 1 },
        { ...payload, extra: true }, { ...payload, automatic: false, guard },
        { ...payload, guard: { ...guard, generation: "invalid" } },
        { ...payload, guard: { ...guard, boardId: "0" } }, { ...payload, guard: { ...guard, extra: true } },
      ]) expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(invalid) })).status).toBe(400);
      expect(windowMode).toHaveBeenCalledTimes(3);
    }
    finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("authenticates and validates acknowledged zone schedule operations", async () =>
  {
    const schedule = vi.fn().mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new ParserApiRequestError("unavailable", "Zone identity does not match"))
      .mockRejectedValueOnce(new Error("Board acknowledgement timed out"));
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { schedule });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/schedule`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const payload = { board: "environment", boardId: "7", zoneId: "8", command: "Tt;1;6;0;18;0", day: "2026-01-02" };
    const send = (body: object, requestHeaders = headers) =>
      fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
    try
    {
      expect((await send(payload, { ...headers, "x-ezgreen-parser-api-secret": "wrong" })).status).toBe(401);
      for(const invalid of [
        { ...payload, boardId: "0" }, { ...payload, zoneId: "01" }, { ...payload, day: "2026-1-2" },
        { ...payload, command: "Tt;1;6;0;18;0\n" }, { ...payload, extra: true },
      ]) expect((await send(invalid)).status).toBe(400);
      expect(schedule).not.toHaveBeenCalled();
      const confirmed = await send(payload);
      expect(confirmed.status).toBe(200);
      expect(await confirmed.json()).toEqual({ status: "confirmed" });
      expect(schedule).toHaveBeenCalledWith("environment", "7", "8", payload.command, payload.day);
      expect((await send(payload)).status).toBe(409);
      expect((await send(payload)).status).toBe(502);
    }
    finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("authenticates and validates acknowledged board error clears", async () =>
  {
    const clearError = vi.fn(async () => {});
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { clearError });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/clear-error`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const send = (body: object, requestHeaders = headers) =>
      fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
    try
    {
      const plant = { board: "plant", boardId: "7", command: "ce;1", plantId: "9" };
      expect((await send(plant, { ...headers, "x-ezgreen-parser-api-secret": "wrong" })).status).toBe(401);
      expect((await send(plant)).status).toBe(200);
      expect(clearError).toHaveBeenLastCalledWith("plant", "7", "ce;1", "9", undefined, undefined);
      const zone = { board: "environment", boardId: "7", command: "ce;h;1", zone: 2, zoneId: "10" };
      expect((await send(zone)).status).toBe(200);
      expect(clearError).toHaveBeenLastCalledWith("environment", "7", "ce;h;1", undefined, 2, "10");
      for(const invalid of [
        { ...plant, boardId: "0" }, { ...plant, plantId: "01" }, { ...plant, zone: 2, zoneId: "10" },
        { ...zone, zone: -1 }, { ...zone, zoneId: "0" }, { ...zone, plantId: "9" },
        { ...zone, extra: true }, { ...zone, command: "ce;z;2" },
      ]) expect((await send(invalid)).status).toBe(400);
      expect(clearError).toHaveBeenCalledTimes(2);
    }
    finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("authenticates and validates guarded watering requests", async () =>
  {
    const watering = vi.fn(async () => {});
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { watering });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/watering`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const payload = { board: "plant", boardId: "7", plant: 2, plantId: "9", enabled: true, fingerprint: "a".repeat(64) };
    const send = (body: object, requestHeaders = headers) =>
      fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
    try
    {
      expect((await send(payload, { ...headers, "x-ezgreen-parser-api-secret": "wrong" })).status).toBe(401);
      for(const invalid of [
        { ...payload, boardId: "0" }, { ...payload, plantId: "01" }, { ...payload, plant: 0 },
        { ...payload, fingerprint: undefined }, { ...payload, fingerprint: "A".repeat(64) },
        { ...payload, enabled: false }, { ...payload, extra: true },
      ]) expect((await send(invalid)).status).toBe(400);
      expect((await send(payload)).status).toBe(200);
      expect(watering).toHaveBeenLastCalledWith("plant", "7", 2, "9", true, payload.fingerprint);
      const { fingerprint: _fingerprint, ...disabled } = { ...payload, enabled: false };
      expect((await send(disabled)).status).toBe(200);
      expect(watering).toHaveBeenLastCalledWith("plant", "7", 2, "9", false, undefined);
      expect(watering).toHaveBeenCalledTimes(2);
    }
    finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("validates fractional plant calibration and optional watering setup", async () =>
  {
    const addPlant = vi.fn().mockResolvedValue(undefined);
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { addPlant });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/add-plant`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const payload = { board: "plant", boardId: "7", plant: 2, plantId: "9", bus: 1, expander: 2,
      port: 3, dry: 1.25, wet: 3.75, low: 40, high: 70 };
    const setup = { pump: 5, valve: { id: 6, potSize: 2, plantType: 3, expander: 1, relay: 4 } };
    const send = (body: object, requestHeaders = headers) =>
      fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
    try
    {
      expect((await send(payload, { ...headers, "x-ezgreen-parser-api-secret": "wrong" })).status).toBe(401);
      expect((await send(payload)).status).toBe(200);
      expect(addPlant).toHaveBeenLastCalledWith("plant", "7", 2, "9", 1, 2, 3, 1.25, 3.75, 40, 70, undefined);
      expect((await send({ ...payload, setup })).status).toBe(200);
      expect(addPlant).toHaveBeenLastCalledWith("plant", "7", 2, "9", 1, 2, 3, 1.25, 3.75, 40, 70, setup);
      for(const invalid of [
        { ...payload, dry: 1, wet: 1 + Number.EPSILON },
        { ...payload, dry: "1.25" }, { ...payload, bus: 1.5 },
        { ...payload, setup: { pump: 0 } }, { ...payload, setup: { pump: 1, extra: true } },
        { ...payload, setup: { valve: { ...setup.valve, relay: -1 } } },
        { ...payload, setup: { valve: { ...setup.valve, extra: 1 } } },
      ]) expect((await send(invalid)).status).toBe(400);
      expect(addPlant).toHaveBeenCalledTimes(2);
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("authenticates and validates acknowledged plant removals", async () =>
  {
    const removePlant = vi.fn(async () => {});
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { removePlant });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/remove-plant`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const payload = { board: "plant", boardId: "7", plant: 2, plantId: "9" };
    const send = (body: object, requestHeaders = headers) =>
      fetch(url, { method: "POST", headers: requestHeaders, body: JSON.stringify(body) });
    try
    {
      expect((await send(payload, { ...headers, "x-ezgreen-parser-api-secret": "wrong" })).status).toBe(401);
      expect((await send(payload)).status).toBe(200);
      expect(removePlant).toHaveBeenLastCalledWith("plant", "7", 2, "9");
      for(const invalid of [
        { ...payload, boardId: "0" }, { ...payload, plantId: "01" }, { ...payload, plant: 0 },
        { ...payload, plant: 1.5 }, { ...payload, extra: true },
      ]) expect((await send(invalid)).status).toBe(400);
      expect(removePlant).toHaveBeenCalledTimes(1);
    }
    finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("validates window movements and reports unconfirmed operations", async () =>
  {
    const windowMove = vi.fn()
      .mockResolvedValueOnce({ status: "accepted", message: { kind: "windowAutomatic" } })
      .mockResolvedValueOnce({ status: "unconfirmed", phase: "movement", writeUncertain: true });
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { windowMove });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const url = `http://127.0.0.1:${address.port}/internal/window-move`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const payload = { board: "window", boardId: "7", position: "f", action: "o" };
    try
    {
      expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) })).status).toBe(200);
      expect(windowMove).toHaveBeenLastCalledWith("window", "7", "f", "o");
      const failed = await fetch(url, { method: "POST", headers, body: JSON.stringify(payload) });
      expect(failed.status).toBe(502);
      expect(await failed.json()).toMatchObject({ status: "unconfirmed", phase: "movement", writeUncertain: true });
      for(const invalid of [
        { ...payload, boardId: "0" }, { ...payload, position: "a" }, { ...payload, action: "x" },
        { ...payload, extra: true },
      ]) expect((await fetch(url, { method: "POST", headers, body: JSON.stringify(invalid) })).status).toBe(400);
      expect(windowMove).toHaveBeenCalledTimes(2);
    }
    finally { await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
  });

  it("accepts authenticated command and maintenance operations with strict request bodies", async () =>
  {
    const command = vi.fn(async () => {});
    const maintenance = vi.fn(async () => {});
    const resync = vi.fn(async () => {});
    const server = createDiagnosticsServer(secret, () => ({ boards: [], controllerState: null }), { command, maintenance, resync });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    try
    {
      const written = await fetch(`${base}/internal/command`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1" }),
      });
      expect(written.status).toBe(200);
      expect(await written.json()).toEqual({ status: "written" });
      expect(command).toHaveBeenCalledWith("plant", "sp;1");

      expect((await fetch(`${base}/internal/command`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1\n" }),
      })).status).toBe(400);
      expect(command).toHaveBeenCalledOnce();
      expect((await fetch(`${base}/internal/command`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1", boardId: "42" }),
      })).status).toBe(200);
      expect(command).toHaveBeenLastCalledWith("plant", "sp;1", "42");
      expect((await fetch(`${base}/internal/command`, {
        method: "POST", headers, body: JSON.stringify({ board: "environment", command: "cC;7;1", boardId: "42", zoneId: "5" }),
      })).status).toBe(200);
      expect(command).toHaveBeenLastCalledWith("environment", "cC;7;1", "42", "5");
      expect((await fetch(`${base}/internal/command`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", command: "up;1;p;1;2;3;1;2;40;70",
          boardId: "42", plantId: "7" }),
      })).status).toBe(200);
      expect(command).toHaveBeenLastCalledWith("plant", "up;1;p;1;2;3;1;2;40;70", "42", undefined, "7");
      for(const boardId of ["0", "01", "9223372036854775808", 42, null])
        expect((await fetch(`${base}/internal/command`, {
          method: "POST", headers, body: JSON.stringify({ board: "plant", command: "sp;1", boardId }),
        })).status).toBe(400);
      for(const payload of [
        { board: "environment", command: "cC;7;1", zoneId: "5" },
        { board: "environment", command: "cC;7;1", boardId: "42", zoneId: "0" },
        { board: "plant", command: "up;1;p;1;2;3;1;2;40;70", plantId: "7" },
        { board: "plant", command: "up;1;p;1;2;3;1;2;40;70", boardId: "42", zoneId: "5", plantId: "7" },
      ])
        expect((await fetch(`${base}/internal/command`, {
          method: "POST", headers, body: JSON.stringify(payload),
        })).status).toBe(400);
      expect(command).toHaveBeenCalledTimes(4);

      const disabled = await fetch(`${base}/internal/maintenance`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", disabled: true }),
      });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toEqual({ status: "disabled" });
      expect(maintenance).toHaveBeenCalledWith("plant", true);
      expect((await fetch(`${base}/internal/maintenance`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", disabled: true, boardId: "42" }),
      })).status).toBe(200);
      expect(maintenance).toHaveBeenLastCalledWith("plant", true, "42");
      for(const boardId of ["0", "01", "9223372036854775808", 42, null])
        expect((await fetch(`${base}/internal/maintenance`, {
          method: "POST", headers, body: JSON.stringify({ board: "plant", disabled: true, boardId }),
        })).status).toBe(400);
      expect(maintenance).toHaveBeenCalledTimes(2);

      const resynced = await fetch(`${base}/internal/resync`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", boardId: "42" }),
      });
      expect(resynced.status).toBe(202);
      expect(await resynced.json()).toEqual({ status: "accepted" });
      expect(resync).toHaveBeenCalledWith("plant", "42");
      for(const payload of [
        { board: "plant" },
        { board: "plant", boardId: "0" },
        { board: "plant", boardId: 42 },
        { board: "plant", boardId: "42", extra: true },
        { board: "", boardId: "42" },
      ])
        expect((await fetch(`${base}/internal/resync`, {
          method: "POST", headers, body: JSON.stringify(payload),
        })).status).toBe(400);
      expect(resync).toHaveBeenCalledOnce();
      resync.mockRejectedValueOnce(new ParserApiRequestError("unavailable", "Board is not connected"));
      const unavailable = await fetch(`${base}/internal/resync`, {
        method: "POST", headers, body: JSON.stringify({ board: "plant", boardId: "42" }),
      });
      expect(unavailable.status).toBe(409);
      expect((await unavailable.json()).error.code).toBe("unavailable");
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("integrates ordered commands, unavailable-board rejection, and maintenance resume", async () =>
  {
    const serialServer = createTcpServer();
    serialServer.listen(0, "127.0.0.1");
    await once(serialServer, "listening");
    const serialAddress = serialServer.address();
    if(!serialAddress || typeof serialAddress === "string") throw new Error("Expected TCP address");

    const unavailableServer = createTcpServer();
    unavailableServer.listen(0, "127.0.0.1");
    await once(unavailableServer, "listening");
    const unavailableAddress = unavailableServer.address();
    if(!unavailableAddress || typeof unavailableAddress === "string") throw new Error("Expected TCP address");
    await new Promise<void>((resolve, reject) =>
      unavailableServer.close((error) => error ? reject(error) : resolve()));

    const collector = new Collector({
      simulatorEnabled: true,
      discoveryIntervalMs: 60000,
      configs: [
        { name: "board", boardId: "7", boardType: "plant",
          port: `sim://127.0.0.1:${serialAddress.port}`, baudRate: 1000000 },
        { name: "offline", boardId: "8", boardType: "plant",
          port: `sim://127.0.0.1:${unavailableAddress.port}`, baudRate: 1000000 },
        { name: "disabled", boardId: "9", boardType: "plant", port: "unused", baudRate: 1000000, enabled: false },
      ],
    });
    const wireCommands: string[] = [];
    const handlerOrder: string[] = [];
    const peers: Socket[] = [];
    serialServer.on("connection", (peer) => {
      peers.push(peer);
      createInterface({ input: peer }).on("line", (line) => wireCommands.push(line));
    });
    const apiServer = createDiagnosticsServer(secret, () => ({
      boards: collector.snapshot(), controllerState: null,
    }), {
      command: (board, command, boardId, zoneId, plantId) => {
        if(board === "board") handlerOrder.push(command);
        return collector.command(board, command, boardId, zoneId, plantId);
      },
      maintenance: (board, disabled, boardId) => collector.maintenance(board, disabled, boardId),
    });
    apiServer.listen(0, "127.0.0.1");
    await once(apiServer, "listening");
    const apiAddress = apiServer.address();
    if(!apiAddress || typeof apiAddress === "string") throw new Error("Expected TCP address");
    const base = `http://127.0.0.1:${apiAddress.port}`;
    const headers = { "x-ezgreen-parser-api-secret": secret, "content-type": "application/json" };
    const post = (path: string, value: object) => fetch(`${base}${path}`, {
      method: "POST", headers, body: JSON.stringify(value),
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot().find((board) => board.device === "board")?.status).toBe("connected"));
      for(const board of ["missing", "offline", "disabled"])
      {
        const response = await post("/internal/command", { board, command: "sp;1" });
        expect(response.status).toBe(409);
        expect((await response.json()).error.code).toBe("unavailable");
      }

      const commands = ["sp;1", "sp;2", "sp;3"];
      const results = await Promise.all(commands.map((command) =>
        post("/internal/command", { board: "board", boardId: "7", command })));
      expect(results.map((response) => response.status)).toEqual([200, 200, 200]);
      await vi.waitFor(() => expect(wireCommands).toHaveLength(commands.length));
      expect(handlerOrder).toHaveLength(commands.length);
      expect(wireCommands).toEqual(handlerOrder);

      const closed = once(peers[0]!, "close");
      const disabled = await post("/internal/maintenance", { board: "board", boardId: "7", disabled: true });
      expect(disabled.status).toBe(200);
      expect(await disabled.json()).toEqual({ status: "disabled" });
      await closed;
      expect((await post("/internal/command", { board: "board", command: "sp;4" })).status).toBe(409);

      const reconnected = once(serialServer, "connection");
      const resumed = await post("/internal/maintenance", { board: "board", boardId: "7", disabled: false });
      expect(resumed.status).toBe(200);
      expect(await resumed.json()).toEqual({ status: "resumed" });
      await reconnected;
      await vi.waitFor(() => expect(collector.snapshot().find((board) => board.device === "board")?.status).toBe("connected"));
      expect((await post("/internal/command", { board: "board", command: "sp;5" })).status).toBe(200);
      await vi.waitFor(() => expect(wireCommands).toHaveLength(commands.length + 1));
    }
    finally
    {
      await collector.stop();
      for(const peer of peers) peer.destroy();
      await new Promise<void>((resolve, reject) =>
        apiServer.close((error) => error ? reject(error) : resolve()));
      await new Promise<void>((resolve, reject) =>
        serialServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reports snapshot failures without exposing internal details", async () =>
  {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = createDiagnosticsServer(secret, () => { throw new Error("private diagnostic detail"); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      const response = await fetch(`http://127.0.0.1:${address.port}/internal/diagnostics`, {
        headers: { "x-ezgreen-parser-api-secret": secret },
      });
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("private diagnostic detail");
      expect(log).toHaveBeenCalledOnce();
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
