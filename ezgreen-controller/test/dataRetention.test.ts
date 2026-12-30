import { describe, expect, it, vi } from "vitest";
import { DataRetentionTask, RETENTION_TABLES } from "../src/dataRetention.ts";

describe("data retention", () =>
{
  it("retains the approved historical table set and timestamp columns", () =>
  {
    expect(RETENTION_TABLES.map((table) => table.name)).toContain("plant_moisture");
    expect(RETENTION_TABLES.map((table) => table.name)).toContain("temperature");
    expect(RETENTION_TABLES.find((table) => table.name === "parser_command_outcomes")?.timestampColumn)
      .toBe("occurred_at");
  });

  it("archives only on the first UTC day and exports only in Jan, May, and Sep", async () =>
  {
    const pool = {
      connect: vi.fn(),
      query: vi.fn(),
    };
    const task = new DataRetentionTask(pool as never, "/tmp/ezgreen-archive", () => {});
    const archiveMonthly = vi.spyOn(task as never, "archiveMonthly").mockResolvedValue();
    const exportQuarterly = vi.spyOn(task as never, "exportQuarterly").mockResolvedValue();

    await task.run(new Date("2026-01-15T12:00:00Z"));
    expect(archiveMonthly).not.toHaveBeenCalled();
    expect(exportQuarterly).toHaveBeenCalledOnce();

    await task.run(new Date("2026-05-01T12:00:00Z"));
    expect(archiveMonthly).toHaveBeenCalledOnce();
    expect(exportQuarterly).toHaveBeenCalledTimes(2);

    await task.run(new Date("2026-09-01T12:00:00Z"));
    expect(archiveMonthly).toHaveBeenCalledTimes(2);
    expect(exportQuarterly).toHaveBeenCalledTimes(3);

    await task.run(new Date("2026-02-01T12:00:00Z"));
    expect(exportQuarterly).toHaveBeenCalledTimes(3);
  });
});
