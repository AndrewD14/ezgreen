import { describe, expect, it, vi } from "vitest";
import { databaseSettings, testDatabaseName } from "../scripts/database.mjs";
import { inTransaction, queryOne, queryRows, restoreRow, softDeleteRow } from "../src/db.ts";

describe("database settings", () =>
{
  it("rejects an invalid PostgreSQL port", () =>
  {
    expect(() => databaseSettings({
      PGHOST: "localhost",
      PGDB: "ezgreen",
      PGUSER: "parser",
      PGPASS: "example",
      PGPORT: "bad",
    })).toThrow("PGPORT");
  });

  it("accepts only a separate test database with the required suffix", () =>
  {
    expect(testDatabaseName({ PGDB: "ezgreen" })).toBe("ezgreen_e2e");
    expect(() => testDatabaseName({ PGDB: "ezgreen", E2E_DB_NAME: "ezgreen" })).toThrow();
    expect(() => testDatabaseName({ PGDB: "ezgreen_e2e", E2E_DB_NAME: "ezgreen_e2e" })).toThrow();
    expect(() => testDatabaseName({ PGDB: "ezgreen", E2E_DB_NAME: "test_e2e;drop" })).toThrow();
  });
});

describe("database query helpers", () =>
{
  it("returns query rows and one optional row", async () =>
  {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [{ id: "1" }, { id: "2" }] })
        .mockResolvedValueOnce({ rows: [{ id: "1" }] })
        .mockResolvedValueOnce({ rows: [] }),
    };

    await expect(queryRows<{ id: string }>(client as never, "SELECT id", [])).resolves
      .toEqual([{ id: "1" }, { id: "2" }]);
    await expect(queryOne<{ id: string }>(client as never, "SELECT id", ["1"])).resolves
      .toEqual({ id: "1" });
    await expect(queryOne<{ id: string }>(client as never, "SELECT id", ["3"])).resolves
      .toBeNull();
  });

  it("commits transactions and rolls back failures", async () =>
  {
    const client = {
      query: vi.fn()
        .mockResolvedValue({ rows: [], rowCount: 0 }),
      release: vi.fn(),
    };
    const pool = { connect: vi.fn().mockResolvedValue(client) };

    await expect(inTransaction(pool as never, async (transaction) =>
    {
      await transaction.query("SELECT 1");
      return "done";
    })).resolves.toBe("done");
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "SELECT 1", "COMMIT"]);
    expect(client.release).toHaveBeenCalledOnce();

    client.query.mockClear();
    client.query.mockResolvedValue({ rows: [], rowCount: 0 });
    await expect(inTransaction(pool as never, async () => { throw new Error("failed"); }))
      .rejects.toThrow("failed");
    expect(client.query.mock.calls.map(([sql]) => sql)).toEqual(["BEGIN", "ROLLBACK"]);
  });

  it("soft-deletes and restores rows with quoted identifiers", async () =>
  {
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rowCount: 1 })
        .mockResolvedValueOnce({ rowCount: 1 }),
    };

    await expect(softDeleteRow(client as never, "plants", "12")).resolves.toBe(true);
    await expect(restoreRow(client as never, "plants", "12")).resolves.toBe(true);
    expect(client.query.mock.calls[0]?.[0]).toContain('UPDATE "plants"');
    expect(client.query.mock.calls[0]?.[0]).toContain("deleted_at = now()");
    expect(client.query.mock.calls[1]?.[0]).toContain("deleted_at = NULL");
    await expect(softDeleteRow(client as never, 'plants"; DROP TABLE plants; --', "12"))
      .rejects.toThrow("Invalid database table");
  });
});
