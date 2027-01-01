import { beforeEach, describe, expect, it, vi } from "vitest";

const serial = vi.hoisted(() => ({
  writes: [] as string[],
  writeCallbacks: [] as Array<(error: Error | null) => void>,
  drainCallbacks: [] as Array<(error: Error | null) => void>,
}));

vi.mock("serialport", async () =>
{
  const { EventEmitter } = await import("node:events");

  class SerialPort extends EventEmitter
  {
    isOpen = false;

    pipe(parser: EventEmitter) { return parser; }
    open(callback: (error: Error | null) => void) { this.isOpen = true; callback(null); }
    close(callback: (error: Error | null) => void) { this.isOpen = false; this.emit("close"); callback(null); }
    write(payload: string | Buffer, callback: (error: Error | null) => void)
    {
      serial.writes.push(payload.toString());
      serial.writeCallbacks.push(callback);
    }
    drain(callback: (error: Error | null) => void) { serial.drainCallbacks.push(callback); }
  }

  return { SerialPort, ReadlineParser: EventEmitter };
});

import { SerialDevice } from "../../src/serial/serialUsb.js";

describe("serial board writes", () =>
{
  beforeEach(() =>
  {
    serial.writes.length = 0;
    serial.writeCallbacks.length = 0;
    serial.drainCallbacks.length = 0;
  });

  it("writes in order, waiting for the first command to drain", async () =>
  {
    const board = new SerialDevice({ name: "plant", port: "test", baudRate: 1000000 });
    await board.open();
    const first = board.writeLine("first");
    const second = board.writeLine("second");

    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n"]));
    serial.writeCallbacks.shift()!(null);
    expect(serial.writes).toEqual(["first\n"]);
    serial.drainCallbacks.shift()!(null);
    await first;
    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n", "second\n"]));
    serial.writeCallbacks.shift()!(null);
    serial.drainCallbacks.shift()!(null);
    await second;
    await board.close();
  });

  it("does not retry a failed write or prevent later commands", async () =>
  {
    const board = new SerialDevice({ name: "plant", port: "test", baudRate: 1000000 });
    await board.open();
    const first = board.writeLine("first");
    const failure = expect(first).rejects.toThrow("write failed");
    const second = board.writeLine("second");

    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n"]));
    serial.writeCallbacks.shift()!(new Error("write failed"));
    await failure;
    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n", "second\n"]));
    serial.writeCallbacks.shift()!(null);
    serial.drainCallbacks.shift()!(null);
    await second;
    await board.close();
  });

  it("rejects a queued command when its connection is replaced", async () =>
  {
    const board = new SerialDevice({ name: "plant", port: "test", baudRate: 1000000 });
    await board.open();
    const first = board.writeLine("first");
    const stale = board.writeLine("stale");
    const staleResult = expect(stale).rejects.toThrow("disconnected before command was sent");

    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n"]));
    await board.close();
    await board.open();
    serial.writeCallbacks.shift()!(null);
    serial.drainCallbacks.shift()!(null);
    await first;
    await staleResult;
    expect(serial.writes).toEqual(["first\n"]);
    const next = board.writeLine("new");
    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n", "new\n"]));
    serial.writeCallbacks.shift()!(null);
    serial.drainCallbacks.shift()!(null);
    await next;
    await board.close();
  });

  it("rechecks permission before a queued command is written", async () =>
  {
    const board = new SerialDevice({ name: "plant", port: "test", baudRate: 1000000 });
    await board.open();
    let allowed = true;
    const first = board.writeLine("first");
    const second = board.writeLine("second", () => allowed);
    const cancelled = expect(second).rejects.toThrow("cancelled before it was sent");
    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n"]));
    allowed = false;
    serial.writeCallbacks.shift()!(null);
    serial.drainCallbacks.shift()!(null);
    await first;
    await cancelled;
    expect(serial.writes).toEqual(["first\n"]);
    await board.close();
  });

  it("lets a different board write while one is waiting", async () =>
  {
    const firstBoard = new SerialDevice({ name: "first", port: "one", baudRate: 1000000 });
    const secondBoard = new SerialDevice({ name: "second", port: "two", baudRate: 1000000 });
    await Promise.all([firstBoard.open(), secondBoard.open()]);
    const first = firstBoard.writeLine("first");
    const second = secondBoard.writeLine("second");

    await vi.waitFor(() => expect(serial.writes).toEqual(["first\n", "second\n"]));
    serial.writeCallbacks.shift()!(null);
    serial.writeCallbacks.shift()!(null);
    serial.drainCallbacks.shift()!(null);
    serial.drainCallbacks.shift()!(null);
    await Promise.all([first, second]);
    await Promise.all([firstBoard.close(), secondBoard.close()]);
  });
});
