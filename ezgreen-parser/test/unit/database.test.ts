import { describe, expect, it } from "vitest";
import { databaseSettings, testDatabaseName } from "../../scripts/database.mjs";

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
