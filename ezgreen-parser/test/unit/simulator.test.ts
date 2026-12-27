import { once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { createInterface, type Interface } from "node:readline";
import { describe, expect, it, vi } from "vitest";
import { Simulator } from "../../src/simulator/simulator.js";

describe("board simulator", () =>
{
  it("supports readings, control actions, disconnects, and missing cfgok", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 25);
    await simulator.start();
    const sockets: Socket[] = [];
    const readers: Interface[] = [];
    const connect = async () =>
    {
      const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
      sockets.push(socket);
      const lines: string[] = [];
      const reader = createInterface({ input: socket });
      readers.push(reader);
      reader.on("line", (line) => lines.push(line));
      await once(socket, "connect");
      return { socket, lines };
    };
    const action = (data: object) => fetch(`http://127.0.0.1:${simulator.port}/boards/plant/action`, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(data),
    });

    try
    {
      const first = await connect();
      first.socket.write("ap;1;1;1;1;1.2;3.1;40;70\ndn\n");
      await vi.waitFor(() => {
        expect(first.lines).toContain("cfgok");
        expect(first.lines.some((line) => line.startsWith("pm;1;225;0;"))).toBe(true);
      });
      expect((await action({ action: "send", line: "P007;1" })).status).toBe(200);
      await vi.waitFor(() => expect(first.lines).toContain("P007;1"));
      expect((await action({ action: "silent", enabled: true })).status).toBe(200);
      expect((await action({ action: "send", line: "P007;1" })).status).toBe(409);
      expect((await action({ action: "silent", enabled: false })).status).toBe(200);
      expect((await action({ action: "skipCfgok", enabled: true })).status).toBe(200);
      const closed = once(first.socket, "close");
      expect((await action({ action: "disconnect" })).status).toBe(200);
      await closed;
      const second = await connect();
      second.socket.write("ap;1;1;1;1;1.2;3.1;40;70\ndn\n");
      await vi.waitFor(() => expect(second.lines.some((line) => line.startsWith("pm;1;"))).toBe(true));
      expect(second.lines).not.toContain("cfgok");
    }
    finally
    {
      for(const reader of readers) reader.close();
      for(const socket of sockets) socket.destroy();
      await simulator.stop();
    }
  }, 10000);

  it("reports unsupported commands and serves window automatic state", async () =>
  {
    const simulator = new Simulator([{ name: "window", type: "window", port: 0 }], 0, 1000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try
    {
      await once(socket, "connect");
      socket.write("am;f;o;1\nsa\nst;f;80;70\n");
      await vi.waitFor(() => {
        expect(lines.some((line) => line.startsWith("wc;1;0;0;0;0;0;"))).toBe(true);
        expect(lines).toContain("U101;st;f;80;70");
      });
      expect(warning).toHaveBeenCalled();
    }
    finally
    {
      warning.mockRestore();
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });
});
