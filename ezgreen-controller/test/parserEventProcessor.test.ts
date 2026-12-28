import { randomUUID } from "node:crypto";
import type { ConnectionRecord, RecoveryEvent } from "ezgreen-parser/events";
import { describe, expect, it, vi } from "vitest";
import { ParserEventProcessor } from "../src/parser/eventProcessor.ts";

function connection(device: string): RecoveryEvent
{
  return { id: randomUUID(), type: "connection", record: {
    device, path: "port", event: "connected", at: new Date("2026-01-02T03:04:05.000Z"),
  } };
}

describe("parser event processing", () =>
{
  it("finishes publishing before processing the next event for that board without blocking other boards", async () =>
  {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const first = connection("first");
    const next = connection("first");
    const other = connection("other");
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(), connection: vi.fn(async (_record: ConnectionRecord, _id?: string) => {}) };
    const publish = vi.fn(async (event: RecoveryEvent) => { if(event.id === first.id) await blocked; });
    const processor = new ParserEventProcessor(store, publish);
    try
    {
      const firstResult = processor.process(first);
      await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
      const nextResult = processor.process(next);
      expect(await processor.process(other)).toBe(true);
      expect(store.connection.mock.calls.map(([, id]) => id)).toEqual([first.id, other.id]);
      release();
      expect(await Promise.all([firstResult, nextResult])).toEqual([true, true]);
      expect(store.connection.mock.calls.map(([, id]) => id)).toEqual([first.id, other.id, next.id]);
      await processor.flush();
    }
    finally { release(); }
  });

  it("surfaces failures without leaving the board's processing queue stuck", async () =>
  {
    const first = connection("board");
    const next = connection("board");
    const failure = new Error("write failed");
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(), connection: vi.fn()
      .mockRejectedValueOnce(failure).mockResolvedValue(undefined) };
    const publish = vi.fn(async () => {});
    const processor = new ParserEventProcessor(store, publish);
    const failed = processor.process(first);
    const succeeded = processor.process(next);
    await expect(failed).rejects.toBe(failure);
    await expect(succeeded).resolves.toBe(true);
    expect(publish).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledWith(next, true);
    await processor.flush();
  });

  it("reports write failures but never mistakes post-commit failures for failed writes", async () =>
  {
    const event = connection("board");
    const writeError = new Error("write failed");
    const publishError = new Error("refresh failed");
    const store = { reading: vi.fn(), unparsed: vi.fn(), status: vi.fn(),
      connection: vi.fn().mockRejectedValueOnce(writeError).mockResolvedValue(undefined) };
    const alerts = { failed: vi.fn().mockResolvedValue(undefined), committed: vi.fn().mockResolvedValue(undefined) };
    const publish = vi.fn().mockRejectedValue(publishError);
    const processor = new ParserEventProcessor(store, publish, alerts);
    await expect(processor.process(event)).rejects.toBe(writeError);
    expect(alerts.failed).toHaveBeenCalledExactlyOnceWith(event, writeError);
    expect(alerts.committed).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    await expect(processor.process(event)).rejects.toBe(publishError);
    expect(alerts.committed).toHaveBeenCalledExactlyOnceWith(event);
    expect(alerts.failed).toHaveBeenCalledOnce();
    const closeError = new Error("alert close failed");
    alerts.committed.mockRejectedValueOnce(closeError);
    await expect(processor.process(event)).rejects.toBe(closeError);
    expect(alerts.failed).toHaveBeenCalledOnce();
    expect(publish).toHaveBeenCalledOnce();
  });
});
