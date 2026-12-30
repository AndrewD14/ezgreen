import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SerialPort } from "serialport";
import { Collector } from "../../src/collector.js";
import type { ReadingRecord } from "../../src/sinks/sink.js";
import { SerialDevice, type SerialDeviceConfig } from "../../src/serial/serialUsb.js";
import { wateringConfigurationFingerprint } from "../../src/serial/commands.js";
import { simulatorEnabledFromEnv } from "../../src/serial/simulatorTransport.js";
import { Simulator } from "../../src/simulator/simulator.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("simulator transport", () =>
{
  it("emits write and test outcomes after serial operations", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    let peer: Socket | undefined;
    server.on("connection", (socket) => {
      peer = socket;
      createInterface({ input: socket }).on("line", (line) => {
        if(line === "sa") socket.write("ok\nwc;1;1;0;0;0;0\n");
      });
    });
    const collector = new Collector({ simulatorEnabled: true, discoveryIntervalMs: 60000,
      configs: [{ name: "window", boardId: "7", boardType: "window",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }] });
    const outcomes: unknown[] = [];
    collector.on("commandOutcome", (record) => outcomes.push(record));
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("connected"));
      await expect(collector.test("window", "sa", "7")).resolves.toMatchObject({ status: "reply" });
      await collector.command("window", "ts;2026;1;2;3;4;5", "7");
      expect(outcomes).toEqual([
        expect.objectContaining({ operation: "test", command: "sa", outcome: "reply", boardId: "7" }),
        expect.objectContaining({ operation: "write", command: "ts;2026;1;2;3;4;5", outcome: "written", boardId: "7" }),
      ]);
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("serializes and confirms a window mode change before allowing other operations", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    let peer: Socket | undefined;
    const lines: string[] = [];
    server.on("connection", (socket) => {
      peer = socket;
      createInterface({ input: socket }).on("line", (line) => {
        lines.push(line);
        if(line === "am;f;c;1" || line === "am;s;o;1" || line === "am;s;c;1") socket.write("ok\n");
        if(line === "sa") socket.write("ok\nwc;1;1;0;0;0;0\n");
      });
    });
    const collector = new Collector({ simulatorEnabled: true, discoveryIntervalMs: 60000,
      configs: [{ name: "window", boardId: "7", boardType: "window",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }] });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("connected"));
      await expect(collector.windowMode("window", "8", "f", true)).rejects.toMatchObject({ code: "unavailable" });
      await collector.command("window", "ts;2026;1;2;3;4;5", "7");
      await vi.waitFor(() => expect(lines).toEqual(["ts;2026;1;2;3;4;5"]));
      const operation = collector.windowMode("window", "7", "f", true);
      await expect(collector.command("window", "cw;f;o", "7")).rejects.toMatchObject({ code: "busy" });
      await expect(collector.test("window", "sa", "7")).rejects.toMatchObject({ code: "busy" });
      await expect(collector.windowMode("window", "7", "s", false)).rejects.toMatchObject({ code: "busy" });
      expect(lines).toEqual(["ts;2026;1;2;3;4;5"]);
      peer?.write("ok\n");
      await vi.waitFor(() => expect(lines).toEqual(["ts;2026;1;2;3;4;5", "am;f;o;1"]));
      peer?.write("ok\n");
      await expect(operation).resolves.toMatchObject({
        status: "confirmed", message: { kind: "windowAutomatic", frontOpen: true, frontClose: true },
      });
      expect(lines).toEqual(["ts;2026;1;2;3;4;5", "am;f;o;1", "am;f;c;1", "sa"]);
      await expect(collector.windowMode("window", "7", "s", true)).resolves.toEqual({
        status: "unconfirmed", written: 2, writeUncertain: false, reason: "mismatch",
      });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("stops a window mode change after an unacknowledged command", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    let peer: Socket | undefined;
    const lines: string[] = [];
    server.on("connection", (socket) => {
      peer = socket;
      createInterface({ input: socket }).on("line", (line) => lines.push(line));
    });
    const collector = new Collector({ simulatorEnabled: true, discoveryIntervalMs: 60000, initializationTimeoutMs: 100,
      configs: [{ name: "window", boardId: "7", boardType: "window",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }] });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("connected"));
      await expect(collector.windowMode("window", "7", "f", false)).resolves.toEqual({
        status: "unconfirmed", written: 1, writeUncertain: false, reason: "ack_timeout",
      });
      expect(lines).toEqual(["am;f;o;0"]);
      await expect(collector.windowMode("window", "7", "f", false)).rejects.toMatchObject({ code: "unavailable" });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("holds the board reservation through manual confirmation and movement acknowledgement", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    let peer: Socket | undefined;
    let mismatch = false;
    const lines: string[] = [];
    server.on("connection", (socket) => {
      peer = socket;
      createInterface({ input: socket }).on("line", (line) => {
        lines.push(line);
        if(line.startsWith("am;")) socket.write("ok\n");
        if(line === "sa") socket.write(mismatch ? "ok\nwc;1;1;0;0;0;0\n" : "ok\nwc;0;0;0;0;0;0\n");
      });
    });
    const collector = new Collector({ simulatorEnabled: true, discoveryIntervalMs: 60000, initializationTimeoutMs: 500,
      configs: [{ name: "window", boardId: "7", boardType: "window",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }] });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("connected"));
      await expect(collector.windowMove("window", "8", "f", "o")).rejects.toMatchObject({ code: "unavailable" });
      const operation = collector.windowMove("window", "7", "f", "o");
      await vi.waitFor(() => expect(lines).toEqual(["am;f;o;0", "am;f;c;0", "sa", "cw;f;o"]));
      await expect(collector.command("window", "am;f;o;1", "7")).rejects.toMatchObject({ code: "busy" });
      peer?.write("ok\n");
      await expect(operation).resolves.toMatchObject({ status: "accepted", message: { frontOpen: false, frontClose: false } });
      mismatch = true;
      const before = lines.length;
      await expect(collector.windowMove("window", "7", "f", "c")).resolves.toEqual({
        status: "unconfirmed", phase: "mode",
        mode: { status: "unconfirmed", written: 2, writeUncertain: false, reason: "mismatch" },
      });
      expect(lines.slice(before)).toEqual(["am;f;o;0", "am;f;c;0", "sa"]);
      mismatch = false;
      const beforeTimeout = lines.length;
      await expect(collector.windowMove("window", "7", "f", "s")).resolves.toEqual({
        status: "unconfirmed", phase: "movement", writeUncertain: false,
      });
      expect(lines.slice(beforeTimeout)).toEqual(["am;f;o;0", "am;f;c;0", "sa", "cw;f;s"]);
      await expect(collector.windowMove("window", "7", "f", "s")).rejects.toMatchObject({ code: "unavailable" });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("automatically reconnects a failing board without stopping a healthy board", async () =>
  {
    const simulator = new Simulator([
      { name: "unhealthy", type: "plant", port: 0 },
      { name: "healthy", type: "plant", port: 0 },
    ], 0, 100000);
    await simulator.start();
    simulator.boards[0].setSkipCfgok(true);
    const registry = simulator.boards.map((board, index): SerialDeviceConfig => ({
      name: board.config.name, boardId: String(index + 1), boardType: "plant",
      port: `sim://127.0.0.1:${board.port}`, baudRate: 1000000, enabled: true,
    }));
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100, initializationTimeoutMs: 200,
      loadConfigs: async () => registry,
      loadConfiguration: async (boardId) => ({
        boardId, boardType: "plant", commands: ["ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n"],
        notices: [], zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: boardId }],
        plannedDay: "2026-05-10", staleSchedule: false,
      }),
    });
    const statuses = vi.fn();
    collector.on("initializationStatus", statuses);
    try
    {
      await collector.start();
      await vi.waitFor(() => {
        expect(collector.snapshot().find((board) => board.device === "healthy")?.initialization).toBe("initialized");
        expect(statuses).toHaveBeenCalledWith(expect.objectContaining({ device: "unhealthy", state: "failed" }));
      });
      simulator.boards[1].send("pm;1;250;0;42");
      await vi.waitFor(() => expect(collector.snapshot().find((board) => board.device === "healthy")?.readings)
        .toContainEqual(expect.objectContaining({ kind: "plantMoisture", plantId: "2", message: expect.objectContaining({ value: 2.5 }) })));
      const before = simulator.boards[1].commandHistory().commands.length;
      await expect(collector.test("healthy", "sp;1", "1")).rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.test("healthy", "sp;1", "2", "1")).rejects.toMatchObject({ code: "unavailable" });
      expect(simulator.boards[1].commandHistory().commands).toHaveLength(before);
      await expect(collector.test("healthy", "sp;1", "2", "2")).resolves.toMatchObject({
        status: "reply", message: { kind: "plantMoisture", plant: 1 },
      });
      simulator.boards[0].setSkipCfgok(false);
      await vi.waitFor(() => expect(collector.snapshot().find((board) => board.device === "unhealthy")?.initialization)
        .toBe("initialized"), { timeout: 5000 });
      expect(simulator.boards[0].commandHistory().commands.filter((command) => command.line === "dn").length).toBeGreaterThanOrEqual(2);
      expect(collector.snapshot().find((board) => board.device === "healthy")?.initialization).toBe("initialized");
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("does not enable the watchdog for a board with only a water-level sensor", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({
        boardId: "1", boardType: "plant", commands: ["aw;42;1;2;3;0.5;2.5\n"], notices: [],
        zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      expect(collector.snapshot()[0].outputStatus).toBeNull();
      simulator.boards[0].send("gw;42;725;1");
      await vi.waitFor(() => expect(collector.snapshot()[0].readings)
        .toContainEqual(expect.objectContaining({ kind: "waterLevel", message: expect.objectContaining({ sensor: 42, value: 7.25 }) })));
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("monitors board-wide raw output and suppresses inactivity alerts during a test", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({
        boardId: "1", boardType: "plant", commands: ["ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n"], notices: [],
        zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "42" }], plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connection = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connection;
      expect(collector.snapshot()[0].boardId).toBe("1");
      const reader = createInterface({ input: peer });
      const commands: string[] = [];
      reader.on("line", (line) => commands.push(line));
      peer.write("ready\n");
      await vi.waitFor(() => expect(commands).toHaveLength(1));
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands).toHaveLength(2));
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands).toHaveLength(3));
      expect(commands[2]).toBe("pe;1;0");
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands).toHaveLength(4));
      expect(commands[3]).toBe("dn");
      const initialized = once(collector, "initializationStatus");
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldClearNativeTimers: true });
      peer.write("ok\ncfgok\n");
      await initialized;
      await vi.advanceTimersByTimeAsync(29999);
      expect(collector.snapshot()[0].outputStatus).toBe("normal");
      await vi.advanceTimersByTimeAsync(1);
      expect(collector.snapshot()[0].outputStatus).toBe("warning");
      const activity = once(collector, "outputStatus");
      peer.write("partial");
      expect((await activity)[0]).toEqual({ device: "plant", state: "normal" });
      const unparsed = once(collector, "unparsed");
      peer.write("\n");
      await unparsed;
      await vi.advanceTimersByTimeAsync(30000);
      expect(collector.snapshot()[0].outputStatus).toBe("warning");
      await vi.advanceTimersByTimeAsync(30000);
      expect(collector.snapshot()[0].outputStatus).toBe("alert");
      const written = once(peer, "data");
      const test = collector.test("plant", "sp;1");
      await written;
      expect(collector.snapshot()[0].outputStatus).toBe("normal");
      await vi.advanceTimersByTimeAsync(30000);
      expect(await test).toEqual({ status: "timeout" });
      expect(collector.snapshot()[0].outputStatus).toBe("normal");
      await vi.advanceTimersByTimeAsync(29999);
      expect(collector.snapshot()[0].outputStatus).toBe("normal");
      await vi.advanceTimersByTimeAsync(1);
      expect(collector.snapshot()[0].outputStatus).toBe("warning");
      const removing = once(peer, "data");
      const removal = collector.removePlant("plant", "1", 1, "42");
      await removing;
      peer.write("ok\n");
      await removal;
      expect(collector.snapshot()[0].outputStatus).toBeNull();
      const adding = once(peer, "data");
      const addition = collector.addPlant("plant", "1", 1, "42", 1, 2, 3, 1, 2, 40, 70);
      await adding;
      peer.write("ok\n");
      const watering = once(peer, "data");
      await watering;
      peer.write("ok\n");
      await addition;
      expect(collector.snapshot()[0].outputStatus).toBe("normal");
      await collector.stop();
      expect(collector.snapshot()[0].outputStatus).toBeNull();
      await vi.advanceTimersByTimeAsync(60000);
      expect(collector.snapshot()[0].outputStatus).toBeNull();
      reader.close();
    }
    finally
    {
      vi.useRealTimers();
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("waits for prior replies and acknowledges each daily schedule before sending the next", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const now = new Date();
    const plannedDay = now.toISOString().slice(0, 10);
    const loadDailySchedules = vi.fn(async () => ({
      boardId: "1", plannedDay, commands: ["Tt;1;6;20;20;40\n", "sL;1;6;20;20;40\n"], notices: [],
      zoneIdentities: [{ zone: 1, zoneId: "10" }],
    }));
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 500,
      loadConfiguration: async () => ({
        boardId: "1", boardType: "environment", commands: ["az;1\n"], notices: [],
        zoneIdentities: [{ zone: 1, zoneId: "10" }], moistureIdentities: [],
        plannedDay, staleSchedule: false,
      }),
      loadDailySchedules,
      configs: [{ name: "environment", boardId: "1", boardType: "environment",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connection = once(server, "connection");
    const errors = vi.fn();
    const initializationStatus = vi.fn();
    collector.on("dailyScheduleStatus", errors);
    collector.on("initializationStatus", initializationStatus);
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connection;
      const reader = createInterface({ input: peer });
      const commands: string[] = [];
      reader.on("line", (line) => commands.push(line));
      peer.write("ready\n");
      await vi.waitFor(() => expect(commands).toHaveLength(1));
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands[1]).toBe("az;1"));
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands[2]).toBe("dn"));
      peer.write("ok\ncfgok\n");
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));

      await collector.command("environment", "Tt;1;7;0;19;0");
      await vi.waitFor(() => expect(commands).toHaveLength(4));
      const update = collector.syncDailySchedules();
      await expect(collector.command("environment", "Ht;1;7;0;19;0")).rejects.toMatchObject({ code: "busy" });
      expect(loadDailySchedules).not.toHaveBeenCalled();
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands[4]).toBe("Tt;1;6;20;20;40"));
      expect(commands).toHaveLength(5);
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands[5]).toBe("sL;1;6;20;20;40"));
      expect(errors).not.toHaveBeenCalledWith(expect.objectContaining({ state: "updated" }));
      peer.write("ok\n");
      await update;
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({
        state: "updated",
        scheduleObservation: { boardId: "1", temperatures: [{ zone: 1, zoneId: "10", dayStart: 380, nightStart: 1240 }] },
      }));
      expect(loadDailySchedules).toHaveBeenCalledOnce();
      loadDailySchedules.mockResolvedValueOnce({
        boardId: "1", plannedDay: "2000-01-01", commands: ["Tt;1;6;20;20;40\n"], notices: [],
        zoneIdentities: [{ zone: 1, zoneId: "10" }],
      });
      await collector.syncDailySchedules();
      expect(commands).toHaveLength(6);
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({
        message: expect.stringContaining("different board or day"),
      }));
      loadDailySchedules.mockResolvedValueOnce({
        boardId: "1", plannedDay, commands: ["Tt;1;6;20;20;40\n", "sL;2;6;20;20;40\n"], notices: [],
        zoneIdentities: [{ zone: 1, zoneId: "10" }, { zone: 2, zoneId: "11" }],
      });
      await collector.syncDailySchedules();
      expect(commands).toHaveLength(6);
      expect(errors).toHaveBeenCalledWith(expect.objectContaining({
        state: "failed", message: expect.stringContaining("zone identity does not match"),
      }));
      const timedOut = collector.syncDailySchedules();
      await vi.waitFor(() => expect(commands).toHaveLength(7));
      await timedOut;
      expect(commands).toHaveLength(7);
      expect(initializationStatus).toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
      expect(errors.mock.lastCall?.[0]).toEqual(expect.not.objectContaining({ scheduleObservation: expect.anything() }));
      reader.close();
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("leaves existing schedules untouched when today's sun times are missing", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const now = new Date();
    const plannedDay = now.toISOString().slice(0, 10);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({
        boardId: "1", boardType: "environment", commands: [], notices: [], zoneIdentities: [], moistureIdentities: [],
        plannedDay, staleSchedule: false,
      }),
      loadDailySchedules: async () => ({
        boardId: "1", plannedDay, commands: [], zoneIdentities: [],
        notices: [{ zone: 1, type: "temperature", message: "No usable sunrise and sunset" }],
      }),
      configs: [{ name: "environment", boardId: "1", boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    const issues = vi.fn();
    collector.on("dailyScheduleStatus", issues);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      await vi.advanceTimersByTimeAsync(60000);
      expect(collector.snapshot()[0].outputStatus).toBeNull();
      vi.useRealTimers();
      const before = simulator.boards[0].commandHistory().commands.length;
      await collector.syncDailySchedules();
      expect(simulator.boards[0].commandHistory().commands).toHaveLength(before);
      expect(issues).toHaveBeenCalledWith(expect.objectContaining({
        state: "updated", notices: [expect.stringContaining("No usable sunrise")],
      }));
    }
    finally
    {
      vi.useRealTimers();
      await collector.stop();
      await simulator.stop();
    }
  });

  it("tracks known temperature schedules and invalidates the generation on an untracked write", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const now = new Date();
    const plannedDay = now.toISOString().slice(0, 10);
    const identities = [{ zone: 1, zoneId: "10" }, { zone: 2, zoneId: "11" }];
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({ boardId: "1", boardType: "environment",
        commands: ["az;1\n", "az;2\n", "Tt;1;6;0;18;0\n", "Tt;2;7;0;19;0\n"],
        notices: [], zoneIdentities: identities, moistureIdentities: [], plannedDay, staleSchedule: false }),
      loadDailySchedules: async () => ({ boardId: "1", plannedDay, zoneIdentities: identities,
        commands: ["Tt;1;8;0;20;0\n"], notices: [] }),
      configs: [{ name: "environment", boardId: "1", boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    const initialized = vi.fn();
    const daily = vi.fn();
    collector.on("initializationStatus", initialized);
    collector.on("dailyScheduleStatus", daily);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      const firstGeneration = collector.snapshot()[0].scheduleGeneration;
      expect(firstGeneration).toEqual(expect.any(String));
      expect(initialized).toHaveBeenCalledWith(expect.objectContaining({ scheduleObservation: expect.objectContaining({
        generation: firstGeneration, currentTemperatures: [
          { zone: 1, zoneId: "10", dayStart: 360, nightStart: 1080 },
          { zone: 2, zoneId: "11", dayStart: 420, nightStart: 1140 },
        ],
      }) }));
      await collector.syncDailySchedules();
      const updatedGeneration = collector.snapshot()[0].scheduleGeneration;
      expect(updatedGeneration).toEqual(expect.any(String));
      expect(updatedGeneration).not.toBe(firstGeneration);
      expect(daily).toHaveBeenLastCalledWith(expect.objectContaining({ scheduleObservation: expect.objectContaining({
        generation: updatedGeneration, currentTemperatures: [
          { zone: 1, zoneId: "10", dayStart: 480, nightStart: 1200 },
          { zone: 2, zoneId: "11", dayStart: 420, nightStart: 1140 },
        ],
      }) }));
      await expect(collector.setZoneSchedule("environment", "1", "11", "Tt;1;9;0;21;0", plannedDay))
        .rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.setZoneSchedule("environment", "1", "10", "Tt;1;9;0;21;0", "2000-01-01"))
        .rejects.toMatchObject({ code: "invalid-command" });
      await expect(collector.setZoneSchedule("environment", "1", "10", "cC;1;1", plannedDay))
        .rejects.toMatchObject({ code: "invalid-command" });
      await collector.setZoneSchedule("environment", "1", "10", "Tt;1;9;0;21;0", plannedDay);
      const manualGeneration = collector.snapshot()[0].scheduleGeneration;
      expect(manualGeneration).toEqual(expect.any(String));
      expect(manualGeneration).not.toBe(updatedGeneration);
      expect(daily).toHaveBeenLastCalledWith(expect.objectContaining({ state: "updated",
        scheduleObservation: expect.objectContaining({ generation: manualGeneration, temperatures: [
          { zone: 1, zoneId: "10", dayStart: 540, nightStart: 1260 },
        ] }) }));
      for(const line of ["E024;1", "E025;1"])
      {
        const response = await fetch(`http://127.0.0.1:${simulator.port}/boards/environment/action`, {
          method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "send", line }),
        });
        expect(response.status).toBe(200);
      }
      await vi.waitFor(() => expect(collector.snapshot()[0].errors).toHaveLength(2));
      await collector.clearBoardError("environment", "1", "ce;h;1", undefined, 1, "10");
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe("ce;h;1");
      expect(collector.snapshot()[0].errors.map((record) => record.message)).toEqual([
        expect.objectContaining({ code: "E025", target: "luminositySensor", targetId: 1 }),
      ]);
      await expect(collector.clearBoardError("environment", "1", "ce;h;1", undefined, 1, "11"))
        .rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.clearBoardError("environment", "1", "ce;z;1", undefined, 1, "10"))
        .rejects.toMatchObject({ code: "invalid-command" });
      await collector.command("environment", "Tt;1;10;0;22;0", "1");
      expect(collector.snapshot()[0].scheduleGeneration).toBeNull();
      await collector.syncDailySchedules();
      expect(collector.snapshot()[0].scheduleGeneration).toBeNull();
      expect(daily.mock.lastCall?.[0].scheduleObservation).not.toHaveProperty("generation");
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("reinitializes a connected board by reopening its port and loading a fresh snapshot", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const wire: string[] = [];
    const peers: Socket[] = [];
    server.on("connection", (socket) => {
      peers.push(socket);
      createInterface({ input: socket }).on("line", (line) => {
        wire.push(line);
        if(line === "dn") socket.write("ok\ncfgok\n");
        else socket.write("ok\n");
      });
      socket.write("ready\n");
    });
    // Each snapshot load returns a different interval so the resync is observable on the wire.
    const loadConfiguration = vi.fn(async () => ({
      boardId: "1", boardType: "plant" as const, commands: [`pt;${10 * loadConfiguration.mock.calls.length}\n`],
      notices: [], zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-01-02", staleSchedule: false,
    }));
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 1000, loadConfiguration,
      configs: [{ name: "plant", boardId: "1", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect(loadConfiguration).toHaveBeenCalledTimes(1);
      expect(wire).toContain("pt;10");

      await expect(collector.reinitialize("plant", "2")).rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.reinitialize("missing", "1")).rejects.toMatchObject({ code: "unavailable" });
      expect(peers).toHaveLength(1);

      const closed = once(peers[0]!, "close");
      await collector.reinitialize("plant", "1");
      await closed;
      await vi.waitFor(() => expect(peers).toHaveLength(2));
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      expect(loadConfiguration).toHaveBeenCalledTimes(2);
      expect(wire).toContain("pt;20");
      expect(wire.filter((line) => line === "dn")).toHaveLength(2);
    }
    finally
    {
      for(const peer of peers) peer.destroy();
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("fails closed when a schedule update is not acknowledged", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const now = new Date();
    const day = now.toISOString().slice(0, 10);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 300,
      loadConfiguration: async () => ({ boardId: "1", boardType: "environment",
        commands: ["az;1\n", "Tt;1;6;0;18;0\n"], notices: [],
        zoneIdentities: [{ zone: 1, zoneId: "10" }], moistureIdentities: [], plannedDay: day, staleSchedule: false }),
      loadDailySchedules: async () => ({ boardId: "1", plannedDay: day, commands: ["Ht;1;6;0;18;0\n"],
        notices: [], zoneIdentities: [{ zone: 1, zoneId: "10" }] }),
      configs: [{ name: "environment", boardId: "1", boardType: "environment",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connection = once(server, "connection");
    const statuses = vi.fn();
    collector.on("dailyScheduleStatus", statuses);
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connection;
      const reader = createInterface({ input: peer });
      const commands: string[] = [];
      reader.on("line", (line) => {
        commands.push(line);
        if(line === "dn") peer?.write("ok\ncfgok\n");
        else if(line !== "Tt;1;8;0;20;0" && line !== "Tt;1;9;0;21;0") peer?.write("ok\n");
      });
      peer.write("ready\n");
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      const updating = collector.setZoneSchedule("environment", "1", "10", "Tt;1;8;0;20;0", day);
      await vi.waitFor(() => expect(commands).toContain("Tt;1;8;0;20;0"));
      const clock = collector.syncClocks();
      const daily = collector.syncDailySchedules();
      expect(commands.filter((line) => line.startsWith("ts;"))).toHaveLength(1);
      expect(commands).not.toContain("Ht;1;6;0;18;0");
      peer.write("ok\n");
      await Promise.all([updating, clock, daily]);
      expect(commands.filter((line) => line.startsWith("ts;"))).toHaveLength(2);
      expect(commands).toContain("Ht;1;6;0;18;0");
      const result = collector.setZoneSchedule("environment", "1", "10", "Tt;1;9;0;21;0", day);
      const rejected = expect(result).rejects.toThrow();
      await vi.waitFor(() => expect(commands).toContain("Tt;1;9;0;21;0"));
      await expect(collector.command("environment", "cC;1;1")).rejects.toMatchObject({ code: "busy" });
      await rejected;
      expect(statuses).toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
      expect(collector.snapshot()[0].scheduleGeneration).toBeNull();
      expect(collector.snapshot()[0].initialization).not.toBe("initialized");
      expect(commands.filter((line) => line === "Tt;1;9;0;21;0")).toHaveLength(1);
    }
    finally
    {
      peer?.destroy();
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rechecks zone identity before queued automatic control writes", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "environment", boardId: "1", boardType: "environment",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
      loadConfiguration: async () => ({ boardId: "1", boardType: "environment", commands: ["az;1\n"],
        notices: [], zoneIdentities: [{ zone: 1, zoneId: "10" }], moistureIdentities: [],
        plannedDay: "2026-01-02", staleSchedule: false }),
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.initialization).toBe("initialized"));
      await expect(collector.command("environment", "ec;1;1", "1", "11"))
        .rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.command("environment", "sC;1;80;75;70;65", "1", "11"))
        .rejects.toMatchObject({ code: "unavailable" });
      const acknowledged = new Promise<void>((resolve) => {
        const observed = (record: ReadingRecord) => {
          if(record.kind !== "acknowledged") return;
          collector.off("reading", observed);
          resolve();
        };
        collector.on("reading", observed);
      });
      const queued = collector.command("environment", "ec;1;1", "1", "10");
      const queuedSetting = collector.command("environment", "sC;1;80;75;70;65", "1", "10");
      const removed = collector.command("environment", "rd;z;1", "1");
      await Promise.all([
        expect(queued).rejects.toMatchObject({ code: "unavailable" }),
        expect(queuedSetting).rejects.toMatchObject({ code: "unavailable" }),
      ]);
      await removed;
      await acknowledged;
      const lines = simulator.boards[0].commandHistory().commands.map((item) => item.line);
      expect(lines).not.toContain("ec;1;1");
      expect(lines).not.toContain("sC;1;80;75;70;65");
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("holds the schedule generation while confirming a window mode change", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const windowServer = createServer();
    windowServer.listen(0, "127.0.0.1");
    await once(windowServer, "listening");
    const address = windowServer.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    let peer: Socket | undefined;
    let hold = true;
    const commands: string[] = [];
    windowServer.on("connection", (socket) => {
      peer = socket;
      createInterface({ input: socket }).on("line", (line) => {
        commands.push(line);
        if(line.startsWith("ts;")) socket.write("ok\n");
        else if(line.startsWith("am;"))
        {
          if(hold) hold = false;
          else socket.write("ok\n");
        }
        else if(line === "sa") socket.write("ok\nwc;1;1;0;0;0;0\n");
      });
      socket.write("ready\n");
    });
    const now = new Date();
    const plannedDay = now.toISOString().slice(0, 10);
    const identities = [{ zone: 1, zoneId: "10" }];
    const daily = vi.fn(async () => ({ boardId: "1", plannedDay, zoneIdentities: identities,
      commands: ["Tt;1;8;0;20;0\n"], notices: [] }));
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 1000,
      loadConfiguration: async (id, type) => ({
        boardId: id, boardType: type,
        commands: type === "environment" ? ["az;1\n", "Tt;1;6;0;18;0\n"] : [],
        notices: [], zoneIdentities: type === "environment" ? identities : [], moistureIdentities: [],
        plannedDay, staleSchedule: false,
      }),
      loadDailySchedules: daily,
      configs: [
        { name: "environment", boardId: "1", boardType: "environment",
          port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 },
        { name: "window", boardId: "2", boardType: "window",
          port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 },
      ],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot().map((board) => board.initialization))
        .toEqual(["initialized", "initialized"]));
      const generation = collector.snapshot()[0].scheduleGeneration;
      if(!generation) throw new Error("Expected initialized schedule generation");
      const guard = { board: "environment", boardId: "1", generation };
      await expect(collector.windowMode("window", "2", "f", true, { ...guard, generation: randomUUID() }))
        .rejects.toMatchObject({ code: "schedule-guard-rejected" });
      const priorCommand = collector.command("environment", "ts;2026;1;1;12;0;0", "1");
      await expect(collector.windowMode("window", "2", "f", true, guard))
        .rejects.toMatchObject({ code: "schedule-guard-rejected" });
      expect(commands.some((command) => command.startsWith("am;"))).toBe(false);
      await priorCommand;
      await new Promise((resolve) => setTimeout(resolve, 100));
      const operation = collector.windowMode("window", "2", "f", true, guard);
      await vi.waitFor(() => expect(commands).toContain("am;f;o;1"));
      await expect(collector.command("environment", "Tt;1;9;0;21;0", "1")).rejects.toMatchObject({ code: "busy" });
      const update = collector.syncDailySchedules();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(daily).not.toHaveBeenCalled();
      peer?.write("ok\n");
      await expect(operation).resolves.toMatchObject({ status: "confirmed" });
      await update;
      expect(daily).toHaveBeenCalledOnce();
      await expect(collector.windowMode("window", "2", "f", true, guard)).rejects.toMatchObject({ code: "schedule-guard-rejected" });
      const current = collector.snapshot()[0].scheduleGeneration;
      if(!current) throw new Error("Expected updated schedule generation");
      hold = true;
      const before = commands.length;
      const interrupted = collector.windowMode("window", "2", "f", true, { ...guard, generation: current });
      await vi.waitFor(() => expect(commands.length).toBe(before + 1));
      await collector.setMaintenance("environment", true, "1");
      peer?.write("ok\n");
      await expect(interrupted).resolves.toMatchObject({ status: "unconfirmed", written: 1, reason: "operation_failed" });
      expect(commands).toHaveLength(before + 1);
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => windowServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("guards watering writes by initialized board, plant and unchanged configuration", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const commands = ["aW;2;1;2;6\n", "ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n",
      "up;1;w;2\n", "pv;1;3;4;2;5;3\n"];
    const fingerprint = wateringConfigurationFingerprint(commands);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({ boardId: "1", boardType: "plant", commands,
        notices: [], zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "42" }],
        plannedDay: "2026-05-10", staleSchedule: false }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      await expect(collector.send("plant", "pe;1;1")).rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.setWatering("plant", "2", 1, "42", true, fingerprint)).rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.setWatering("plant", "1", 1, "43", true, fingerprint)).rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.setWatering("plant", "1", 1, "42", true, "0".repeat(64))).rejects.toMatchObject({ code: "unavailable" });
      await collector.setWatering("plant", "1", 1, "42", true, fingerprint);
      await collector.setWatering("plant", "1", 1, "42", false);
      await collector.addPlant("plant", "1", 1, "42", 1, 2, 3, 1, 2, 45, 70);
      await expect(collector.setWatering("plant", "1", 1, "42", true, fingerprint)).rejects.toMatchObject({ code: "unavailable" });
      await collector.setWatering("plant", "1", 1, "42", false);
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe("pe;1;0"));
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("cancels a queued watering enable when board configuration changes", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const commands = ["aW;2;1;2;6\n", "ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n",
      "up;1;w;2\n", "pv;1;3;4;2;5;3\n"];
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({ boardId: "1", boardType: "plant", commands,
        notices: [], zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "42" }],
        plannedDay: "2026-05-10", staleSchedule: false }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      const enabled = collector.setWatering("plant", "1", 1, "42", true, wateringConfigurationFingerprint(commands));
      const changed = collector.command("plant", "pt;60", "1");
      await expect(enabled).rejects.toThrow("cancelled before it was sent");
      await changed;
      await vi.waitFor(() => expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe("pt;60"));
      expect(simulator.boards[0].commandHistory().commands.map((entry) => entry.line)).not.toContain("pe;1;1");
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("disables watering after adding a plant without changing watering on updates", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({ boardId: "1", boardType: "plant", commands: ["aW;2;1;2;6\n"],
        notices: [], zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-05-10", staleSchedule: false }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      await collector.addPlant("plant", "1", 1, "42", 1, 2, 3, 1, 2, 40, 70);
      expect(simulator.boards[0].commandHistory().commands.map((entry) => entry.line).slice(-2))
        .toEqual(["ap;1;1;2;3;1;2;40;70", "pe;1;0"]);
      expect(simulator.boards[0].plantConfiguration().plants[0]).toMatchObject({ number: 1, watering: false });
      await collector.addPlant("plant", "1", 1, "42", 1, 2, 3, 1, 2, 45, 70);
      expect(simulator.boards[0].commandHistory().commands.at(-1)?.line).toBe("up;1;p;1;2;3;1;2;45;70");
      await collector.addPlant("plant", "1", 1, "42", 1, 2, 3, 1, 2, 45, 70,
        { pump: 2, valve: { id: 3, potSize: 3, plantType: 4, expander: 2, relay: 5 } });
      expect(simulator.boards[0].commandHistory().commands.map((entry) => entry.line).slice(-4))
        .toEqual(["pe;1;0", "up;1;p;1;2;3;1;2;45;70", "up;1;w;2", "pv;1;3;4;2;5;3"]);
      expect(simulator.boards[0].plantConfiguration().plants[0]).toMatchObject({ number: 1, watering: false });
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("stops plant setup when the board rejects a pump assignment", async () =>
  {
    const commands: string[] = [];
    const server = createServer((peer) => {
      createInterface({ input: peer }).on("line", (line) => {
        commands.push(line);
        if(line === "dn") peer.write("ok\ncfgok\n");
        else if(line === "up;1;w;2") peer.write("P004;1;2\n");
        else peer.write("ok\n");
      });
      peer.write("ready\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({ boardId: "1", boardType: "plant", commands: [],
        notices: [], zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-05-10", staleSchedule: false }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      await expect(collector.addPlant("plant", "1", 1, "42", 1, 2, 3, 1, 2, 40, 70,
        { pump: 2, valve: { id: 3, potSize: 3, plantType: 4, expander: 2, relay: 5 } })).rejects.toThrow("P004");
      expect(commands.slice(-3)).toEqual(["ap;1;1;2;3;1;2;40;70", "pe;1;0", "up;1;w;2"]);
      expect(commands.some((line) => line.startsWith("pv;") || line === "pe;1;1")).toBe(false);
      expect(collector.snapshot()[0].initialization).not.toBe("initialized");
    }
    finally
    {
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reports failure when the board rejects watering disable after adding a plant", async () =>
  {
    const server = createServer((peer) => {
      createInterface({ input: peer }).on("line", (line) => {
        if(line === "dn") peer.write("ok\ncfgok\n");
        else if(line === "pe;1;0") peer.write("P001;1\n");
        else peer.write("ok\n");
      });
      peer.write("ready\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({ boardId: "1", boardType: "plant", commands: [],
        notices: [], zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-05-10", staleSchedule: false }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      await expect(collector.addPlant("plant", "1", 1, "42", 1, 2, 3, 1, 2, 40, 70)).rejects.toThrow("P001");
      expect(collector.snapshot()[0].initialization).not.toBe("initialized");
    }
    finally
    {
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("initializes on every plant connection before collecting and captures plant identity", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const loadConfiguration = vi.fn(async () => ({
      boardId: "1", boardType: "plant" as const, commands: ["ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n", "pt;60\n"],
      notices: [], zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "42" }], plannedDay: "2026-05-10", staleSchedule: false,
    }));
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, loadConfiguration,
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      expect(collector.snapshot()[0].connectedAt).toBeInstanceOf(Date);
      await expect(collector.setWatering("plant", "1", 1, "42", true,
        wateringConfigurationFingerprint(["ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n", "pt;60\n"])))
        .rejects.toMatchObject({ code: "unavailable" });
      let history = simulator.boards[0].commandHistory().commands;
      expect(history.map((command) => command.line)).toEqual([
        expect.stringMatching(/^ts;/), "ap;1;1;2;3;1;2;40;70", "pe;1;0", "pt;60", "dn",
      ]);
      simulator.boards[0].send("pm;1;225;0;42");
      await vi.waitFor(() => expect(collector.snapshot()[0].readings)
        .toContainEqual(expect.objectContaining({ kind: "plantMoisture", plantId: "42",
          moistureCalibration: { dry: 1, wet: 2 } })));
      await collector.command("plant", "cs;m;1;2;3;1", "1");
      simulator.boards[0].send("pm;1;230;0;43");
      await vi.waitFor(() => {
        const latest = collector.snapshot()[0].readings.find((reading) => reading.kind === "plantMoisture");
        expect(latest).toMatchObject({ plantId: "42", moistureCalibration: { dry: 1, wet: 2 },
          message: { value: 2.3 } });
      });
      await expect(collector.command("plant", "up;1;p;1;2;3;1;3;40;70", "1", undefined, "43"))
        .rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.command("plant", "sp;1", "1", undefined, "42"))
        .rejects.toMatchObject({ code: "unavailable" });
      expect(simulator.boards[0].commandHistory().commands.map((command) => command.line))
        .not.toContain("up;1;p;1;2;3;1;3;40;70");
      await collector.command("plant", "up;1;p;1;2;3;1;2;40;75", "1", undefined, "42");
      simulator.boards[0].send("pm;1;240;0;43");
      await vi.waitFor(() => {
        const latest = collector.snapshot()[0].readings.find((reading) => reading.kind === "plantMoisture");
        expect(latest).toMatchObject({ plantId: "42", moistureCalibration: { dry: 1, wet: 2 } });
        expect(latest?.message).toMatchObject({ value: 2.4 });
      });
      await expect(collector.command("plant", "up;1;p;1;2;3;1;3;40;70", "1", undefined, "42"))
        .rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.command("plant", "up;1;p;1;2;4;1;2;40;70", "1", undefined, "42"))
        .rejects.toMatchObject({ code: "unavailable" });
      simulator.boards[0].send("pm;1;250;0;44");
      await vi.waitFor(() => {
        const latest = collector.snapshot()[0].readings.find((reading) => reading.kind === "plantMoisture");
        expect(latest?.message).toMatchObject({ value: 2.5 });
        expect(latest?.plantId).toBe("42");
        expect(latest?.moistureCalibration).toEqual({ dry: 1, wet: 2 });
      });
      const queued = collector.command("plant", "up;1;p;1;2;3;1;2;20;80", "1", undefined, "42");
      const removed = collector.command("plant", "rd;p;1", "1");
      await expect(queued).rejects.toMatchObject({ code: "unavailable" });
      await removed;
      expect(simulator.boards[0].commandHistory().commands.map((command) => command.line))
        .not.toContain("up;1;p;1;2;3;1;2;20;80");
      simulator.boards[0].disconnect();
      await vi.waitFor(() => expect(collector.snapshot()[0].status).toBe("disconnected"));
      expect(collector.snapshot()[0].connectedAt).toBeNull();
      await collector.sync();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      expect(collector.snapshot()[0].connectedAt).toBeInstanceOf(Date);
      history = simulator.boards[0].commandHistory().commands;
      expect(history.filter((command) => command.line === "dn")).toHaveLength(2);
      expect(history.filter((command) => command.line.startsWith("ts;"))).toHaveLength(2);
      expect(loadConfiguration).toHaveBeenCalledTimes(2);
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("waits for acknowledgements and cfgok and ignores early readings", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const loadConfiguration = vi.fn(async () => ({
      boardId: "1", boardType: "plant" as const, commands: ["ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n", "pt;60\n"],
      notices: [], zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "42" }], plannedDay: "2026-05-10", staleSchedule: false,
    }));
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 3000,
      loadConfiguration,
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const unparsed = vi.fn();
    collector.on("unparsed", unparsed);
    const connection = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connection;
      const reader = createInterface({ input: peer });
      const commands: string[] = [];
      reader.on("line", (line) => commands.push(line));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(commands).toEqual([]);
      expect(collector.snapshot()[0].initialization).toBe("waiting");
      expect(loadConfiguration).not.toHaveBeenCalled();
      peer.write("ready\ncfgok\npm;1;225;0;42\n");
      await vi.waitFor(() => expect(commands).toHaveLength(1));
      expect(commands[0]).toMatch(/^ts;/);
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initializing"));
      expect(unparsed).toHaveBeenCalledWith(expect.objectContaining({ reason: "Unexpected configuration completion" }));
      await expect(collector.test("plant", "sp;1")).rejects.toMatchObject({ code: "unavailable" });
      expect(collector.snapshot()[0].readings).toHaveLength(0);
      expect(loadConfiguration).not.toHaveBeenCalled();
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands).toHaveLength(2));
      expect(commands[1]).toBe("ap;1;1;2;3;1;2;40;70");
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands).toHaveLength(3));
      expect(commands[2]).toBe("pe;1;0");
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands).toHaveLength(4));
      expect(commands[3]).toBe("pt;60");
      peer.write("ok\n");
      await vi.waitFor(() => expect(commands).toHaveLength(5));
      expect(commands[4]).toBe("dn");
      expect(collector.snapshot()[0].initialization).toBe("initializing");
      peer.write("cfgok\n");
      await vi.waitFor(() => expect(unparsed).toHaveBeenCalledTimes(2));
      expect(collector.snapshot()[0].initialization).toBe("initializing");
      peer.write("ok\n");
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(collector.snapshot()[0].initialization).toBe("initializing");
      peer.write("cfgok\npm;1;225;0;42\n");
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      expect(collector.snapshot()[0].readings)
        .toContainEqual(expect.objectContaining({ kind: "plantMoisture", plantId: "42" }));
      reader.close();
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reports missing cfgok and reconnects instead of replaying uncertain commands", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    simulator.boards[0].setSkipCfgok(true);
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 200,
      loadConfiguration: async () => ({
        boardId: "1", boardType: "plant", commands: ["ap;1;1;2;3;1;2;40;70\n", "pe;1;0\n"],
        notices: [], zoneIdentities: [], moistureIdentities: [{ plant: 1, plantId: "42" }], plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    const issues = vi.fn();
    const statuses = vi.fn();
    collector.on("initializationIssue", issues);
    collector.on("initializationStatus", statuses);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(issues).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("configurationComplete") }),
      ));
      expect(statuses).toHaveBeenCalledWith(expect.objectContaining({ state: "failed" }));
      await vi.waitFor(() => expect(collector.snapshot()[0].status).toBe("disconnected"));
      const before = simulator.boards[0].commandHistory().commands;
      expect(before.filter((entry) => entry.line.startsWith("ap;"))).toHaveLength(1);
      simulator.boards[0].setSkipCfgok(false);
      await collector.sync();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      expect(statuses).toHaveBeenCalledWith(expect.objectContaining({ state: "initialized", message: null }));
      const after = simulator.boards[0].commandHistory().commands;
      expect(after.filter((entry) => entry.line.startsWith("ap;")).map((entry) => entry.connection)).toEqual([1, 2]);
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it.each(["plant", "environment"] as const)("fails %s initialization when done has no acknowledgement", async (boardType) =>
  {
    const server = createServer((peer) => {
      const reader = createInterface({ input: peer });
      reader.on("line", (line) => {
        if(line.startsWith("ts;")) peer.write("ok\n");
        else if(line === "dn") peer.write("cfgok\n");
      });
      peer.write("ready\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 200,
      loadConfiguration: async () => ({
        boardId: "1", boardType, commands: [], notices: [], zoneIdentities: [], moistureIdentities: [],
        plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "board", boardId: "1", boardType,
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const issues = vi.fn();
    collector.on("initializationIssue", issues);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(issues).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("waiting for acknowledged") }),
      ));
      expect(collector.snapshot()[0].initialization).not.toBe("initialized");
    }
    finally
    {
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("does not report success when the board requests configuration again immediately after cfgok", async () =>
  {
    const server = createServer((peer) => {
      const reader = createInterface({ input: peer });
      reader.on("line", (line) => {
        if(line.startsWith("ts;")) peer.write("ok\n");
        else if(line === "dn") peer.write("ok\ncfgok\nready\n");
      });
      peer.write("ready\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({
        boardId: "1", boardType: "plant", commands: [], notices: [], zoneIdentities: [], moistureIdentities: [],
        plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const statuses = vi.fn();
    collector.on("initializationStatus", statuses);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(statuses).toHaveBeenCalledWith(expect.objectContaining({ state: "failed" })));
      await vi.waitFor(() => expect(collector.snapshot()[0].status).toBe("disconnected"));
      expect(statuses).not.toHaveBeenCalledWith(expect.objectContaining({ state: "initialized" }));
    }
    finally
    {
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("initializes window settings using ok without sending dn", async () =>
  {
    const simulator = new Simulator([{ name: "window", type: "window", port: 0 }], 0, 100000);
    await simulator.start();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({
        boardId: "2", boardType: "window", commands: ["sz;1\n", "st;f;80;70\n", "am;f;o;1\n"],
        notices: [], zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "window", boardId: "2", boardType: "window",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0].initialization).toBe("initialized"));
      expect(simulator.boards[0].windowConfiguration()).toMatchObject({
        zone: 1, temperatures: { f: { open: 80, close: 70 } },
      });
      expect(simulator.boards[0].commandHistory().commands.map((entry) => entry.line)).toEqual([
        expect.stringMatching(/^ts;/), "sz;1", "st;f;80;70", "am;f;o;1",
      ]);
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("rejects a board configuration error without sending subsequent commands", async () =>
  {
    const simulator = new Simulator([{ name: "window", type: "window", port: 0 }], 0, 100000);
    await simulator.start();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({
        boardId: "2", boardType: "window", commands: ["sz;1\n", "st;f;70;80\n", "am;f;o;1\n"],
        notices: [], zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "window", boardId: "2", boardType: "window",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    const issues = vi.fn();
    collector.on("initializationIssue", issues);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(issues).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("W001") }),
      ));
      expect(simulator.boards[0].commandHistory().commands.map((entry) => entry.line)).toEqual([
        expect.stringMatching(/^ts;/), "sz;1", "st;f;70;80",
      ]);
      expect(collector.snapshot()[0].initialization).not.toBe("initialized");
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it.each(["pe;1;1\n", "aw;1;1;2;3\n", "aW;1;1;2\n", "ap;1;1;2;3;1;2;40;70\n"])(
    "fails initialization rather than sending invalid or unsafe command %s", async (command) =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      loadConfiguration: async () => ({
        boardId: "1", boardType: "plant", commands: ["pt;60\n", command], notices: [], zoneIdentities: [], moistureIdentities: [],
        plannedDay: "2026-05-10", staleSchedule: false,
      }),
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${simulator.boards[0].port}`, baudRate: 1000000 }],
    });
    const issues = vi.fn();
    collector.on("initializationIssue", issues);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(issues).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("Board initialization failed") }),
      ));
      expect(simulator.boards[0].commandHistory().commands.map((entry) => entry.line))
        .toEqual([expect.stringMatching(/^ts;/)]);
    }
    finally
    {
      await collector.stop();
      await simulator.stop();
    }
  });

  it("reports a missing ready request without sending the clock or configuration", async () =>
  {
    const received = vi.fn();
    const server = createServer((peer) => { peer.on("data", received); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const loadConfiguration = vi.fn();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 200, loadConfiguration,
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const issues = vi.fn();
    collector.on("initializationIssue", issues);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(issues).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("did not request configuration") }),
      ));
      expect(loadConfiguration).not.toHaveBeenCalled();
      expect(received).not.toHaveBeenCalled();
    }
    finally
    {
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reports a missing clock acknowledgement without requesting configuration", async () =>
  {
    const received = vi.fn();
    const server = createServer((peer) => {
      peer.on("data", received);
      peer.write("ready\n");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const loadConfiguration = vi.fn();
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000, initializationTimeoutMs: 200, loadConfiguration,
      configs: [{ name: "plant", boardId: "1", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const issues = vi.fn();
    collector.on("initializationIssue", issues);
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(issues).toHaveBeenCalledWith(
        expect.objectContaining({ message: expect.stringContaining("waiting for acknowledged") }),
      ));
      expect(received).toHaveBeenCalledOnce();
      expect(received.mock.calls[0][0].toString()).toMatch(/^ts;/);
      expect(loadConfiguration).not.toHaveBeenCalled();
    }
    finally
    {
      await collector.stop();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("matches a test reply only after its receipt acknowledgement", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const request = collector.test("board", "sp;1");
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "busy" });
      const command = once(peer!, "data");
      const [written] = await command;
      expect(written.toString()).toBe("sp;1\n");

      peer!.write("pm;1;225;0;42\n");
      await vi.waitFor(() => expect(collector.snapshot()[0].readings).toHaveLength(1));
      let completed = false;
      void request.then(() => { completed = true; });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(completed).toBe(false);

      peer!.write("ok\npm;2;250;0;43\n");
      await vi.waitFor(() => expect(collector.snapshot()[0].readings).toHaveLength(2));
      expect(completed).toBe(false);
      peer!.write("pm;1;230;1;44\n");
      await expect(request).resolves.toMatchObject({
        status: "reply", message: { kind: "plantMoisture", plant: 1, value: 2.3, timestamp: 44 },
      });
      await expect(collector.test("board", "ap;1;1;1;1;1;1;1;1")).rejects.toMatchObject({ code: "invalid-command" });
      expect(collector.snapshot()[0].readings).toHaveLength(2);
      expect(collector.snapshot()[0].readings.find((record) => record.key === "plantMoisture:1")?.message)
        .toMatchObject({ kind: "plantMoisture", value: 2.3 });

      for(const acknowledgement of ["", "ok\n"])
      {
        const errorRequest = collector.test("board", "sp;2");
        await once(peer!, "data");
        peer!.write(`${acknowledgement}P007;2\n`);
        await expect(errorRequest).resolves.toMatchObject({
          status: "boardError", message: { kind: "error", code: "P007", plant: 2 },
        });
      }

      for(const [command, code] of [["cs;m;1;2;3;2", "P007"], ["cs;w;1;2;3;2", "P002"]])
      {
        const errorRequest = collector.test("board", command);
        await once(peer!, "data");
        peer!.write(`ok\n${code};2\n`);
        await expect(errorRequest).resolves.toMatchObject({
          status: "boardError", message: { kind: "error", code },
        });
      }

      const writtenCommand = once(peer!, "data");
      await collector.command("board", "ap;1;1;1;1;1.2;3.1;40;70");
      const [commandData] = await writtenCommand;
      expect(commandData.toString()).toBe("ap;1;1;1;1;1.2;3.1;40;70\n");
      await expect(collector.command("board", "bad")).rejects.toMatchObject({ code: "invalid-command" });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects physical watering controls while allowing read-only device tests", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const received = vi.fn();
      peer!.on("data", received);
      for(const command of ["aw;1;1;2;3;1;2", "aW;1;1;2;3", "pe;1;1", "pv;1;1;1;1;1;1", "ca;1;2;3;o"])
        await expect(collector.command("board", command)).rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.send("board", "pe;01;1")).rejects.toMatchObject({ code: "invalid-command" });
      expect(received).not.toHaveBeenCalled();
      const written = once(peer!, "data");
      const test = collector.test("board", "sp;1");
      await written;
      peer!.write("ok\npm;1;225;0;42\n");
      await expect(test).resolves.toMatchObject({ status: "reply", message: { kind: "plantMoisture" } });
      for(const [command, response, kind] of [
        ["sw;1", "gw;1;725;42", "waterLevel"],
        ["di;w;1", "dl;1;1;2;3;100;200", "deviceInfo"],
        ["di;W;1", "dW;1;1;2;3", "deviceInfo"],
        ["di;v;1", "dv;1;1;2;3;4;5", "deviceInfo"],
        ["di;V;1", "dw;1;2", "deviceInfo"],
      ])
      {
        const request = collector.test("board", command);
        await once(peer!, "data");
        peer!.write(`ok\n${response}\n`);
        await expect(request).resolves.toMatchObject({ status: "reply", message: { kind } });
      }
      for(const [command, code, field] of [["sw;1", "P002", "targetId"], ["di;w;1", "P002", "targetId"],
        ["di;W;1", "P003", "pump"], ["di;V;1", "P001", "plant"]])
      {
        const request = collector.test("board", command);
        await once(peer!, "data");
        peer!.write(`ok\n${code};2\n${code};1\n`);
        await expect(request).resolves.toMatchObject({ status: "boardError", message: { code, [field]: 1 } });
      }
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("times out a test without disconnecting the board", async () =>
  {
    vi.useFakeTimers();
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 60000,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const request = collector.test("board", "sp;1");
      await once(peer!, "data");
      await vi.advanceTimersByTimeAsync(30000);
      await expect(request).resolves.toEqual({ status: "timeout" });
      expect(collector.snapshot()[0].status).toBe("connected");
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      vi.useRealTimers();
    }
  });

  it("does not start a test until earlier command acknowledgements and data replies arrive", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const settingWrite = once(peer, "data");
      await collector.command("board", "pt;60");
      await settingWrite;
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "busy" });
      const settingAcknowledgement = once(collector, "reading");
      peer.write("ok\n");
      await settingAcknowledgement;
      const firstWrite = once(peer, "data");
      await collector.command("board", "sp;1");
      await firstWrite;
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "busy" });
      peer.write("ok\n");
      await new Promise((resolve) => setTimeout(resolve, 30));
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "busy" });
      peer.write("pm;1;225;0;42\n");
      await vi.waitFor(() => expect(collector.snapshot()[0].readings).toHaveLength(1));
      const secondWrite = once(peer, "data");
      const test = collector.test("board", "sp;1");
      await secondWrite;
      peer.write("ok\npm;1;230;0;43\n");
      await expect(test).resolves.toMatchObject({ status: "reply", message: { kind: "plantMoisture", value: 2.3 } });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("keeps a sent done command pending until both replies arrive", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const doneWrite = once(peer, "data");
      await collector.command("board", "dn");
      await doneWrite;
      const ack = once(collector, "reading");
      peer.write("ok\n");
      await ack;
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "busy" });
      const completion = once(collector, "reading");
      peer.write("cfgok\n");
      await completion;
      const testWrite = once(peer, "data");
      const test = collector.test("board", "sp;1");
      await testWrite;
      peer.write("ok\npm;1;225;0;42\n");
      await expect(test).resolves.toMatchObject({ status: "reply" });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("matches environmental sensor readings and errors to the first command argument", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board", boardType: "environment", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      for(const [command, response, status, kind] of [
        ["sh;7", "ok\ngh;7;5500;42\n", "reply", "humidity"],
        ["st;7", "ok\ngt;7;7200;42\n", "reply", "temperature"],
        ["sl;7", "ok\ngl;7;50000;42\n", "reply", "light"],
        ["sh;7", "E013;7\n", "boardError", "error"],
        ["st;7", "E024;7\n", "boardError", "error"],
        ["sl;7", "E025;7\n", "boardError", "error"],
      ] as const)
      {
        const written = once(peer, "data");
        const result = collector.test("board", command);
        expect((await written)[0].toString()).toBe(`${command}\n`);
        peer.write(response);
        await expect(result).resolves.toMatchObject({ status, message: { kind } });
      }
      let received = false;
      collector.on("reading", (record) => { if(record.message.kind === "temperature") received = true; });
      const written = once(peer, "data");
      await collector.command("board", "st;7");
      await written;
      peer.write("ok\ngt;7;7200;42\n");
      await vi.waitFor(() => expect(received).toBe(true));
      const nextWritten = once(peer, "data");
      const nextTest = collector.test("board", "st;7");
      await nextWritten;
      peer.write("ok\ngt;7;7200;42\n");
      await expect(nextTest).resolves.toMatchObject({ status: "reply", message: { kind: "temperature", sensor: 7 } });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("defers daily clock writes until an active sensor test finishes", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const reader = createInterface({ input: peer });
      const commands: string[] = [];
      reader.on("line", (line) => commands.push(line));
      const test = collector.test("board", "sp;1");
      await vi.waitFor(() => expect(commands).toEqual(["sp;1"]));
      const clock = collector.syncClocks();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(commands).toEqual(["sp;1"]);
      peer.write("ok\npm;1;225;0;42\n");
      await expect(test).resolves.toMatchObject({ status: "reply" });
      await clock;
      await vi.waitFor(() => expect(commands).toHaveLength(2));
      expect(commands[1]).toMatch(/^ts;/);
      const acknowledgement = once(collector, "reading");
      peer.write("ok\n");
      await acknowledgement;
      reader.close();
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects tests after an earlier command response times out", async () =>
  {
    vi.useFakeTimers();
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const written = once(peer, "data");
      await collector.command("board", "pt;60");
      await written;
      await vi.advanceTimersByTimeAsync(30000);
      expect(errors).toHaveBeenCalledWith(expect.stringContaining("Board command response timed out"));
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "unavailable" });
      expect(collector.snapshot()[0].status).toBe("connected");
      await collector.stop();
      const reconnected = once(server, "connection");
      await collector.start();
      [peer] = await reconnected;
      const writtenTest = once(peer!, "data");
      const test = collector.test("board", "sp;1");
      await writtenTest;
      peer!.write("ok\npm;1;225;0;42\n");
      await expect(test).resolves.toMatchObject({ status: "reply" });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
      vi.useRealTimers();
    }
  });

  it("does not attribute an unrelated board error to a later test", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true, discoveryIntervalMs: 100000,
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connected;
      const written = once(peer!, "data");
      await collector.command("board", "pt;60");
      await written;
      peer!.write("P007;2\n");
      await vi.waitFor(() => expect(errors).toHaveBeenCalledWith(
        expect.stringContaining("Board error could not be correlated"),
      ));
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "unavailable" });
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("uses a loopback TCP connection for reading and ordered commands", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();

    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    vi.spyOn(SerialPort, "list").mockRejectedValue(new Error("discovery unavailable"));
    const collector = new Collector({
      simulatorEnabled: true,
      configs: [
        { name: "simulated", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 },
        { name: "serial", port: "unused-test-port", baudRate: 1000000 },
      ],
    });
    const reading = vi.fn();
    const discoveryError = vi.fn();
    collector.on("reading", reading);
    collector.on("deviceError", discoveryError);
    const connected = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      expect(discoveryError).toHaveBeenCalledWith(expect.objectContaining({ device: "serial-discovery" }));
      [peer] = await connected;
      peer!.write("gw;1;");
      peer!.write("725;42\n");
      await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
      expect(reading.mock.calls[0][0].message).toMatchObject({ kind: "waterLevel", value: 7.25, timestamp: 42 });
      const received = once(peer!, "data");
      await collector.send("simulated", "sp;1");
      const [data] = await received;
      expect(data.toString()).toBe("sp;1\n");
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("keeps connecting other boards when one board fails to open", async () =>
  {
    const unavailableServer = createServer();
    unavailableServer.listen(0, "127.0.0.1");
    await once(unavailableServer, "listening");
    const unavailableAddress = unavailableServer.address();
    if(!unavailableAddress || typeof unavailableAddress === "string") throw new Error("Expected TCP address");
    await new Promise<void>((resolve, reject) =>
      unavailableServer.close((error) => error ? reject(error) : resolve()));

    const availableServer = createServer();
    availableServer.listen(0, "127.0.0.1");
    await once(availableServer, "listening");
    const availableAddress = availableServer.address();
    if(!availableAddress || typeof availableAddress === "string") throw new Error("Expected TCP address");

    const collector = new Collector({
      simulatorEnabled: true,
      configs: [
        { name: "unavailable", port: `sim://127.0.0.1:${unavailableAddress.port}`, baudRate: 1000000 },
        { name: "available", port: `sim://127.0.0.1:${availableAddress.port}`, baudRate: 1000000 },
      ],
    });
    const deviceError = vi.fn();
    const status = vi.fn();
    collector.on("deviceError", deviceError);
    collector.on("status", status);
    const availableConnection = once(availableServer, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await availableConnection;
      expect(deviceError).toHaveBeenCalledWith(expect.objectContaining({ device: "unavailable" }));
      await vi.waitFor(() => expect(collector.snapshot()[1].status).toBe("connected"));
      expect(status).toHaveBeenCalledWith(expect.objectContaining({ device: "unavailable", status: "error" }));
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) =>
        availableServer.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("sets the board clock on every open and can sync connected clocks", async () =>
  {
    const expectUtcClock = (data: Buffer): void => {
      const fields = data.toString().trim().split(";");
      expect(fields).toHaveLength(7);
      expect(fields[0]).toBe("ts");
      const [year, month, day, hour, minute, second] = fields.slice(1).map(Number);
      expect(Math.abs(Date.now() - Date.UTC(year, month - 1, day, hour, minute, second))).toBeLessThan(10000);
    };
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true,
      clockSyncOnConnect: true,
      discoveryIntervalMs: 60000,
      configs: [{
        name: "board", boardType: "plant",
        port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000,
      }],
    });
    const connection = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      [peer] = await connection;
      const [connectedClock] = await once(peer, "data");
      expectUtcClock(connectedClock);

      const dailyClock = once(peer, "data");
      await collector.syncClocks();
      const [daily] = await dailyClock;
      expectUtcClock(daily);

      const reconnectClock = new Promise<Buffer>((resolve) => {
        server.once("connection", (socket) => {
          peer = socket;
          socket.once("data", (data) => resolve(data));
        });
      });
      peer.destroy();
      await vi.waitFor(() => expect(collector.snapshot()[0].status).toBe("disconnected"));
      await collector.sync();
      const reconnected = await reconnectClock;
      expectUtcClock(reconnected);
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reconciles registry changes while retaining state when the Controller/API is unavailable", async () =>
  {
    const servers = [createServer(), createServer()];
    for(const server of servers)
    {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const ports = servers.map((server) => {
      const address = server.address();
      if(!address || typeof address === "string") throw new Error("Expected TCP address");
      return address.port;
    });
    let registry: SerialDeviceConfig[] = [];
    let registryUnavailable = false;
    const registryError = vi.fn();
    const collector = new Collector({
      simulatorEnabled: true,
      discoveryIntervalMs: 60000,
      loadConfigs: async () => {
        if(registryUnavailable) throw new Error("Controller/API unavailable");
        return registry;
      },
    });
    collector.on("deviceError", registryError);
    let firstPeer: Socket | undefined;
    let secondPeer: Socket | undefined;
    try
    {
      await collector.start();
      const originalConfig: SerialDeviceConfig = {
        name: "board", boardId: "board-id", boardType: "plant",
        port: `sim://127.0.0.1:${ports[0]}`, baudRate: 1000000, enabled: true,
      };
      registry = [originalConfig];
      const firstConnection = once(servers[0], "connection");
      await collector.sync();
      [firstPeer] = await firstConnection;
      await vi.waitFor(() => expect(collector.snapshot()[0].status).toBe("connected"));

      registryUnavailable = true;
      await collector.sync();
      expect(registryError).toHaveBeenCalledWith(expect.objectContaining({
        device: "board-registry", error: expect.objectContaining({ message: "Controller/API unavailable" }),
      }));
      expect(collector.snapshot()[0].status).toBe("connected");

      registryUnavailable = false;
      const changedConfig: SerialDeviceConfig = {
        ...originalConfig, port: `sim://127.0.0.1:${ports[1]}`, baudRate: 115200,
      };
      registry = [changedConfig];
      const firstClosed = once(firstPeer, "close");
      const secondConnection = once(servers[1], "connection");
      await collector.sync();
      await firstClosed;
      [secondPeer] = await secondConnection;
      await vi.waitFor(() => expect(collector.snapshot()[0]).toMatchObject({
        path: `sim://127.0.0.1:${ports[1]}`, status: "connected",
      }));

      registry = [{ ...changedConfig, enabled: false }];
      const secondClosed = once(secondPeer, "close");
      await collector.sync();
      await secondClosed;
      expect(collector.snapshot()[0].status).toBe("disconnected");
      await expect(collector.send("board", "sp;1")).rejects.toThrow("disabled in board registry");
      await expect(collector.test("board", "sp;1")).rejects.toMatchObject({ code: "unavailable" });
      await expect(collector.command("board", "sp;1")).rejects.toMatchObject({ code: "unavailable" });

      registry = [];
      await collector.sync();
      expect(collector.snapshot()).toEqual([]);
    }
    finally
    {
      await collector.stop();
      firstPeer?.destroy();
      secondPeer?.destroy();
      await Promise.all(servers.map((server) =>
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
    }
  });

  it("does not apply queued maintenance to a replacement board with the same name", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const config: SerialDeviceConfig = { name: "board", boardId: "7", boardType: "plant",
      port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 };
    let registry = [config];
    let release: (() => void) | undefined;
    let waiting: (() => void) | undefined;
    const entered = new Promise<void>((resolve) => { waiting = resolve; });
    let pause = false;
    const collector = new Collector({ simulatorEnabled: true, discoveryIntervalMs: 60000,
      loadConfigs: async () => {
        if(pause)
        {
          waiting?.();
          await new Promise<void>((resolve) => { release = resolve; });
        }
        return registry;
      } });
    const peers: Socket[] = [];
    server.on("connection", (peer) => peers.push(peer));
    try
    {
      await collector.start();
      await vi.waitFor(() => expect(collector.snapshot()[0]?.status).toBe("connected"));
      pause = true;
      const syncing = collector.sync();
      await entered;
      const maintenance = collector.maintenance("board", true, "7");
      const rejected = expect(maintenance).rejects.toThrow("identity");
      registry = [{ ...config, boardId: "8" }];
      release?.();
      await syncing;
      await rejected;
      expect(collector.snapshot()[0]).toMatchObject({ boardId: "8", status: "connected", maintenanceDisabled: false });
    }
    finally
    {
      await collector.stop();
      for(const peer of peers) peer.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("starts from persisted maintenance state and resumes when the registry clears it", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const persistedConfig: SerialDeviceConfig = {
      name: "board", boardId: "board-id", boardType: "plant",
      port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000,
      enabled: true, maintenanceDisabled: true,
    };
    let registry: SerialDeviceConfig[] = [persistedConfig];
    const collector = new Collector({
      simulatorEnabled: true,
      discoveryIntervalMs: 60000,
      loadConfigs: async () => registry,
    });
    const connection = once(server, "connection");
    let peer: Socket | undefined;
    try
    {
      await collector.start();
      expect(collector.snapshot()[0]).toMatchObject({
        status: "disconnected", maintenanceDisabled: true,
      });

      registry = [{ ...persistedConfig, maintenanceDisabled: false }];
      await collector.sync();
      [peer] = await connection;
      await vi.waitFor(() => expect(collector.snapshot()[0]).toMatchObject({
        status: "connected", maintenanceDisabled: false,
      }));
    }
    finally
    {
      await collector.stop();
      peer?.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("requires explicit development or test configuration", () =>
  {
    expect(simulatorEnabledFromEnv({})).toBe(false);
    expect(simulatorEnabledFromEnv({ SIMULATOR_ENABLED: "1", NODE_ENV: "test" })).toBe(true);
    expect(() => simulatorEnabledFromEnv({ SIMULATOR_ENABLED: "1", NODE_ENV: "production" })).toThrow();
    expect(() => simulatorEnabledFromEnv({ SIMULATOR_ENABLED: "1" })).toThrow();
    expect(() => simulatorEnabledFromEnv({ SIMULATOR_ENABLED: "yes", NODE_ENV: "test" })).toThrow();
  });

  it("retains errors for distinct sources across normal readings and reconnects", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true,
      configs: [{ name: "plant-board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const peers: Socket[] = [];
    const connected = once(server, "connection");
    try
    {
      await collector.start();
      const [first] = await connected;
      peers.push(first);
      first.write("P007;1\nP007;2\npm;1;225;0;42\n");
      await vi.waitFor(() => {
        const snapshot = collector.snapshot()[0];
        expect(snapshot.errors).toHaveLength(2);
        expect(snapshot.readings.some((record) => record.message.kind === "plantMoisture")).toBe(true);
      });
      first.write("P008;1\n");
      await vi.waitFor(() => {
        const errors = collector.snapshot()[0].errors.map((record) => record.message);
        expect(errors).toEqual(expect.arrayContaining([
          expect.objectContaining({ code: "P007", plant: 1 }),
          expect.objectContaining({ code: "P008", plant: 1 }),
          expect.objectContaining({ code: "P007", plant: 2 }),
        ]));
        expect(errors).toHaveLength(3);
      });
      first.destroy();
      await vi.waitFor(() => expect(collector.snapshot()[0].status).toBe("disconnected"));
      expect(collector.snapshot()[0].readings).toEqual([]);
      expect(collector.snapshot()[0].errors).toHaveLength(3);
      const reconnected = once(server, "connection");
      await collector.sync();
      const [second] = await reconnected;
      peers.push(second);
      second.write("pm;1;225;0;43\n");
      await vi.waitFor(() => expect(collector.snapshot()[0].readings).toHaveLength(1));
      expect(collector.snapshot()[0].errors).toHaveLength(3);
    }
    finally
    {
      await collector.stop();
      for(const peer of peers) peer.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("closes and suppresses a maintenance-disabled board until resumed", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const collector = new Collector({
      simulatorEnabled: true,
      configs: [{ name: "board", boardId: "7", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
    });
    const peers: Socket[] = [];
    const connected = once(server, "connection");
    try
    {
      await collector.start();
      const [first] = await connected;
      peers.push(first);
      first.write("P007;1\npm;1;225;0;42\n");
      await vi.waitFor(() => {
        expect(collector.snapshot()[0].readings).toHaveLength(1);
        expect(collector.snapshot()[0].errors).toHaveLength(1);
      });
      await expect(collector.maintenance("board", true, "8")).rejects.toThrow("identity");
      expect(collector.snapshot()[0].status).toBe("connected");
      const closed = once(first, "close");
      const disabling = collector.setMaintenance("board", true);
      await expect(collector.send("board", "sp;1")).rejects.toThrow("maintenance");
      await disabling;
      await closed;
      expect(collector.snapshot()[0]).toMatchObject({
        status: "disconnected", maintenanceDisabled: true, wasConnected: true, readings: [],
        errors: [expect.objectContaining({ kind: "error" })],
      });
      await collector.sync();
      expect(collector.snapshot()[0].status).toBe("disconnected");
      const superseded = collector.setMaintenance("board", false);
      const rejected = expect(superseded).rejects.toThrow("superseded");
      await collector.setMaintenance("board", true);
      await rejected;
      expect(collector.snapshot()[0].maintenanceDisabled).toBe(true);
      const reconnected = once(server, "connection");
      await collector.setMaintenance("board", false);
      const [second] = await reconnected;
      peers.push(second);
      expect(collector.snapshot()[0]).toMatchObject({
        status: "connected", maintenanceDisabled: false, readings: [],
      });
      await expect(collector.setMaintenance("missing", true)).rejects.toThrow("Unknown device");
    }
    finally
    {
      await collector.stop();
      for(const peer of peers) peer.destroy();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("keeps other boards operating while one is disabled", async () =>
  {
    const servers = [createServer(), createServer()];
    for(const server of servers)
    {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
    }
    const ports = servers.map((server) => {
      const address = server.address();
      if(!address || typeof address === "string") throw new Error("Expected TCP address");
      return address.port;
    });
    const connections = servers.map((server) => once(server, "connection"));
    const collector = new Collector({
      simulatorEnabled: true,
      configs: ports.map((port, index) => ({
        name: `board-${index}`, boardType: "plant", port: `sim://127.0.0.1:${port}`, baudRate: 1000000,
      })),
    });
    const peers: Socket[] = [];
    try
    {
      await collector.start();
      for(const connection of connections) peers.push((await connection)[0]);
      await collector.setMaintenance("board-0", true);
      const received = once(peers[1], "data");
      await collector.send("board-1", "sp;1");
      expect((await received)[0].toString()).toBe("sp;1\n");
      expect(collector.snapshot().map((board) => board.maintenanceDisabled)).toEqual([true, false]);
    }
    finally
    {
      await collector.stop();
      for(const peer of peers) peer.destroy();
      await Promise.all(servers.map((server) =>
        new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()))));
    }
  });

  it("rejects disabled, production, and non-loopback transports before connecting", async () =>
  {
    const board = (port: string, enabled: boolean) => new SerialDevice({ name: "test", port, baudRate: 1000000 }, enabled);
    await expect(board("sim://127.0.0.1:1234", false).open()).rejects.toThrow("disabled");
    await expect(board("sim://192.0.2.1:1234", true).open()).rejects.toThrow("loopback");
    await expect(board("sim://127.0.0.1:0", true).open()).rejects.toThrow("valid port");
    vi.stubEnv("NODE_ENV", "production");
    await expect(board("sim://127.0.0.1:1234", true).open()).rejects.toThrow("disabled");
  });
});
