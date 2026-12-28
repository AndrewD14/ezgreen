import { once } from "node:events";
import { createServer } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { checkNetwork, parseArguments, probe, resultCode } from "../scripts/check-network.mjs";

describe("network isolation check", () =>
{
  it("requires a non-loopback address and distinct valid ports", () =>
  {
    expect(parseArguments(["192.0.2.1", "443", "8781", "8782", "5432"])).toEqual({
      host: "192.0.2.1", website: 443, controller: 8781, parser: 8782, postgres: 5432,
    });
    for(const host of ["localhost", "127.0.0.2", "::1", "::ffff:127.0.0.1", "0.0.0.0", "::"])
      expect(() => parseArguments([host, "443", "8781", "8782", "5432"])).toThrow();
    expect(() => parseArguments(["192.0.2.1", "443", "8781", "8781", "5432"])).toThrow();
    expect(() => parseArguments(["192.0.2.1", "443", "8781", "8782", "65536"])).toThrow();
  });

  it("requires a reachable control before checking internal services", async () =>
  {
    const options = parseArguments(["192.0.2.1", "443", "8781", "8782", "5432"]);
    const unavailable = vi.fn().mockResolvedValue("timeout");
    expect(await checkNetwork(options, unavailable)).toEqual({ control: "timeout", services: null });
    expect(unavailable).toHaveBeenCalledTimes(1);
    const connection = vi.fn(async (_host, port) => port === 443 ? "open" : port === 8782 ? "open" : "refused");
    expect(await checkNetwork(options, connection)).toEqual({
      control: "open", services: { controller: "refused", parser: "open", postgres: "refused" },
    });
  });

  it("reports exposed ports and inconclusive errors rather than success", () =>
  {
    expect(resultCode({ control: "timeout", services: null })).toBe(2);
    expect(resultCode({ control: "open", services: { controller: "open", parser: "refused", postgres: "timeout" } })).toBe(1);
    expect(resultCode({ control: "open", services: { controller: "refused", parser: "error:ENETUNREACH", postgres: "timeout" } })).toBe(2);
    expect(resultCode({ control: "open", services: { controller: "refused", parser: "timeout", postgres: "refused" } })).toBe(0);
  });

  it("distinguishes an accepting port from a refused port", async () =>
  {
    const server = createServer();
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if(!address || typeof address === "string") throw new Error("Missing test server address");
    try { expect(await probe("127.0.0.1", address.port)).toBe("open"); }
    finally { await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())); }
    expect(await probe("127.0.0.1", address.port)).toBe("refused");
  });
});
