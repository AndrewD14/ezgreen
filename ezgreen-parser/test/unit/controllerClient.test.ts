import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { describe, expect, it } from "vitest";
import { ParserControllerClient } from "../../src/controller/client.js";

const secret = "controller-parser-secret-0123456789";

describe("parser Controller client", () =>
{
  it("authenticates and validates board configuration snapshots before use", async () =>
  {
    let path: string | undefined;
    let auth: string | undefined;
    const snapshot = {
      boardId: "12", boardType: "plant", commands: ["ap;1;1;1;1;1;2;40;70\n", "pt;60\n", "aw;15;1;2;3;0.5;2.5\n",
        "aW;16;1;2;4\n", "pe;1;0\n", "up;1;w;16\n", "pv;1;3;4;2;5;17\n", "pe;1;1\n"],
      notices: ["notice"], zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "99" }],
      plannedDay: "2026-05-10", staleSchedule: false,
    };
    let result: unknown = snapshot;
    const server = createServer((request, response) => {
      path = request.url;
      auth = request.headers["x-ezgreen-parser-secret"] as string | undefined;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      const client = new ParserControllerClient(`http://127.0.0.1:${address.port}`, secret);
      await expect(client.configuration("12", "plant")).resolves.toEqual(snapshot);
      expect(path).toBe("/internal/parser/boards/12/configuration");
      expect(auth).toBe(secret);
      for(const invalid of [
        { ...snapshot, boardId: "13" },
        { ...snapshot, boardType: "window" },
        { ...snapshot, commands: ["ca;1;1;1;o\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "pe;1;0\n",
          "ap;2;1;1;2;1;2;40;70\n"], moistureIdentities: [{ plant: 1, plantId: "99" }, { plant: 2, plantId: "100" }] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "pe;1;1\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "aw;1;1;1;1\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "aw;0;1;2;3;1;2\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "aw;15;1;2;3;1;2\n", "aw;15;1;2;4;1;2\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "aW;0;1;1;1\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "aW;16;1;1;1\n", "aW;16;1;1;2\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "up;1;w;16\n"] },
        { ...snapshot, commands: ["aW;16;1;2;4\n", "up;1;w;16\n", "ap;1;1;1;1;1;2;40;70\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "aW;16;1;2;4\n", "up;1;w;16\n", "up;1;w;16\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "pv;1;3;4;2;5;17\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "pe;1;0\n", "pv;1;3;4;2;5;17\n", "pe;1;1\n"] },
        { ...snapshot, commands: ["ap;1;1;1;1;1;2;40;70\n", "aW;16;1;2;4\n", "pe;1;0\n", "up;1;w;16\n", "pe;1;1\n"] },
        { ...snapshot, commands: [...snapshot.commands, "pv;1;3;4;2;5;17\n"] },
        { ...snapshot, commands: ["pe;1;1\nsp;1\n"] },
        { ...snapshot, zoneIdentities: [], moistureIdentities: [] },
        { ...snapshot, zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "99" }, { plant: 1, plantId: "100" }] },
        { ...snapshot, staleSchedule: true },
        { ...snapshot, plannedDay: "2026-02-30" },
      ])
      {
        result = invalid;
        await expect(client.configuration("12", "plant")).rejects.toThrow();
      }
      const environment = {
        boardId: "12", boardType: "environment", commands: ["az;1\n", "az;2\n"], notices: [],
        moistureIdentities: [], zoneIdentities: [{ zone: 1, zoneId: "10" }, { zone: 2, zoneId: "11" }],
        plannedDay: "2026-05-10", staleSchedule: false,
      };
      result = environment;
      await expect(client.configuration("12", "environment")).resolves.toEqual(environment);
      for(const invalid of [
        { ...environment, zoneIdentities: [{ zone: 1, zoneId: "10" }] },
        { ...environment, zoneIdentities: [{ zone: 1, zoneId: "10" }, { zone: 1, zoneId: "11" }] },
        { ...environment, zoneIdentities: [{ zone: 1, zoneId: "10" }, { zone: 2, zoneId: "10" }] },
        { ...environment, zoneIdentities: [{ zone: 1, zoneId: "0" }, { zone: 2, zoneId: "11" }] },
        { ...environment, commands: ["az;1\n", "az;1\n"] },
      ])
      {
        result = invalid;
        await expect(client.configuration("12", "environment")).rejects.toThrow();
      }
      await expect(client.configuration("0", "plant")).rejects.toThrow("Invalid board ID");
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("requests and validates the registry using the shared parser secret", async () =>
  {
    let path: string | undefined;
    let auth: string | undefined;
    const server = createServer((request, response) => {
      path = request.url;
      auth = request.headers["x-ezgreen-parser-secret"] as string | undefined;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ boards: [{
        id: "12", name: "plant-board", type: "plant", portPath: "/dev/ttyP1",
        baudRate: 1000000, enabled: true, maintenanceDisabled: false,
      }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      const client = new ParserControllerClient(`http://127.0.0.1:${address.port}`, secret);
      await expect(client.boards()).resolves.toEqual([{
        id: "12", name: "plant-board", type: "plant", portPath: "/dev/ttyP1",
        baudRate: 1000000, enabled: true, maintenanceDisabled: false,
      }]);
      expect(path).toBe("/internal/parser/boards");
      expect(auth).toBe(secret);
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("authenticates and validates daily automatic schedule plans", async () =>
  {
    let path: string | undefined;
    let auth: string | undefined;
    const plan = {
      boardId: "12", plannedDay: "2026-05-10", commands: ["Tt;1;6;20;20;40\n"],
      zoneIdentities: [{ zone: 1, zoneId: "5" }, { zone: 2, zoneId: "6" }],
      notices: [{ zone: 2, type: "light", message: "No usable sunrise and sunset" }],
    };
    let result: unknown = plan;
    const server = createServer((request, response) => {
      path = request.url;
      auth = request.headers["x-ezgreen-parser-secret"] as string | undefined;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(result));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      const client = new ParserControllerClient(`http://127.0.0.1:${address.port}`, secret);
      await expect(client.dailySchedules("12")).resolves.toEqual(plan);
      expect(path).toBe("/internal/parser/boards/12/daily-schedules");
      expect(auth).toBe(secret);
      for(const invalid of [
        { ...plan, boardId: "13" },
        { ...plan, plannedDay: "2026-02-30" },
        { ...plan, commands: ["ca;1;1;1;1\n"] },
        { ...plan, commands: ["Tt;1;6;20;20;40\nsL;1;6;20;20;40\n"] },
        { ...plan, zoneIdentities: [] },
        { ...plan, zoneIdentities: [{ zone: 1, zoneId: "0" }] },
        { ...plan, zoneIdentities: [{ zone: 1, zoneId: "5" }, { zone: 1, zoneId: "6" }] },
        { ...plan, zoneIdentities: [{ zone: 1, zoneId: "5" }, { zone: 2, zoneId: "5" }] },
        { ...plan, notices: [{ zone: -1, type: "light", message: "missing" }] },
      ])
      {
        result = invalid;
        await expect(client.dailySchedules("12")).rejects.toThrow("invalid daily schedule");
      }
      await expect(client.dailySchedules("0")).rejects.toThrow("Invalid board ID");
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects malformed registry responses and non-loopback controller URLs", async () =>
  {
    const server = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ boards: [{ id: "12", name: "bad", type: "unknown" }] }));
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      await expect(new ParserControllerClient(`http://127.0.0.1:${address.port}`, secret).boards())
        .rejects.toThrow("invalid board registry");
      expect(() => new ParserControllerClient("http://192.0.2.1:8781", secret)).toThrow("loopback");
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("submits a recovery event and requires durable acceptance", async () =>
  {
    let path: string | undefined;
    let auth: string | undefined;
    let body: unknown;
    let result: object = { accepted: true, changed: true };
    const server = createServer((request, response) => {
      path = request.url;
      auth = request.headers["x-ezgreen-parser-secret"] as string | undefined;
      let raw = "";
      request.setEncoding("utf8");
      request.on("data", (chunk: string) => { raw += chunk; });
      request.on("end", () => {
        body = JSON.parse(raw);
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify(result));
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const eventId = randomUUID();
    try
    {
      const client = new ParserControllerClient(`http://127.0.0.1:${address.port}`, secret);
      await expect(client.submitEvent({
        id: eventId, type: "connection",
        record: { device: "plant-board", path: "/dev/ttyP1", event: "connected", at: new Date("2026-01-01T00:00:00.000Z") },
      })).resolves.toBe(true);
      expect(path).toBe("/internal/parser/events");
      expect(auth).toBe(secret);
      expect(body).toEqual({
        eventId, type: "connection",
        record: { device: "plant-board", path: "/dev/ttyP1", event: "connected", at: "2026-01-01T00:00:00.000Z" },
      });
      result = { accepted: true, changed: false, notificationsHandled: true };
      await expect(client.submitEvent({
        id: eventId, type: "connection",
        record: { device: "plant-board", path: "/dev/ttyP1", event: "connected", at: new Date("2026-01-01T00:00:00.000Z") },
      })).resolves.toEqual({ changed: false, notificationsHandled: true });
      result = { accepted: true, changed: false, notificationsHandled: true, persistence: "staged" };
      await expect(client.submitEvent({
        id: eventId, type: "connection",
        record: { device: "plant-board", path: "/dev/ttyP1", event: "connected", at: new Date("2026-01-01T00:00:00.000Z") },
      })).resolves.toEqual({ changed: false, notificationsHandled: true, persistence: "staged" });
      result = { accepted: true, changed: true, notificationsHandled: true, persistence: "staged" };
      await expect(client.submitEvent({
        id: eventId, type: "connection",
        record: { device: "plant-board", path: "/dev/ttyP1", event: "connected", at: new Date("2026-01-01T00:00:00.000Z") },
      })).rejects.toThrow("invalid parser event result");
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
