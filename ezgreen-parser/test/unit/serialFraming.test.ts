import { describe, expect, it, vi } from "vitest";

const serial = vi.hoisted(() => ({ ports: [] as Array<{ push(chunk: Buffer): boolean }> }));

vi.mock("serialport", async () =>
{
  const { PassThrough } = await import("node:stream");
  const { ReadlineParser } = await vi.importActual<typeof import("serialport")>("serialport");

  class SerialPort extends PassThrough
  {
    isOpen = false;
    static async list() { return [{ path: "test-port" }]; }
    constructor()
    {
      super();
      serial.ports.push(this);
    }
    open(callback: (error: Error | null) => void) { this.isOpen = true; callback(null); }
    close(callback: (error: Error | null) => void) { this.isOpen = false; this.emit("close"); callback(null); }
  }

  return { SerialPort, ReadlineParser };
});

import { Collector } from "../../src/collector.js";
import type { UnparsedRecord } from "../../src/sinks/sink.js";

describe("serial line framing", () =>
{
  it("assembles split lines and reports the completing chunk for each unparsed line", async () =>
  {
    const collector = new Collector({ configs: [{ name: "board", port: "test-port", baudRate: 1000000 }] });
    const records: UnparsedRecord[] = [];
    collector.on("unparsed", (record) => records.push(record));
    await collector.start();
    try
    {
      const lastChunk = Buffer.from("ird;\0\r\nbad;\x07\n");
      serial.ports.at(-1)!.push(Buffer.from("we"));
      serial.ports.at(-1)!.push(lastChunk);
      await vi.waitFor(() => expect(records).toHaveLength(2));
      expect(records.map((record) => record.line)).toEqual(["weird;\0\r", "bad;\x07"]);
      expect(records.map((record) => record.chunkBytes)).toEqual([lastChunk.length, lastChunk.length]);
      expect(records.every((record) => record.device === "board" && record.path === "test-port" && record.gapMs >= 0)).toBe(true);
    }
    finally
    {
      await collector.stop();
    }
  });

  it("emits repeated readings for storage to decide whether they changed", async () =>
  {
    const collector = new Collector({ configs: [{ name: "board", port: "test-port", baudRate: 1000000 }] });
    const reading = vi.fn();
    collector.on("reading", reading);
    await collector.start();
    try
    {
      serial.ports.at(-1)!.push(Buffer.from("gw;1;700;1\ngw;1;700;2\n"));
      await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(2));
    }
    finally
    {
      await collector.stop();
    }
  });

  it("uses the configured board type when parsing ambiguous replies", async () =>
  {
    const collector = new Collector({ configs: [{ name: "board", boardType: "plant", port: "test-port", baudRate: 1000000 }] });
    const reading = vi.fn();
    collector.on("reading", reading);
    await collector.start();
    try
    {
      serial.ports.at(-1)!.push(Buffer.from("dl;1;2;3;4;120;310\n"));
      await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
      expect(reading.mock.calls[0][0].message).toMatchObject({
        kind: "deviceInfo", device: "waterLevelSensor", fields: [2, 3, 4, 1.2, 3.1],
      });
    }
    finally
    {
      await collector.stop();
    }
  });

  it("emits receipt acknowledgements without caching them as readings", async () =>
  {
    const collector = new Collector({ configs: [{ name: "board", port: "test-port", baudRate: 1000000 }] });
    const reading = vi.fn();
    const unparsed = vi.fn();
    collector.on("reading", reading);
    collector.on("unparsed", unparsed);
    await collector.start();
    try
    {
      serial.ports.at(-1)!.push(Buffer.from("ok\nready\ndfcfg\ncfgok\n"));
      await vi.waitFor(() => expect(reading).toHaveBeenCalledTimes(4));
      expect(reading.mock.calls.map(([record]) => record.message.kind)).toEqual([
        "acknowledged", "configurationRequested", "defaultConfiguration", "configurationComplete",
      ]);
      expect(unparsed).not.toHaveBeenCalled();
      expect(collector.snapshot()[0].readings.map((record) => record.message.kind)).toEqual(["configurationComplete"]);
    }
    finally
    {
      await collector.stop();
    }
  });
});
