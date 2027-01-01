import { once } from "node:events";
import { createConnection, type Socket } from "node:net";
import { createInterface, type Interface } from "node:readline";
import { describe, expect, it, vi } from "vitest";
import { parseMessage } from "../../src/serial/serialProtocol.js";
import { Simulator } from "../../src/simulator/simulator.js";

describe("board simulator", () =>
{
  it.each([
    ["plant", "o", "f"],
    ["environment", "1", "0"],
  ] as const)("tracks direct %s actuator commands through the control API", async (type, on, off) =>
  {
    const simulator = new Simulator([{ name: type, type, port: 0 }, { name: "window", type: "window", port: 0 }], 0, 100000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    let reconnected: Socket | undefined;
    try
    {
      await once(socket, "connect");
      socket.write(`ca;1;2;3;${on}\nca;1;2;4;${on}\nca;1;2;3;${off}\n`);
      await vi.waitFor(() => expect(lines).toEqual(["ready", "ok", "ok", "ok"]));
      const url = `http://127.0.0.1:${simulator.port}/boards/${type}/actuators`;
      const response = await fetch(url);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual([
        { serialBus: 1, board: 2, relay: 3, enabled: false },
        { serialBus: 1, board: 2, relay: 4, enabled: true },
      ]);
      const wrongState = type === "plant" ? "1" : "o";
      socket.write(`ca;1;2;3;${wrongState}\n`);
      await vi.waitFor(() => expect(lines.at(-1)).toBe(`U101;ca;1;2;3;${wrongState}`));
      expect(await (await fetch(url)).json()).toEqual([
        { serialBus: 1, board: 2, relay: 3, enabled: false },
        { serialBus: 1, board: 2, relay: 4, enabled: true },
      ]);
      expect((await fetch(`http://127.0.0.1:${simulator.port}/boards/window/actuators`)).status).toBe(409);
      const closed = once(socket, "close");
      socket.destroy();
      await closed;
      reconnected = createConnection(simulator.boards[0].port, "127.0.0.1");
      await once(reconnected, "connect");
      await vi.waitFor(async () => expect(await (await fetch(url)).json()).toEqual([]));
    }
    finally
    {
      reader.close();
      socket.destroy();
      reconnected?.destroy();
      await simulator.stop();
    }
  });

  it("uses the UTC clock command for simulated reading timestamps", async () =>
  {
    vi.stubEnv("TZ", "America/Los_Angeles");
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      const before = Date.now();
      socket.write("ts;2026;6;15;23;59;50\naz;4\ncH;4;1\n");
      await vi.waitFor(() => expect(lines).toHaveLength(5));
      const reading = parseMessage(lines[4], "environment");
      expect(reading).toMatchObject({ kind: "zoneHeat", zone: 4, stage: 1 });
      if(reading.kind !== "zoneHeat") throw new Error("Missing heater reading");
      expect(reading.timestamp).toBeGreaterThanOrEqual(Date.parse("2026-06-15T23:59:50Z") / 1000);
      expect(reading.timestamp).toBeLessThanOrEqual(Date.parse("2026-06-15T23:59:50Z") / 1000 +
        Math.ceil((Date.now() - before) / 1000));
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
      vi.unstubAllEnvs();
    }
  });

  it("only reports manual environmental control for existing zones", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("cC;4;1\ncH;4;2\ncM;4;1\naz;4\ncC;4;1\ncH;4;2\ncM;4;0\n");
      await vi.waitFor(() => expect(lines).toHaveLength(11));
      expect(lines.slice(0, 5)).toEqual(["ready", "E001;4", "E001;4", "E001;4", "ok"]);
      expect(lines[5]).toBe("ok");
      expect(lines[6]).toMatch(/^zF;4;on;\d+$/);
      expect(lines[7]).toBe("ok");
      expect(lines[8]).toMatch(/^zT;4;2;\d+$/);
      expect(lines[9]).toBe("ok");
      expect(lines[10]).toMatch(/^zH;4;off;\d+$/);
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });

  it("retains environmental zone settings and rejects invalid temperature ranges", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    let reconnected: Socket | undefined;
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("sM;2;55;60\naz;2\nsC;2;80;75;78;73\nsH;2;65;70;60;65;2;30\n" +
        "sM;2;55;60\nsD;2;150\nzl;2;1000\nzt;2;2000\nsC;2;70;75;78;73\nsH;2;75;70;60;65;2;30\n");
      await vi.waitFor(() => expect(lines).toHaveLength(11));
      expect(lines).toEqual(["ready", "E001;2", "ok", "ok", "ok", "ok", "ok", "ok", "ok", "E023;2", "E022;2"]);
      const state = simulator.boards[0].environmentZoneSettings();
      expect(state).toEqual([
        { zone: 2, type: "cooling", values: [80, 75, 78, 73] },
        { zone: 2, type: "heating", values: [65, 70, 60, 65, 2, 30] },
        { zone: 2, type: "humidity", values: [55, 60] },
        { zone: 2, type: "lightThreshold", values: [150] },
        { zone: 2, type: "lightInterval", values: [1000] },
        { zone: 2, type: "climateInterval", values: [2000] },
      ]);
      state[0].values[0] = 0;
      expect(simulator.boards[0].environmentZoneSettings()[0].values[0]).toBe(80);
      socket.write("sM;2;65;70\n");
      await vi.waitFor(() => expect(lines).toHaveLength(12));
      expect(simulator.boards[0].environmentZoneSettings()[2].values).toEqual([65, 70]);
      socket.write("az;2\n");
      await vi.waitFor(() => expect(lines).toHaveLength(13));
      expect(lines[12]).toBe("E003;2");
      expect(simulator.boards[0].environmentZoneSettings()[2].values).toEqual([65, 70]);
      socket.write("az;3\nsD;3;200\nrd;z;2\n");
      await vi.waitFor(() => expect(lines).toHaveLength(16));
      expect(lines.slice(-3)).toEqual(["ok", "ok", "ok"]);
      expect(simulator.boards[0].environmentZoneSettings()).toEqual([
        { zone: 3, type: "lightThreshold", values: [200] },
      ]);
      const closed = once(socket, "close");
      socket.destroy();
      await closed;
      reconnected = createConnection(simulator.boards[0].port, "127.0.0.1");
      await once(reconnected, "connect");
      await vi.waitFor(() => expect(simulator.boards[0].environmentZoneSettings()).toEqual([]));
    }
    finally
    {
      reader.close();
      socket.destroy();
      reconnected?.destroy();
      await simulator.stop();
    }
  });

  it("retains environmental automatic-control settings and rejects unknown zones", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("ec;1;1\naz;1\nec;1;1\neh;1;0\neH;1;1\neL;1;0\n");
      await vi.waitFor(() => expect(lines).toHaveLength(7));
      expect(lines).toEqual(["ready", "E001;1", "ok", "ok", "ok", "ok", "ok"]);
      expect(simulator.boards[0].environmentAutomaticControls()).toEqual([
        { zone: 1, type: "cooling", enabled: true },
        { zone: 1, type: "heating", enabled: false },
        { zone: 1, type: "humidity", enabled: true },
        { zone: 1, type: "lighting", enabled: false },
      ]);
      socket.write("eh;1;1\n");
      await vi.waitFor(() => expect(lines).toHaveLength(8));
      expect(simulator.boards[0].environmentAutomaticControls()[1].enabled).toBe(true);
      socket.write("rd;z;1\n");
      await vi.waitFor(() => expect(lines).toHaveLength(9));
      expect(simulator.boards[0].environmentAutomaticControls()).toEqual([]);
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });

  it("retains environmental schedules per zone and clears them when zones are removed", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 100000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    let reconnected: Socket | undefined;
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("Tt;1;6;15;20;30\naz;1\naz;2\nTt;1;6;15;20;30\nHt;1;7;0;19;0\nsL;2;8;5;21;45\n");
      await vi.waitFor(() => expect(lines).toHaveLength(7));
      expect(lines).toEqual(["ready", "E001;1", "ok", "ok", "ok", "ok", "ok"]);
      expect(simulator.boards[0].environmentSchedules()).toEqual([
        { zone: 1, type: "temperature", startHour: 6, startMinute: 15, endHour: 20, endMinute: 30 },
        { zone: 1, type: "humidity", startHour: 7, startMinute: 0, endHour: 19, endMinute: 0 },
        { zone: 2, type: "light", startHour: 8, startMinute: 5, endHour: 21, endMinute: 45 },
      ]);
      socket.write("Tt;1;9;10;18;20\n");
      await vi.waitFor(() => expect(lines).toHaveLength(8));
      expect(simulator.boards[0].environmentSchedules()[0]).toEqual({
        zone: 1, type: "temperature", startHour: 9, startMinute: 10, endHour: 18, endMinute: 20,
      });
      socket.write("rd;z;1\n");
      await vi.waitFor(() => expect(lines).toHaveLength(9));
      expect(simulator.boards[0].environmentSchedules()).toEqual([
        { zone: 2, type: "light", startHour: 8, startMinute: 5, endHour: 21, endMinute: 45 },
      ]);
      const closed = once(socket, "close");
      socket.destroy();
      await closed;
      reconnected = createConnection(simulator.boards[0].port, "127.0.0.1");
      await once(reconnected, "connect");
      await vi.waitFor(() => expect(simulator.boards[0].environmentSchedules()).toEqual([]));
    }
    finally
    {
      reader.close();
      socket.destroy();
      reconnected?.destroy();
      await simulator.stop();
    }
  });

  it("requests configuration and acknowledges successful commands before their responses", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 100000);
    await simulator.start();
    const sockets: Socket[] = [];
    const readers: Interface[] = [];
    const connect = async () =>
    {
      const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
      const lines: string[] = [];
      const reader = createInterface({ input: socket });
      sockets.push(socket);
      readers.push(reader);
      reader.on("line", (line) => lines.push(line));
      await once(socket, "connect");
      await vi.waitFor(() => expect(lines).toEqual(["ready"]));
      return { socket, lines };
    };

    try
    {
      const first = await connect();
      first.socket.write("ap;1;1;1;1;1.2;3.1;40;70\nsp;1\nap;1;1;1;1;1.2;3.1;40;70\ninvalid\ndn\n");
      await vi.waitFor(() => expect(first.lines).toHaveLength(8));
      expect(first.lines).toEqual([
        "ready", "ok", "ok", expect.stringMatching(/^pm;1;225;0;\d+$/),
        "P012;1", "U101;invalid", "ok", "cfgok",
      ]);

      const closed = once(first.socket, "close");
      first.socket.destroy();
      await closed;
      const second = await connect();
      second.socket.write("sp;1\n");
      await vi.waitFor(() => expect(second.lines).toEqual(["ready", "P001;1"]));
      second.socket.write("ap;1;1;1;1;1.2;3.1;40;70\nsp;1\n");
      await vi.waitFor(() => expect(second.lines).toHaveLength(5));
      expect(second.lines.slice(2)).toEqual(["ok", "ok", expect.stringMatching(/^pm;1;225;0;\d+$/)]);
    }
    finally
    {
      for(const reader of readers) reader.close();
      for(const socket of sockets) socket.destroy();
      await simulator.stop();
    }
  });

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
      const historyUrl = `http://127.0.0.1:${simulator.port}/boards/plant/commands`;
      const history = await (await fetch(historyUrl)).json();
      expect(history).toEqual({ commands: [
        { connection: 1, line: "ap;1;1;1;1;1.2;3.1;40;70" }, { connection: 1, line: "dn" },
        { connection: 2, line: "ap;1;1;1;1;1.2;3.1;40;70" }, { connection: 2, line: "dn" },
      ], dropped: 0 });
      expect((await fetch(`http://127.0.0.1:${simulator.port}/boards/missing/commands`)).status).toBe(404);
      second.socket.write("sp;1\n".repeat(1024));
      await vi.waitFor(async () => {
        const capped = await (await fetch(historyUrl)).json();
        expect(capped.dropped).toBe(4);
        expect(capped.commands).toHaveLength(1024);
        expect(capped.commands.every((command: { connection: number; line: string }) =>
          command.connection === 2 && command.line === "sp;1")).toBe(true);
      });
    }
    finally
    {
      for(const reader of readers) reader.close();
      for(const socket of sockets) socket.destroy();
      await simulator.stop();
    }
  }, 10000);

  it("accepts plant initialization settings and retains watering assignments on sensor updates", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 1000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("re;1;2;8\npt;60\naW;4;1;2;5\nap;1;1;1;1;1.2;3.1;40;70\n" +
        "pe;1;1\npv;1;10;20;2;3;42\nup;1;p;1;1;2;1.4;3.3;45;75\ndn\n");
      await vi.waitFor(() => expect(lines).toContain("cfgok"));
      expect(lines.some((line) => line.startsWith("U101;"))).toBe(false);
      const state = simulator.boards[0].plantConfiguration();
      expect(state).toEqual({ intervalSeconds: 60, expanders: [{ serialBus: 1, board: 2, count: 8 }],
        plants: [{ number: 1, watering: true, valve: { potSize: 10, plantType: 20, board: 2, relay: 3, actuatorId: 42 } }] });
      if(state.plants[0].valve) state.plants[0].valve.actuatorId = 99;
      expect(simulator.boards[0].plantConfiguration().plants[0].valve?.actuatorId).toBe(42);
      socket.write("pe;3;0\npv;2;1;1;1;1;4\npv;1;1;1;1;1;9\n");
      await vi.waitFor(() => expect(lines).toEqual(expect.arrayContaining(["P001;3", "P018;2"])));
      await vi.waitFor(() => expect(simulator.boards[0].plantConfiguration().plants[0].valve?.actuatorId).toBe(9));
      expect(lines).not.toContain("P003;9");
      socket.write("up;1;v;8;7;6;5\n");
      await vi.waitFor(() => expect(simulator.boards[0].plantConfiguration().plants[0].valve)
        .toEqual({ potSize: 8, plantType: 7, board: 6, relay: 5, actuatorId: 9 }));
      socket.write("rd;v;9\n");
      await vi.waitFor(() => expect(simulator.boards[0].plantConfiguration().plants[0].valve).toBeNull());
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });

  it("stores window configuration and rejects invalid open and close temperatures", async () =>
  {
    const simulator = new Simulator([{ name: "window", type: "window", port: 0 }], 0, 1000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("am;f;o;1\nst;f;80;70\nst;s;90.5;68.5\nsz;3\nst;f;70;70\nst;f;69;70\nsa\n");
      await vi.waitFor(() => {
        expect(lines.some((line) => line.startsWith("wc;1;0;0;0;0;0"))).toBe(true);
        expect(lines.filter((line) => line === "W001")).toHaveLength(2);
      });
      expect(lines.slice(0, 9)).toEqual([
        "ready", "ok", "ok", "ok", "ok", "W001", "W001", "ok",
        "wc;1;0;0;0;0;0",
      ]);
      expect(lines.some((line) => line.startsWith("U101;"))).toBe(false);
      const state = simulator.boards[0].windowConfiguration();
      expect(state).toEqual({ zone: 3, temperatures: { f: { open: 80, close: 70 }, s: { open: 90.5, close: 68.5 } } });
      state.temperatures.f.open = 0;
      expect(simulator.boards[0].windowConfiguration().temperatures.f.open).toBe(80);
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });

  it("clears automatic window configuration on reconnect without moving the window", async () =>
  {
    const simulator = new Simulator([{ name: "window", type: "window", port: 0 }], 0, 25);
    await simulator.start();
    const first = createConnection(simulator.boards[0].port, "127.0.0.1");
    const firstReader = createInterface({ input: first });
    const firstLines: string[] = [];
    firstReader.on("line", (line) => firstLines.push(line));
    let second: Socket | undefined;
    let secondReader: Interface | undefined;
    try
    {
      await once(first, "connect");
      first.write("am;f;o;1\nst;f;80;70\nsz;3\ncw;f;o\nsa\n");
      await vi.waitFor(() => {
        expect(firstLines.some((line) => line.startsWith("wc;1;0;0;0;0;0"))).toBe(true);
        expect(firstLines.some((line) => line.startsWith("wc;f;o;"))).toBe(true);
      });
      const closed = once(first, "close");
      simulator.boards[0].disconnect();
      await closed;
      second = createConnection(simulator.boards[0].port, "127.0.0.1");
      const secondLines: string[] = [];
      secondReader = createInterface({ input: second });
      secondReader.on("line", (line) => secondLines.push(line));
      await once(second, "connect");
      second.write("sa\n");
      await vi.waitFor(() => {
        expect(secondLines.some((line) => line.startsWith("wc;0;0;0;0;0;0"))).toBe(true);
        expect(secondLines.some((line) => line.startsWith("wc;f;o;"))).toBe(true);
      });
      expect(simulator.boards[0].windowConfiguration()).toEqual({ zone: null, temperatures: {} });
    }
    finally
    {
      firstReader.close();
      first.destroy();
      secondReader?.close();
      second?.destroy();
      await simulator.stop();
    }
  });

  it("reports current plant and sensor configuration, including updates and missing plants", async () =>
  {
    const simulator = new Simulator([{ name: "plant", type: "plant", port: 0 }], 0, 1000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("ap;3;1;2;4;1.25;3.5;40;75\nap;3;1;2;4;1.25;3.5;40;75\naW;7;1;2;3\naW;7;1;2;3\naw;6;1;2;4;1.2;3.4\naw;6;1;2;4;1.2;3.4\nup;3;w;7\ndi;V;3\ncs;m;1;2;4;3\ncs;w;1;2;4;6\ndi;W;7\ndi;p;3\ndi;s;3\n");
      await vi.waitFor(() => {
        expect(lines).toContain("P012;3");
        expect(lines).toContain("P016;7");
        expect(lines).toContain("P014;6");
        expect(lines).toContain("cs;225;3");
        expect(lines).toContain("cs;725;6");
        expect(lines).toContain("dW;7;1;2;3");
        expect(lines).toContain("dw;3;7");
        expect(lines).toContain("dp;3;4000;7500");
        expect(lines).toContain("ds;3;1;2;4;125;350");
      });
      socket.write("up;3;p;2;3;5;1.1;3.2;45;70\nup;3;w;8\ndi;V;3\ndi;p;3\ndi;s;3\nrd;p;3\nup;3;w;7\ndi;p;3\ndi;s;3\nrd;W;7\ndi;W;7\nrd;w;6\nrd;w;6\n");
      await vi.waitFor(() => {
        expect(lines).toContain("dp;3;4500;7000");
        expect(lines).toContain("ds;3;2;3;5;110;320");
        expect(lines).toContain("P001;3");
        expect(lines).toContain("P005;3");
        expect(lines).toContain("P003;7");
        expect(lines).toContain("P003;8");
        expect(lines).toContain("P017;3");
        expect(lines.filter((line) => line === "dw;3;7")).toHaveLength(2);
        expect(lines).toContain("P002;6");
      });
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });

  it("reports configured environmental equipment and errors for missing or duplicate devices", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 1000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("aF;1;2;3;4;5\naH;2;2;3;4;6\naL;3;2;3;4;7\naT;4;2;2;3;4;8;3;4;9\naF;1;2;3;4;5\ndi;F;1\ndi;H;2\ndi;L;3\ndi;T;4\n");
      await vi.waitFor(() => {
        expect(lines).toContain("E006;1");
        expect(lines).toContain("dF;1;3;4;5;2");
        expect(lines).toContain("dH;2;3;4;6;2");
        expect(lines).toContain("dL;3;3;4;7;2");
        expect(lines).toContain("dT;4;2;2;3;4;8;3;4;9");
      });
      socket.write("rd;F;1\ndi;F;1\nrd;T;4\ndi;T;4\n");
      await vi.waitFor(() => {
        expect(lines).toContain("E004;1");
        expect(lines).toContain("E007;4");
      });
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });

  it("reports environmental zone configuration with dZ", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 1000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    try
    {
      await once(socket, "connect");
      socket.write("az;2\nsL;2;6;15;20;45\nTt;2;7;20;19;30\nHt;2;8;10;18;40\nsD;2;250.5\n" +
        "sC;2;80;75;78;73\nsH;2;65;70;60;65;2.5;120\nsM;2;55;60\nec;2;1\neh;2;1\neH;2;1\neL;2;1\n" +
        "aT;4;2;2;3;4;8;3;4;9\ndi;z;2\n");
      await vi.waitFor(() => {
        const reply = lines.find((line) => line.startsWith("dZ;2;"));
        expect(reply).toBeDefined();
        expect(parseMessage(reply!, "environment")).toMatchObject({ kind: "deviceInfo", device: "zone", id: 2 });
      });
      const reply = lines.find((line) => line.startsWith("dZ;2;"))!;
      expect(reply.split(";")).toHaveLength(32);
      expect(reply).toContain(";25050;");
      socket.write("di;z;99\n");
      await vi.waitFor(() => expect(lines).toContain("E001;99"));
    }
    finally
    {
      reader.close();
      socket.destroy();
      await simulator.stop();
    }
  });

  it("reports I2C sensor information and DHT22's blank address field", async () =>
  {
    const simulator = new Simulator([{ name: "environment", type: "environment", port: 0 }], 0, 1000);
    await simulator.start();
    const socket = createConnection(simulator.boards[0].port, "127.0.0.1");
    const lines: string[] = [];
    const reader = createInterface({ input: socket });
    reader.on("line", (line) => lines.push(line));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try
    {
      await once(socket, "connect");
      socket.write("ah;1;s;2;3;4;5;4;4\nal;2;2;3;4;6;2;3\nah;3;d;2;3;4;7\nah;1;s;2;3;4;5;4;4\ndi;h;1\ndi;l;2\ndi;h;3\n");
      await vi.waitFor(() => {
        expect(lines).toContain("E015;1");
        expect(lines).toContain("dh;1;s;3;4;5;2;44");
        expect(lines).toContain("dl;2;3;4;6;2;23");
        expect(lines).toContain("dh;3;d;3;4;7;2;");
      });
      expect(parseMessage(lines.find((line) => line.startsWith("dh;"))!, "environment").kind).toBe("deviceInfo");
      expect(parseMessage(lines.find((line) => line.startsWith("dl;"))!, "environment").kind).toBe("deviceInfo");
      socket.write("rd;h;1\nrd;l;2\ndi;h;1\ndi;l;2\n");
      await vi.waitFor(() => {
        expect(lines).toContain("E013;1");
        expect(lines).toContain("E016;2");
      });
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
