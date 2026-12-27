import { once } from "node:events";
import { createServer, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SerialPort } from "serialport";
import { Collector } from "../../src/collector.js";
import { SerialDevice } from "../../src/serial/serialUsb.js";
import { simulatorEnabledFromEnv } from "../../src/serial/simulatorTransport.js";

afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("simulator transport", () =>
{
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
      configs: [{ name: "board", boardType: "plant", port: `sim://127.0.0.1:${address.port}`, baudRate: 1000000 }],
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
