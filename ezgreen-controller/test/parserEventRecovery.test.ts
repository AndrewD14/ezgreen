import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RecoveryJournal, type ConnectionRecord, type RecoveryEvent } from "ezgreen-parser/events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ParserEventProcessor } from "../src/parser/eventProcessor.ts";
import { ParserEventRecovery } from "../src/parser/eventRecovery.ts";
import { databaseConnectionFailure } from "../src/errors.ts";

const directories: string[] = [];

async function journal(): Promise<RecoveryJournal>
{
  const path = await mkdtemp(join(tmpdir(), "ezgreen-controller-recovery-test-"));
  directories.push(path);
  return RecoveryJournal.open(path, async () => {});
}

function connection(device: string): RecoveryEvent
{
  return { id: randomUUID(), type: "connection", record: {
    device, path: "port", event: "connected", at: new Date("2026-01-02T03:04:05.000Z"),
  } };
}

const offline = Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
const isOutage = (error: unknown): boolean => error === offline;

afterEach(async () => {
  for(const path of directories.splice(0)) await rm(path, { recursive: true, force: true });
});

describe("Controller parser event recovery", () =>
{
  it("recognizes connection failures without treating pool saturation or constraint errors as outages", () =>
  {
    expect(databaseConnectionFailure(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(databaseConnectionFailure(new Error("Connection terminated due to connection timeout"))).toBe(true);
    expect(databaseConnectionFailure(new Error("timeout exceeded when trying to connect"))).toBe(false);
    expect(databaseConnectionFailure(Object.assign(new Error("constraint"), { code: "23514" }))).toBe(false);
  });

  it("durably stages outages, replays in board order, and does not block other boards", async () =>
  {
    const files = await journal();
    let available = false;
    const stored: string[] = [];
    const publish = vi.fn(async (_event: RecoveryEvent, _changed: boolean) => {});
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(), connection: vi.fn(async (record: ConnectionRecord, id?: string) => {
      if(record.device === "offline-board" && !available) throw offline;
      if(!id) throw new Error("Missing event ID");
      stored.push(id);
    }) };
    const processor = new ParserEventProcessor(store, publish);
    const reports = vi.fn();
    const recovery = new ParserEventRecovery(processor, files, isOutage, reports, 60000);
    const first = connection("offline-board");
    const second = connection("offline-board");
    const other = connection("other-board");
    try
    {
      await recovery.start();
      expect(await recovery.submit(first)).toEqual({ changed: false, persistence: "staged" });
      expect(await recovery.submit(second)).toEqual({ changed: false, persistence: "staged" });
      expect(await recovery.submit(other)).toEqual({ changed: true, persistence: "committed" });
      expect((await files.entries()).map((entry) => entry.event.id)).toEqual([first.id, second.id]);
      expect(stored).toEqual([other.id]);
      available = true;
      recovery.retry();
      await vi.waitFor(async () => expect(await files.entries()).toHaveLength(0));
      expect(stored).toEqual([other.id, first.id, second.id]);
      expect(publish.mock.calls.map(([event]) => event.id)).toEqual([other.id, first.id, second.id]);
    }
    finally { await recovery.close(); }
  });

  it("replays accepted events after reopening the journal", async () =>
  {
    const files = await journal();
    const first = connection("board");
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(), connection: vi.fn(async () => { throw offline; }) };
    const recovery = new ParserEventRecovery(new ParserEventProcessor(store, async () => {}), files, isOutage, vi.fn(), 60000);
    await recovery.start();
    expect(await recovery.submit(first)).toEqual({ changed: false, persistence: "staged" });
    await recovery.close();
    const reopened = await RecoveryJournal.open(directories[directories.length - 1], async () => {});
    const replay = vi.fn(async () => {});
    const next = new ParserEventRecovery(new ParserEventProcessor(
      { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(), connection: replay }, async () => {},
    ), reopened, isOutage, vi.fn(), 60000);
    try
    {
      await next.start();
      await vi.waitFor(async () => expect(await reopened.entries()).toHaveLength(0));
      expect(replay).toHaveBeenCalledWith(first.record, first.id);
    }
    finally { await next.close(); }
  });

  it("does not accept later board events when staging an earlier one fails", async () =>
  {
    const files = await journal();
    const stage = vi.spyOn(files, "stage").mockRejectedValueOnce(new Error("disk full"));
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(async () => { throw offline; }),
      connection: vi.fn(async () => { throw offline; }) };
    const recovery = new ParserEventRecovery(new ParserEventProcessor(store, async () => {}), files, isOutage, vi.fn(), 60000);
    const first: RecoveryEvent = { id: randomUUID(), type: "status", record: {
      device: "board", component: "initialization", state: "failed", message: "Failed", notices: [],
      at: "2026-01-02T03:04:05.000Z",
    } };
    const next = connection("board");
    try
    {
      await recovery.start();
      await expect(recovery.submit(first)).rejects.toThrow("disk full");
      await expect(recovery.submit(next)).rejects.toThrow("earlier parser event");
      expect(stage).toHaveBeenCalledOnce();
      expect(await recovery.submit(first)).toEqual({ changed: false, persistence: "staged" });
      expect(await recovery.submit(next)).toEqual({ changed: false, persistence: "staged" });
      expect((await files.entries()).map((entry) => entry.event.id)).toEqual([first.id, next.id]);
    }
    finally { await recovery.close(); }
  });

  it("rejects non-outage write errors instead of staging them", async () =>
  {
    const files = await journal();
    const failure = new Error("constraint failed");
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(), connection: vi.fn(async () => { throw failure; }) };
    const recovery = new ParserEventRecovery(new ParserEventProcessor(store, async () => {}), files, isOutage, vi.fn(), 60000);
    try
    {
      await recovery.start();
      await expect(recovery.submit(connection("board"))).rejects.toBe(failure);
      expect(await files.entries()).toEqual([]);
    }
    finally { await recovery.close(); }
  });

  it("reconciles an uncertain file removal only after the event was committed", async () =>
  {
    const files = await journal();
    const originalRemove = files.remove.bind(files);
    vi.spyOn(files, "remove").mockImplementationOnce(async (name) => {
      await originalRemove(name);
      throw new Error("uncertain directory flush");
    });
    let available = false;
    const stored: string[] = [];
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(), connection: vi.fn(async (_record: ConnectionRecord, id?: string) => {
      if(!available) throw offline;
      if(!id) throw new Error("Missing event ID");
      stored.push(id);
    }) };
    const report = vi.fn();
    const recovery = new ParserEventRecovery(new ParserEventProcessor(store, async () => {}), files, isOutage, report, 60000);
    const first = connection("board");
    try
    {
      await recovery.start();
      expect(await recovery.submit(first)).toEqual({ changed: false, persistence: "staged" });
      available = true;
      recovery.retry();
      await vi.waitFor(() => expect(report).toHaveBeenCalledWith(expect.objectContaining({ message: "uncertain directory flush" })));
      recovery.retry();
      await new Promise((resolve) => setTimeout(resolve, 30));
      const next = connection("board");
      expect(await recovery.submit(next)).toEqual({ changed: true, persistence: "committed" });
      expect(stored).toEqual([first.id, next.id]);
      expect(await files.entries()).toEqual([]);
    }
    finally { await recovery.close(); }
  });
});
