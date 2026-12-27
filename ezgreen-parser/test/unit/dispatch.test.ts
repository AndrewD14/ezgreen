import { describe, expect, it, vi } from "vitest";
import { dispatchToSinks } from "../../src/sinks/dispatch.js";
import type { ReadingSink } from "../../src/sinks/sink.js";

function sink(reading: ReadingSink["reading"]): ReadingSink
{
  return { reading, unparsed: () => {}, connection: () => {}, close: async () => {} };
}

describe("event dispatch", () =>
{
  it("notifies later sinks only after the database write succeeds", async () =>
  {
    let finish!: () => void;
    const stored = new Promise<void>((resolve) => { finish = resolve; });
    const notify = vi.fn();
    const sinks = [sink(() => stored), sink(notify)];
    const dispatch = dispatchToSinks(sinks, (target) => target.reading({
      device: "board", key: "ready", kind: "ready", line: "cfgok",
      message: { kind: "ready" }, receivedAt: new Date(),
    }));

    expect(notify).not.toHaveBeenCalled();
    finish();
    await dispatch;
    expect(notify).toHaveBeenCalledOnce();
  });

  it("propagates a database failure without notifying later sinks", async () =>
  {
    const notify = vi.fn();
    const failure = new Error("database write failed");
    const sinks = [sink(async () => { throw failure; }), sink(notify)];

    await expect(dispatchToSinks(sinks, (target) => target.reading({
      device: "board", key: "ready", kind: "ready", line: "cfgok",
      message: { kind: "ready" }, receivedAt: new Date(),
    }))).rejects.toBe(failure);
    expect(notify).not.toHaveBeenCalled();
  });

  it("does not notify later sinks when the value was already stored", async () =>
  {
    const notify = vi.fn();
    const sinks = [sink(() => false), sink(notify)];

    await dispatchToSinks(sinks, (target) => target.reading({
      device: "board", key: "ready", kind: "ready", line: "cfgok",
      message: { kind: "ready" }, receivedAt: new Date(),
    }));
    expect(notify).not.toHaveBeenCalled();
  });
});
