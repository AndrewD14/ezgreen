import { describe, expect, it } from "vitest";
import { configFromEnv } from "../src/config.ts";

const valid: NodeJS.ProcessEnv = {
  PGHOST: "localhost", PGPORT: "5432", PGDB: "ezgreen_e2e", PGUSER: "test",
  PGPASS: "test-password", WEBSITE_SHARED_SECRET: "x".repeat(32),
};

describe("controller configuration", () =>
{
  it("uses a loopback listener and the configured database", () =>
  {
    const config = configFromEnv(valid);
    expect(config.host).toBe("127.0.0.1");
    expect(config.port).toBe(8781);
    expect(config.database.database).toBe("ezgreen_e2e");
    expect(config.parserUrl.href).toBe("http://127.0.0.1:8782/");
    expect(config.parserApiSecret).toBeNull();
    expect(config.parserNotificationSecret).toBeNull();
    expect(config.recoveryDirectory).toBeNull();
    expect(config.archiveDirectory).toBeNull();
    expect(config.wateringEnabled).toBe(false);
  });

  it("requires explicit opt-in for watering", () =>
  {
    expect(configFromEnv({ ...valid, CONTROLLER_WATERING_ENABLED: "1" }).wateringEnabled).toBe(true);
    for(const value of ["", "true", "yes", "2"])
      expect(() => configFromEnv({ ...valid, CONTROLLER_WATERING_ENABLED: value })).toThrow("CONTROLLER_WATERING_ENABLED");
  });

  it("accepts only an absolute recovery directory when configured", () =>
  {
    expect(() => configFromEnv({ ...valid, CONTROLLER_RECOVERY_DIR: "relative" })).toThrow("CONTROLLER_RECOVERY_DIR");
  });

  it("accepts only an absolute archive directory when configured", () =>
  {
    expect(() => configFromEnv({ ...valid, CONTROLLER_ARCHIVE_DIR: "relative" })).toThrow("CONTROLLER_ARCHIVE_DIR");
    expect(configFromEnv({ ...valid, CONTROLLER_ARCHIVE_DIR: "/var/lib/ezgreen/archive" }).archiveDirectory)
      .toBe("/var/lib/ezgreen/archive");
  });

  it.each(["0.0.0.0", "localhost", "::", "192.168.1.1"])("rejects a non-supported bind host %s", (host) =>
  {
    expect(() => configFromEnv({ ...valid, CONTROLLER_HOST: host })).toThrow("CONTROLLER_HOST");
  });

  it.each(["0", "65536", "1.5", "-1", "3e3", ""])("rejects invalid controller port %s", (value) =>
  {
    expect(() => configFromEnv({ ...valid, CONTROLLER_PORT: value })).toThrow("CONTROLLER_PORT");
  });

  it.each(["https://127.0.0.1:8782", "http://127.0.0.1:0", "http://192.168.1.1", "http://localhost.example.com", "http://user:secret@localhost", "not a url"])(
    "rejects a non-loopback or malformed parser endpoint",
    (url) => expect(() => configFromEnv({ ...valid, PARSER_API_URL: url })).toThrow("PARSER_API_URL"),
  );

  it("requires a non-trivial shared-secret length without exposing its value", () =>
  {
    expect(() => configFromEnv({ ...valid, WEBSITE_SHARED_SECRET: "" })).toThrow("WEBSITE_SHARED_SECRET");
    for(const value of ["too-short", "x".repeat(257), "\u00e9".repeat(32), "x".repeat(31) + "\n"])
    {
      expect(() => configFromEnv({ ...valid, WEBSITE_SHARED_SECRET: value })).toThrow("32 to 256 printable ASCII");
    }
  });

  it("accepts only a separate parser API secret when configured", () =>
  {
    const secret = "parser-secret-".padEnd(32, "p");
    expect(configFromEnv({ ...valid, PARSER_API_SECRET: secret }).parserApiSecret).toBe(secret);
    for(const value of ["short", "x".repeat(257), `${secret} `, valid.WEBSITE_SHARED_SECRET])
      expect(() => configFromEnv({ ...valid, PARSER_API_SECRET: value })).toThrow("PARSER_API_SECRET");
  });

  it("requires the notification secret to be valid and distinct from other secrets", () =>
  {
    const apiSecret = "parser-api-".padEnd(32, "a");
    const notificationSecret = "parser-notification-".padEnd(32, "n");
    expect(configFromEnv({ ...valid, PARSER_API_SECRET: apiSecret, PARSER_NOTIFICATION_SECRET: notificationSecret })
      .parserNotificationSecret).toBe(notificationSecret);
    for(const value of ["short", "x".repeat(257), `${notificationSecret} `, valid.WEBSITE_SHARED_SECRET, apiSecret])
      expect(() => configFromEnv({ ...valid, PARSER_API_SECRET: apiSecret, PARSER_NOTIFICATION_SECRET: value }))
        .toThrow("PARSER_NOTIFICATION_SECRET");
  });

  it("rejects nonlocal database hosts and invalid database ports", () =>
  {
    expect(() => configFromEnv({ ...valid, PGHOST: "example.com" })).toThrow("PGHOST");
    expect(() => configFromEnv({ ...valid, PGHOST: "//remote/socket" })).toThrow("PGHOST");
    expect(() => configFromEnv({ ...valid, PGPORT: "70000" })).toThrow("PGPORT");
    expect(configFromEnv({ ...valid, PGHOST: "/var/run/postgresql" }).database.host).toBe("/var/run/postgresql");
  });
});
