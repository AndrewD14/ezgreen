import { describe, expect, it, vi } from "vitest";
import { createPool } from "../src/db.ts";
import { createServer } from "../src/server.ts";

const secret = "a".repeat(32);
const trusted = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": "12" };

describe("trusted developer identity", () =>
{
  it("denies missing, forged, duplicated, or invalid identity before querying PostgreSQL", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query");
    const app = await createServer(pool, secret);
    try
    {
      for(const headers of [
        {},
        { ...trusted, "x-ezgreen-secret": "wrong" },
        { ...trusted, "x-ezgreen-secret": [secret, secret] },
        { ...trusted, "x-ezgreen-user-id": "0" },
        { ...trusted, "x-ezgreen-user-id": "9223372036854775808" },
        { ...trusted, "x-ezgreen-user-id": ["12", "13"] },
      ])
      {
        const response = await app.inject({ method: "GET", url: "/internal/me", headers });
        expect(response.statusCode).toBe(401);
      }
      expect(query).not.toHaveBeenCalled();
    }
    finally
    {
      await app.close();
    }
  });

  it("loads the current role on every request and ignores client-supplied identity and role data", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query")
      .mockResolvedValueOnce({ rows: [{ developer: true }] })
      .mockResolvedValueOnce({ rows: [{ developer: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error("internal database detail"));
    const app = await createServer(pool, secret);
    try
    {
      const request = { method: "GET" as const, url: "/internal/me?userId=99&role=developer", headers: { ...trusted, "x-role": "developer" } };
      const first = await app.inject(request);
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({ userId: "12" });
      expect(query.mock.calls[0]?.[1]).toEqual(["12"]);
      expect((await app.inject(request)).statusCode).toBe(403);
      expect((await app.inject(request)).statusCode).toBe(403);
      const unavailable = await app.inject(request);
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.body).not.toContain("internal database detail");
      expect(query).toHaveBeenCalledTimes(4);
    }
    finally
    {
      await app.close();
    }
  });

  it("rejects invalid units and reports preference database failures without exposing details", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ developer: true }] });
    const app = await createServer(pool, secret);
    try
    {
      for(const payload of [{}, { unit: "K" }, { unit: "c" }, { unit: 1 }, []])
      {
        const response = await app.inject({ method: "PUT", url: "/internal/me/temperature-unit", headers: trusted, payload });
        expect(response.statusCode).toBe(400);
      }
      expect(query).toHaveBeenCalledTimes(5);
      query.mockResolvedValueOnce({ rows: [{ developer: true }] })
        .mockRejectedValueOnce(new Error("private database detail"));
      const response = await app.inject({ method: "PUT", url: "/internal/me/temperature-unit", headers: trusted, payload: { unit: "C" } });
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain("private database detail");
    }
    finally
    {
      await app.close();
    }
  });
});
