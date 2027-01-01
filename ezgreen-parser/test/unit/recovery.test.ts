import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecoveryJournal } from "../../src/recovery/journal.js";
import { RecoveryQueue } from "../../src/recovery/queue.js";
import { decodeRecoveryEvent, type RecoveryEvent } from "../../src/recovery/record.js";
import { messageKey, parseMessage } from "../../src/serial/serialProtocol.js";
import { ParserControllerClient } from "../../src/controller/client.js";
import { ControllerEventSink } from "../../src/controller/eventSink.js";
import { EventProcessor } from "../../src/notifications/eventProcessor.js";
import { Collector } from "../../src/collector.js";
import { Simulator } from "../../src/simulator/simulator.js";

const directories: string[] = [];

async function directory(): Promise<string>
{
  const path = await mkdtemp(join(tmpdir(), "ezgreen-recovery-test-"));
  directories.push(path);
  return path;
}

function connection(): RecoveryEvent
{
  return { id: randomUUID(), type: "connection", record: {
    device: "board", path: "port", event: "connected", at: new Date("2026-01-02T03:04:05.000Z"),
  } };
}

afterEach(async () => {
  for(const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});

describe("recovery records", () =>
{
  it("round-trips original records and timestamps without changing their serialized form", () =>
  {
    const line = "dl;1;2;3;4;120;310";
    const message = parseMessage(line, "plant");
    const moistureLine = "pm;1;225;0;1";
    const moisture = parseMessage(moistureLine);
    const equipmentLine = "zF;1;on;1";
    const equipment = parseMessage(equipmentLine);
    const at = new Date("2026-01-02T03:04:05.000Z");
    const events: RecoveryEvent[] = [
      { id: randomUUID(), type: "reading", record: {
        device: "board", key: messageKey(message), kind: message.kind, line, message, receivedAt: at,
      } },
      { id: randomUUID(), type: "reading", record: {
        device: "board", key: messageKey(moisture), kind: moisture.kind, line: moistureLine,
        message: moisture, receivedAt: at, plantId: "8", moistureCalibration: { dry: 3, wet: 1 },
      } },
      { id: randomUUID(), type: "reading", record: {
        device: "board", key: messageKey(equipment), kind: equipment.kind, line: equipmentLine,
        message: equipment, receivedAt: at, zoneId: "7",
      } },
      ...["dfcfg", "cfgok"].map((line): RecoveryEvent => {
        const status = parseMessage(line, "environment");
        return { id: randomUUID(), type: "reading", record: {
          device: "board", key: messageKey(status), kind: status.kind, line, message: status, receivedAt: at,
        } };
      }),
      { id: randomUUID(), type: "unparsed", record: {
        device: "board", path: "port", line: "\0broken", reason: "invalid", receivedAt: at, gapMs: 3, chunkBytes: 7,
      } },
      { id: randomUUID(), type: "connection", record: {
        device: "board", path: "port", event: "disconnected", at,
      } },
      { id: randomUUID(), type: "commandOutcome", record: {
        device: "board", boardId: "5", operation: "test", command: "sa",
        outcome: "reply", message: parseMessage("wc;1;1;0;0;0;0", "window"), at,
      } },
      { id: randomUUID(), type: "status", record: {
        device: "board", component: "initialization", state: "failed", message: "Failed", notices: [],
        at: "2026-01-02T03:04:05.000Z",
      } },
      { id: randomUUID(), type: "status", record: {
        device: "board", component: "dailySchedule", state: "updated", message: null, notices: ["Fallback"],
        at: "2026-01-02T03:04:06Z",
        scheduleObservation: { boardId: "5", temperatures: [{ zone: 1, zoneId: "7", dayStart: 380, nightStart: 1240 }],
          generation: "93a4c484-3ec9-4a40-a3bc-756464d473e2",
          currentTemperatures: [{ zone: 1, zoneId: "7", dayStart: 380, nightStart: 1240 }] },
      } },
    ];
    for(const event of events)
    {
      const serialized = JSON.stringify(event);
      const decoded = decodeRecoveryEvent(serialized);
      expect(decoded).toEqual(event);
      expect(JSON.stringify(decoded.record)).toBe(JSON.stringify(event.record));
    }
  });

  it("rejects malformed or failed temperature schedule observations", () =>
  {
    const observation = { boardId: "5", temperatures: [{ zone: 1, zoneId: "7", dayStart: 380, nightStart: 1240 }] };
    const event = { id: randomUUID(), type: "status", record: {
      device: "board", component: "dailySchedule", state: "updated", message: null, notices: [],
      at: "2026-01-02T03:04:05.000Z", scheduleObservation: observation,
    } };
    for(const record of [
      { ...event.record, state: "failed", message: "Failed" },
      { ...event.record, scheduleObservation: { ...observation, boardId: "0" } },
      { ...event.record, boardId: "6" },
      { ...event.record, scheduleObservation: { ...observation, generation: randomUUID() } },
      { ...event.record, scheduleObservation: { ...observation, generation: "invalid",
        currentTemperatures: observation.temperatures } },
      { ...event.record, scheduleObservation: { ...observation, generation: randomUUID(),
        currentTemperatures: [{ ...observation.temperatures[0], nightStart: 1200 }] } },
      { ...event.record, scheduleObservation: { ...observation, temperatures: [
        { ...observation.temperatures[0], dayStart: 1440 },
      ] } },
      { ...event.record, scheduleObservation: { ...observation, temperatures: [
        observation.temperatures[0], observation.temperatures[0],
      ] } },
    ]) expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record }))).toThrow("status");
  });

  it("rejects command outcomes that do not match their operation", () =>
  {
    const event = { id: randomUUID(), type: "commandOutcome", record: {
      device: "board", operation: "test", command: "sa", outcome: "reply",
      message: parseMessage("wc;1;1;0;0;0;0", "window"), at: new Date("2026-01-02T03:04:05.000Z"),
    } };
    for(const record of [
      { ...event.record, outcome: "written" },
      { ...event.record, operation: "write" },
      { ...event.record, message: { kind: "invented" } },
      { ...event.record, command: "sa\nbad" },
    ]) expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record }))).toThrow("command outcome");
  });

  it("rejects malformed or inconsistent initialization and daily status records", () =>
  {
    const event = { id: randomUUID(), type: "status", record: {
      device: "board", component: "initialization", state: "failed", message: "Failed", notices: [],
      at: "2026-01-02T03:04:05.000Z",
    } };
    for(const record of [
      { ...event.record, state: "updated" },
      { ...event.record, message: null },
      { ...event.record, component: "dailySchedule", state: "initialized" },
      { ...event.record, notices: [""] },
      { ...event.record, at: "2026-02-30T00:00:00.000Z" },
    ]) expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record }))).toThrow("status");
  });

  it("upgrades pending recovery records that used ready for cfgok", () =>
  {
    const event = {
      id: randomUUID(),
      type: "reading",
      record: {
        device: "board",
        key: "ready",
        kind: "ready",
        line: "cfgok",
        message: { kind: "ready" },
        receivedAt: "2026-01-02T03:04:05.000Z",
      },
    };
    expect(decodeRecoveryEvent(JSON.stringify(event))).toMatchObject({
      record: {
        key: "configurationComplete",
        kind: "configurationComplete",
        line: "cfgok",
        message: { kind: "configurationComplete" },
      },
    });
  });

  it("rejects malformed or inapplicable captured plant IDs", () =>
  {
    const line = "pm;1;225;0;1";
    const message = parseMessage(line);
    const event = { id: randomUUID(), type: "reading", record: {
      device: "board", key: messageKey(message), kind: message.kind, line, message,
      receivedAt: new Date("2026-01-02T03:04:05.000Z"), plantId: "0",
    } };
    expect(() => decodeRecoveryEvent(JSON.stringify(event))).toThrow("plant identity");
    const other = parseMessage("gt;1;225;1");
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: {
      ...event.record, plantId: "8", line: "gt;1;225;1", kind: other.kind, key: messageKey(other), message: other,
    } }))).toThrow("plant identity");
  });

  it("rejects invalid or unassociated moisture calibrations", () =>
  {
    const line = "pm;1;225;0;1";
    const message = parseMessage(line);
    const event = { id: randomUUID(), type: "reading", record: {
      device: "board", key: messageKey(message), kind: message.kind, line, message, plantId: "8",
      receivedAt: new Date("2026-01-02T03:04:05.000Z"),
    } };
    for(const moistureCalibration of [{ dry: 1, wet: 1 }, { dry: 1, wet: 1e50 },
      { dry: 1, wet: 2, unexpected: true }, { dry: 1 }])
      expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: { ...event.record, moistureCalibration } })))
        .toThrow("moisture calibration");
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event,
      record: { ...event.record, plantId: undefined, moistureCalibration: { dry: 1, wet: 2 } } })))
      .toThrow("moisture calibration");
  });

  it("preserves captured zone IDs and rejects invalid identities", () =>
  {
    const line = "gZ;1;225;1";
    const message = parseMessage(line);
    const event = { id: randomUUID(), type: "reading", record: {
      device: "board", key: messageKey(message), kind: message.kind, line, message,
      receivedAt: new Date("2026-01-02T03:04:05.000Z"), zoneId: "42",
    } };
    expect(decodeRecoveryEvent(JSON.stringify(event))).toMatchObject({ record: { zoneId: "42" } });
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: { ...event.record, zoneId: "0" } })))
      .toThrow("zone identity");
    const sensor = parseMessage("gt;1;225;1");
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: {
      ...event.record, line: "gt;1;225;1", kind: sensor.kind, key: messageKey(sensor), message: sensor,
    } }))).toThrow("zone identity");
  });

  it("preserves previous raw zone-information recovery records", () =>
  {
    for(const line of ["dZ;1;old;fields", "dZ;1;0;0;0;0;0;0;0;0;0;0;0;0;0;9000;8000;9000;8000;6700;7000;6700;7000;500;600;0;0;0;0;0;0;0"])
    {
      const fields = line.split(";");
      const event = { id: randomUUID(), type: "reading", record: {
        device: "board", key: "deviceInfo:zone:1", kind: "deviceInfo", line,
        message: { kind: "deviceInfo", device: "zone", id: 1, fields: fields.slice(2) },
        receivedAt: new Date("2026-01-02T03:04:05.000Z"),
      } };
      expect(JSON.stringify(decodeRecoveryEvent(JSON.stringify(event)).record)).toBe(JSON.stringify(event.record));
      expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: {
        ...event.record, line: "dZ;1;different",
      } }))).toThrow("no longer matches");
    }
  });

  it("replays typed zone information captured before stricter validation", () =>
  {
    const line = "dZ;0;0;0;0;0;0;0;0;0;0;0;0;0;0;-100;8000;9000;8000;6700;7000;6700;7000;500;600;0;0;0;0;0;0;0";
    const message = { kind: "deviceInfo", device: "zone", id: 0,
      fields: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -1, 80, 90, 80, 67, 70, 67, 70, 5, 600, 0, 0,
        false, false, false, 0, false] };
    const event = { id: randomUUID(), type: "reading", record: {
      device: "board", key: "deviceInfo:zone:0", kind: "deviceInfo", line, message,
      receivedAt: new Date("2026-01-02T03:04:05.000Z"),
    } };
    expect(parseMessage(line, "environment").kind).toBe("unknown");
    expect(decodeRecoveryEvent(JSON.stringify(event)).record).toEqual(event.record);
  });

  it("replays previously captured heater-state replies", () =>
  {
    for(const [line, state, stage, timestamp] of [
      ["zT;42;off;12", "off", null, 12], ["zT;42;2;on;13", "on", 2, 13],
    ] as const)
    {
      const message = { kind: "zoneHeat", zone: 42, state, stage, timestamp };
      const event = { id: randomUUID(), type: "reading", record: {
        device: "board", key: "zoneHeat:42", kind: message.kind, line, message,
        receivedAt: new Date("2026-01-02T03:04:05.000Z"),
      } };
      expect(parseMessage(line, "environment").kind).toBe("unknown");
      expect(decodeRecoveryEvent(JSON.stringify(event)).record).toEqual(event.record);
    }
  });

  it("preserves the former lighting-error description on recovery", () =>
  {
    const line = "E027;42";
    const current = parseMessage(line);
    if(current.kind !== "error") throw new Error("Expected an error");
    const message = { ...current, description: "Sensor-based automatic lighting was disabled; set the zone to timer mode" };
    const event = { id: randomUUID(), type: "reading", record: {
      device: "board", key: messageKey(message), kind: message.kind, line, message,
      receivedAt: new Date("2026-01-02T03:04:05.000Z"),
    } };
    expect(decodeRecoveryEvent(JSON.stringify(event)).record).toEqual(event.record);
  });

  it.each([
    ["P007;42", "Moisture sensor is disconnected or open"],
    ["P011", "Unable to add plant; maximum plant count reached"],
    ["P004;42;7", "Plant does not have the specified water pump assigned"],
  ])("preserves the former description for %s", (line, description) =>
  {
    const current = parseMessage(line, "plant");
    if(current.kind !== "error") throw new Error("Expected an error");
    const message = { ...current, description };
    const event = { id: randomUUID(), type: "reading", record: {
      device: "board", key: messageKey(message), kind: message.kind, line, message,
      receivedAt: new Date("2026-01-02T03:04:05.000Z"),
    } };
    expect(decodeRecoveryEvent(JSON.stringify(event)).record).toEqual(event.record);
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event,
      record: { ...event.record, message: { ...message, description: "Invented description" } } })))
      .toThrow("no longer matches");
  });

  it.each([
    ["E003;42", "Unable to add zone; zone number already exists"],
    ["E016;7", "Luminosity sensor not found"],
    ["E026;42", "Automatic heating, cooling, or humidity control was disabled because no valid sensor reading was available"],
  ])("preserves the former environmental description for %s", (line, description) =>
  {
    const current = parseMessage(line, "environment");
    if(current.kind !== "error") throw new Error("Expected an error");
    const message = { ...current, description };
    const event = { id: randomUUID(), type: "reading", record: {
      device: "board", key: messageKey(message), kind: message.kind, line, message,
      receivedAt: new Date("2026-01-02T03:04:05.000Z"),
    } };
    expect(decodeRecoveryEvent(JSON.stringify(event)).record).toEqual(event.record);
  });

  it("replays legacy temperature errors without inventing a zone identity", () =>
  {
    for(const code of ["E022", "E023"])
    {
      const current = parseMessage(`${code};42`);
      if(current.kind !== "error") throw new Error("Expected an error");
      const message = { ...current, target: null, targetId: null };
      const event = { id: randomUUID(), type: "reading", record: {
        device: "board", key: messageKey(message), kind: message.kind, line: code, message,
        receivedAt: new Date("2026-01-02T03:04:05.000Z"),
      } };
      expect(JSON.stringify(decodeRecoveryEvent(JSON.stringify(event)).record)).toBe(JSON.stringify(event.record));
      expect(() => decodeRecoveryEvent(JSON.stringify({ ...event,
        record: { ...event.record, message: { ...message, target: "zone", targetId: 42 } } })))
        .toThrow("no longer matches");
    }
  });

  describe("recovery journal", () =>
  {
    it("orders staged events and retains them across reopening until removed", async () =>
    {
      const path = await directory();
      const sync = vi.fn(async () => {});
      const journal = await RecoveryJournal.open(path, sync);
      const events = [connection(), connection(), connection()];
      const names = await Promise.all(events.map((event) => journal.stage(event)));
      expect(names).toEqual([...names].sort());
      const reopened = await RecoveryJournal.open(path, sync);
      expect((await reopened.entries()).map((entry) => entry.event)).toEqual(events);
      await reopened.remove(names[0]);
      expect((await reopened.entries()).map((entry) => entry.event)).toEqual(events.slice(1));
      const next = await reopened.stage(connection());
      expect(next > names[2]).toBe(true);
      expect(sync).toHaveBeenCalledWith(path);
    });

    it("reuses a staged event ID across retries and restart, and rejects conflicting content", async () =>
    {
      const path = await directory();
      const sync = vi.fn(async () => {});
      const journal = await RecoveryJournal.open(path, sync);
      const event = connection();
      sync.mockRejectedValueOnce(new Error("uncertain directory flush"));
      await expect(journal.stage(event)).rejects.toThrow("uncertain directory flush");
      const [name, concurrent] = await Promise.all([journal.stage(event), journal.stage(event)]);
      expect(concurrent).toBe(name);
      expect(await readdir(path)).toEqual([name]);
      const reopened = await RecoveryJournal.open(path, sync);
      expect(await reopened.stage(event)).toBe(name);
      const conflicting = connection();
      conflicting.id = event.id;
      conflicting.record.device = "another-board";
      await expect(reopened.stage(conflicting)).rejects.toThrow("conflicts");
      expect(await reopened.entries()).toEqual([{ name, event }]);
      await reopened.remove(name);
      expect(await reopened.stage(event)).not.toBe(name);
    });

    it("reopens uppercase IDs and treats differing UUID case as a conflict", async () =>
    {
      const path = await directory();
      const event = { ...connection(), id: "93A4C484-3EC9-4A40-A3BC-756464D473E2" };
      const journal = await RecoveryJournal.open(path, async () => {});
      const name = await journal.stage(event);
      const reopened = await RecoveryJournal.open(path, async () => {});
      expect(await reopened.stage(event)).toBe(name);
      await expect(reopened.stage({ ...event, id: event.id.toLowerCase() })).rejects.toThrow("conflicts");
      await reopened.remove(name);
      expect(await reopened.stage({ ...event, id: event.id.toLowerCase() })).not.toBe(name);
    });

    it("does not acknowledge a retry if its existing journal file was damaged", async () =>
    {
      const path = await directory();
      const journal = await RecoveryJournal.open(path, async () => {});
      const event = connection();
      const name = await journal.stage(event);
      await writeFile(join(path, name), "damaged");
      await expect(journal.stage(event)).rejects.toThrow();
      expect(await readdir(path)).toEqual([name]);
    });

    describe("recovery queue", () =>
    {
      it("does not block another board while a submission is pending", async () =>
      {
        const journal = await RecoveryJournal.open(await directory(), async () => {});
        const first = connection();
        const second = connection();
        const other = connection();
        other.record.device = "other";
        for(const event of [first, second, other]) await journal.stage(event);
        let release!: () => void;
        const pending = new Promise<void>((resolve) => { release = resolve; });
        const process = vi.fn(async (event: RecoveryEvent) => {
          if(event.id === first.id) await pending;
          return true;
        });
        const queue = new RecoveryQueue(journal, process, vi.fn(), 60000);
        try
        {
          queue.retry();
          await vi.waitFor(async () => expect((await journal.entries()).map((entry) => entry.event.id))
            .toEqual([first.id, second.id]));
          expect(process.mock.calls.map(([event]) => event.id)).toEqual([first.id, other.id]);
          release();
          await vi.waitFor(async () => expect(await journal.entries()).toHaveLength(0));
          expect(process.mock.calls.map(([event]) => event.id)).toEqual([first.id, other.id, second.id]);
        }
        finally { release(); await queue.close(); }
      });

      it("preserves order per board while allowing other boards to progress", async () =>
      {
        const path = await directory();
        const journal = await RecoveryJournal.open(path, async () => {});
        const first = connection();
        const second = connection();
        const other = connection();
        other.record.device = "other";
        let failed = true;
        const process = vi.fn(async (event: RecoveryEvent) => !(event.id === first.id && failed));
        const report = vi.fn();
        const queue = new RecoveryQueue(journal, process, report, 60000);
        try
        {
          await Promise.all([queue.stage(first), queue.stage(second), queue.stage(other)]);
          await vi.waitFor(() => expect(process.mock.calls.some(([event]) => event.id === other.id)).toBe(true));
          expect(process.mock.calls.map(([event]) => event.id)).toEqual([first.id, other.id]);
          expect((await journal.entries()).map((entry) => entry.event.id)).toEqual([first.id, second.id]);
          failed = false;
          queue.retry();
          await vi.waitFor(async () => expect(await journal.entries()).toHaveLength(0));
          expect(process.mock.calls.map(([event]) => event.id)).toEqual([first.id, other.id, first.id, second.id]);
          expect(report).not.toHaveBeenCalled();
        }
        finally { await queue.close(); }
      });

      it("reports a board replay error without preventing other boards from draining", async () =>
      {
        const journal = await RecoveryJournal.open(await directory(), async () => {});
        const first = connection();
        const other = connection();
        other.record.device = "other";
        await journal.stage(first);
        await journal.stage(other);
        const failure = new Error("submission failure");
        const report = vi.fn();
        const process = vi.fn(async (event: RecoveryEvent) => {
          if(event.id === first.id) throw failure;
          return true;
        });
        const queue = new RecoveryQueue(journal, process, report, 60000);
        try
        {
          queue.retry();
          await vi.waitFor(async () => expect((await journal.entries()).map((entry) => entry.event.id)).toEqual([first.id]));
          expect(report).toHaveBeenCalledWith(failure);
        }
        finally { await queue.close(); }
      });

      it("replays pending events after a restart", async () =>
      {
        const path = await directory();
        const journal = await RecoveryJournal.open(path, async () => {});
        const process = vi.fn(async () => false);
        const queue = new RecoveryQueue(journal, process, vi.fn(), 60000);
        const event = connection();
        await queue.stage(event);
        await vi.waitFor(() => expect(process).toHaveBeenCalledOnce());
        await queue.close();
        const reopened = await RecoveryJournal.open(path, async () => {});
        const replay = vi.fn(async () => true);
        const next = new RecoveryQueue(reopened, replay, vi.fn(), 60000);
        try
        {
          next.retry();
          await vi.waitFor(async () => expect(await reopened.entries()).toHaveLength(0));
          expect(replay).toHaveBeenCalledWith(event);
        }
        finally { await next.close(); }
      });

      it("replays uncertain Controller submissions after restart with original IDs and timestamps", async () =>
      {
        const path = await directory();
        const received: unknown[] = [];
        const firstServer = createServer((request) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            request.socket.destroy();
          });
        });
        firstServer.listen(0, "127.0.0.1");
        await once(firstServer, "listening");
        const address = firstServer.address();
        if(!address || typeof address === "string") throw new Error("Expected TCP address");
        const client = new ParserControllerClient(`http://127.0.0.1:${address.port}`,
          "controller-parser-secret-0123456789");
        const send = async (event: RecoveryEvent): Promise<boolean> => {
          await client.submitEvent(event);
          return true;
        };
        const journal = await RecoveryJournal.open(path, async () => {});
        const queue = new RecoveryQueue(journal, send, vi.fn(), 60000);
        const line = "pm;42;225;0;1700000000";
        const message = parseMessage(line, "plant");
        const reading: RecoveryEvent = { id: randomUUID(), type: "reading", record: {
          device: "board", key: messageKey(message), kind: message.kind, line, message,
          receivedAt: new Date("2026-01-02T03:04:05.000Z"), plantId: "8", moistureCalibration: { dry: 1, wet: 3 },
        } };
        const errorLine = "P007;42";
        const error = parseMessage(errorLine, "plant");
        const boardError: RecoveryEvent = { id: randomUUID(), type: "reading", record: {
          device: "board", key: messageKey(error), kind: error.kind, line: errorLine, message: error,
          receivedAt: new Date("2026-01-02T03:04:06.000Z"),
        } };
        const subsequent = connection();
        try
        {
          await Promise.all([queue.stage(reading), queue.stage(boardError), queue.stage(subsequent)]);
          await vi.waitFor(() => expect(received).toHaveLength(1));
          await queue.close();
          expect((await journal.entries()).map((entry) => entry.event.id)).toEqual([reading.id, boardError.id, subsequent.id]);
        }
        finally
        {
          await queue.close();
          await new Promise<void>((resolve, reject) => firstServer.close((error) => error ? reject(error) : resolve()));
        }

        const offlineJournal = await RecoveryJournal.open(path, async () => {});
        const offlineReport = vi.fn();
        const offlineQueue = new RecoveryQueue(offlineJournal, send, offlineReport, 60000);
        try
        {
          offlineQueue.retry();
          await vi.waitFor(() => expect(offlineReport).toHaveBeenCalledOnce());
          expect((await offlineJournal.entries()).map((entry) => entry.event.id)).toEqual([reading.id, boardError.id, subsequent.id]);
        }
        finally { await offlineQueue.close(); }

        const replayed: unknown[] = [];
        const restoredServer = createServer((request, response) => {
          const chunks: Buffer[] = [];
          request.on("data", (chunk: Buffer) => chunks.push(chunk));
          request.on("end", () => {
            replayed.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
            response.writeHead(200, { "content-type": "application/json" });
            response.end(JSON.stringify({ accepted: true, changed: false, notificationsHandled: true, persistence: "staged" }));
          });
        });
        restoredServer.listen(address.port, "127.0.0.1");
        await once(restoredServer, "listening");
        const restored = await RecoveryJournal.open(path, async () => {});
        const next = new RecoveryQueue(restored, send, vi.fn(), 60000);
        try
        {
          next.retry();
          await vi.waitFor(async () => expect(await restored.entries()).toHaveLength(0));
          expect(replayed).toHaveLength(3);
          expect(replayed[0]).toEqual(received[0]);
          expect(replayed[0]).toMatchObject({
            eventId: reading.id, type: "reading", record: {
              receivedAt: "2026-01-02T03:04:05.000Z", plantId: "8",
              message: { timestamp: 1700000000 }, moistureCalibration: { dry: 1, wet: 3 },
            },
          });
          expect(replayed[1]).toMatchObject({ eventId: boardError.id, record: {
            receivedAt: "2026-01-02T03:04:06.000Z", message: { kind: "error", code: "P007" },
          } });
          expect(replayed[2]).toMatchObject({ eventId: subsequent.id, type: "connection" });
        }
        finally
        {
          await next.close();
          await new Promise<void>((resolve, reject) => restoredServer.close((error) => error ? reject(error) : resolve()));
        }
      });

      it("continues collecting and sending commands on both boards while the Controller is down", async () =>
      {
        const unavailable = createServer();
        unavailable.listen(0, "127.0.0.1");
        await once(unavailable, "listening");
        const address = unavailable.address();
        if(!address || typeof address === "string") throw new Error("Expected TCP address");
        await new Promise<void>((resolve, reject) => unavailable.close((error) => error ? reject(error) : resolve()));
        const simulator = new Simulator([
          { name: "first", type: "plant", port: 0 }, { name: "second", type: "plant", port: 0 },
        ], 0, 100000);
        await simulator.start();
        const client = new ParserControllerClient(`http://127.0.0.1:${address.port}`,
          "controller-parser-secret-0123456789");
        const processor = new EventProcessor(new ControllerEventSink(client), { send: async () => {} });
        const journal = await RecoveryJournal.open(await directory(), async () => {});
        const report = vi.fn();
        const queue = new RecoveryQueue(journal, async (event) => {
          if(event.type !== "reading") throw new Error("Unexpected event");
          return processor.reading(event.record, event.id);
        }, report, 60000);
        const collector = new Collector({
          simulatorEnabled: true, discoveryIntervalMs: 100000,
          configs: simulator.boards.map((board) => ({ name: board.config.name, boardType: "plant" as const,
            port: `sim://127.0.0.1:${board.port}`, baudRate: 1000000 })),
        });
        const failures: unknown[] = [];
        collector.on("reading", (record) => {
          if(record.message.kind === "plantMoisture")
            void queue.stage({ id: randomUUID(), type: "reading", record }).catch((error: unknown) => failures.push(error));
        });
        try
        {
          await collector.start();
          await vi.waitFor(() => expect(collector.snapshot().every((board) => board.status === "connected")).toBe(true));
          simulator.boards[0].send("pm;1;225;0;1700000000");
          simulator.boards[1].send("pm;2;250;0;1700000001");
          await vi.waitFor(async () => expect(await journal.entries()).toHaveLength(2));
          await vi.waitFor(() => expect(processor.controllerLinkState).toBe("disconnected"));
          await collector.command("first", "pt;30");
          await collector.command("second", "pt;45");
          await vi.waitFor(() => {
            expect(simulator.boards[0].commandHistory().commands.map((entry) => entry.line)).toContain("pt;30");
            expect(simulator.boards[1].commandHistory().commands.map((entry) => entry.line)).toContain("pt;45");
          });
          expect(failures).toEqual([]);
        }
        finally
        {
          await collector.stop();
          await queue.close();
          await simulator.stop();
        }
      });

      it("reports replay corruption and preserves the file", async () =>
      {
        const path = await directory();
        const journal = await RecoveryJournal.open(path, async () => {});
        const name = await journal.stage(connection());
        await writeFile(join(path, name), "corrupted");
        const report = vi.fn();
        const queue = new RecoveryQueue(journal, vi.fn(), report, 60000);
        try
        {
          queue.retry();
          await vi.waitFor(() => expect(report).toHaveBeenCalledOnce());
          expect(await readdir(path)).toEqual([name]);
        }
        finally { await queue.close(); }
      });

      it("retries a staged file after its directory flush initially fails", async () =>
      {
        const path = await directory();
        const sync = vi.fn(async () => {});
        const journal = await RecoveryJournal.open(path, sync);
        sync.mockRejectedValueOnce(new Error("temporary sync failure"));
        const process = vi.fn(async () => true);
        const report = vi.fn();
        const queue = new RecoveryQueue(journal, process, report, 10);
        try
        {
          const event = connection();
          await expect(queue.stage(event)).rejects.toThrow("temporary sync failure");
          await vi.waitFor(() => expect(process).toHaveBeenCalledWith(event));
          expect(report).toHaveBeenCalledOnce();
          await vi.waitFor(async () => expect(await journal.entries()).toHaveLength(0));
        }
        finally { await queue.close(); }
      });
    });

    it("recovers a complete temporary file and rejects damaged files without deleting them", async () =>
    {
      const path = await directory();
      const sync = async () => {};
      const journal = await RecoveryJournal.open(path, sync);
      const event = connection();
      const name = await journal.stage(event);
      const temporary = name.replace(/\.json$/, ".tmp");
      await rename(join(path, name), join(path, temporary));
      const reopened = await RecoveryJournal.open(path, sync);
      expect(await reopened.entries()).toEqual([{ name, event }]);
      const file = join(path, name);
      const original = await readFile(file, "utf8");
      await writeFile(file, original.replace("connected", "disconnect"));
      await expect(reopened.entries()).rejects.toThrow("checksum");
      expect(await readdir(path)).toEqual([name]);
    });

    it("reports directory flush failures and preserves the staged file", async () =>
    {
      const path = await directory();
      const sync = vi.fn(async () => {});
      const journal = await RecoveryJournal.open(path, sync);
      sync.mockRejectedValueOnce(new Error("disk failure"));
      const event = connection();
      await expect(journal.stage(event)).rejects.toThrow("disk failure");
      sync.mockRejectedValueOnce(new Error("still unavailable"));
      await expect(journal.entries()).rejects.toThrow("still unavailable");
      const reopened = await RecoveryJournal.open(path, async () => {});
      expect((await reopened.entries()).map((entry) => entry.event)).toEqual([event]);
    });

    it("fails explicitly on incomplete temporary files", async () =>
    {
      const path = await directory();
      const name = `00000000000000000001-${randomUUID()}.tmp`;
      await writeFile(join(path, name), "{");
      await expect(RecoveryJournal.open(path, async () => {})).rejects.toThrow();
      expect(await readdir(path)).toEqual([name]);
    });
  });

  it("rejects malformed or inconsistent events instead of replaying them", () =>
  {
    const message = parseMessage("gw;1;700;1");
    const event = {
      id: randomUUID(), type: "reading", record: {
        device: "board", key: messageKey(message), kind: message.kind, line: "gw;1;700;1",
        message, receivedAt: "2026-01-02T03:04:05.000Z",
      },
    };
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, id: "invalid" }))).toThrow();
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: { ...event.record, receivedAt: "not a date" } }))).toThrow();
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: { ...event.record, line: "gw;1;800;1" } }))).toThrow();
    expect(() => decodeRecoveryEvent(JSON.stringify({ ...event, record: { ...event.record, key: "wrong" } }))).toThrow();
    expect(() => decodeRecoveryEvent("{")).toThrow();
  });
});
