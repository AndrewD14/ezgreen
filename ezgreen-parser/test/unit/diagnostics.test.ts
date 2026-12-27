import { once } from "node:events";
import { request } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDiagnosticsServer, diagnosticsSettingsFromEnv } from "../../src/diagnostics/server.js";

const secret = "parser-api-test-secret-0123456789";

afterEach(() => vi.restoreAllMocks());

describe("parser diagnostics API", () =>
{
  it("is opt-in and requires a separate valid secret and valid port", () =>
  {
    expect(diagnosticsSettingsFromEnv({})).toBeNull();
    expect(diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "0" })).toBeNull();
    expect(diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "1", PARSER_API_SECRET: secret }))
      .toEqual({ port: 8782, secret });
    expect(() => diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "true" })).toThrow("PARSER_API_ENABLED");
    for(const port of ["0", "65536", "1.5", "-1", ""])
      expect(() => diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "1", PARSER_API_PORT: port })).toThrow("PARSER_API_PORT");
    for(const invalid of [undefined, "short", `${secret} `, "x".repeat(257)])
      expect(() => diagnosticsSettingsFromEnv({ PARSER_API_ENABLED: "1", PARSER_API_SECRET: invalid })).toThrow("PARSER_API_SECRET");
    expect(() => diagnosticsSettingsFromEnv({
      PARSER_API_ENABLED: "1", PARSER_API_SECRET: secret, PARSER_NOTIFICATION_SECRET: secret,
    })).toThrow("must differ");
  });

  it("requires exactly one secret and exposes only read-only snapshots", async () =>
  {
    let databaseState: "connected" | "disconnected" | null = null;
    const snapshot = vi.fn(() => ({ boards: [], databaseState }));
    const server = createDiagnosticsServer(secret, snapshot);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    const base = `http://127.0.0.1:${address.port}`;
    try
    {
      expect((await fetch(`${base}/internal/diagnostics`)).status).toBe(401);
      expect((await fetch(`${base}/internal/diagnostics`, {
        headers: { "x-ezgreen-parser-api-secret": "wrong" },
      })).status).toBe(401);
      const duplicate = await new Promise<number | undefined>((resolve, reject) => {
        const req = request({
          hostname: "127.0.0.1", port: address.port, path: "/internal/diagnostics",
          headers: { "x-ezgreen-parser-api-secret": [secret, secret] },
        }, (response) => { response.resume(); resolve(response.statusCode); });
        req.on("error", reject);
        req.end();
      });
      expect(duplicate).toBe(401);
      expect(snapshot).not.toHaveBeenCalled();
      const headers = { "x-ezgreen-parser-api-secret": secret };
      expect((await fetch(`${base}/internal/diagnostics`, { method: "POST", headers })).status).toBe(404);
      expect((await fetch(`${base}/internal/commands`, { method: "POST", headers })).status).toBe(404);
      const first = await fetch(`${base}/internal/diagnostics`, { headers });
      expect(first.status).toBe(200);
      expect(first.headers.get("cache-control")).toBe("no-store");
      expect(await first.json()).toEqual({ boards: [], databaseState: null });
      databaseState = "disconnected";
      expect(await (await fetch(`${base}/internal/diagnostics`, { headers })).json())
        .toEqual({ boards: [], databaseState: "disconnected" });
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reports snapshot failures without exposing internal details", async () =>
  {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const server = createDiagnosticsServer(secret, () => { throw new Error("private diagnostic detail"); });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Expected TCP address");
    try
    {
      const response = await fetch(`http://127.0.0.1:${address.port}/internal/diagnostics`, {
        headers: { "x-ezgreen-parser-api-secret": secret },
      });
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("private diagnostic detail");
      expect(log).toHaveBeenCalledOnce();
    }
    finally
    {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});
