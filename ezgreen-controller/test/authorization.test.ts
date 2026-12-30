import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { createPool } from "../src/db.ts";
import { authorize } from "../src/authorization.ts";
import { createServer } from "../src/server.ts";
import { BoardConfigurationCache } from "../src/parser/configurationCache.ts";

const secret = "a".repeat(32);
const trusted = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": "12" };

describe("trusted identity and roles", () =>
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
      .mockResolvedValueOnce({ rows: [{ allowed: true }] })
      .mockResolvedValueOnce({ rows: [{ allowed: false }] })
      .mockResolvedValueOnce({ rows: [] })
      .mockRejectedValueOnce(new Error("internal database detail"));
    const app = await createServer(pool, secret);
    try
    {
      const request = { method: "GET" as const, url: "/internal/me?userId=99&role=developer", headers: { ...trusted, "x-role": "developer" } };
      const first = await app.inject(request);
      expect(first.statusCode).toBe(200);
      expect(first.json()).toEqual({ userId: "12" });
      expect(query.mock.calls[0]?.[1]).toEqual(["12", "USER"]);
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
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: true }] });
    const app = await createServer(pool, secret);
    try
    {
      for(const payload of [{}, { unit: "K" }, { unit: "c" }, { unit: 1 }, []])
      {
        const response = await app.inject({ method: "PUT", url: "/internal/me/temperature-unit", headers: trusted, payload });
        expect(response.statusCode).toBe(400);
      }
      expect(query).toHaveBeenCalledTimes(5);
      query.mockResolvedValueOnce({ rows: [{ allowed: true }] })
        .mockRejectedValueOnce(new Error("private database detail"));
      const response = await app.inject({ method: "PUT", url: "/internal/me/temperature-unit", headers: trusted, payload: { unit: "C" } });
      expect(response.statusCode).toBe(503);
      expect(response.body).not.toContain("private database detail");
      query.mockResolvedValueOnce({ rows: [{ allowed: true }] })
        .mockRejectedValueOnce(new Error("private alert query detail"));
      const alerts = await app.inject({ method: "GET", url: "/internal/alerts/open", headers: trusted });
      expect(alerts.statusCode).toBe(503);
      expect(alerts.body).not.toContain("private alert query detail");
      query.mockResolvedValueOnce({ rows: [{ allowed: true }] })
        .mockRejectedValueOnce(new Error("private plant update detail"));
      const rename = await app.inject({
        method: "PUT", url: "/internal/plants/1/name", headers: trusted, payload: { name: "Plant" },
      });
      expect(rename.statusCode).toBe(503);
      expect(rename.body).not.toContain("private plant update detail");
      query.mockResolvedValueOnce({ rows: [{ allowed: true }] })
        .mockRejectedValueOnce(new Error("private environment detail"));
      const environment = await app.inject({ method: "GET", url: "/internal/environment/config", headers: trusted });
      expect(environment.statusCode).toBe(503);
      expect(environment.body).not.toContain("private environment detail");
      query.mockResolvedValueOnce({ rows: [{ allowed: true }] })
        .mockRejectedValueOnce(new Error("private plant config detail"));
      const plantConfig = await app.inject({ method: "GET", url: "/internal/plants/config", headers: trusted });
      expect(plantConfig.statusCode).toBe(503);
      expect(plantConfig.body).not.toContain("private plant config detail");
    }
    finally
    {
      await app.close();
    }
  });

  it("requests ADMIN authorization for restricted actions", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: false }] });
    const app = await createServer(pool, secret);
    app.get("/test/admin", async (request, reply) => {
      const userId = await authorize(request, reply, pool, secret, "ADMIN");
      return userId === null ? reply : { userId };
    });
    try
    {
      expect((await app.inject({ method: "GET", url: "/test/admin", headers: trusted })).statusCode).toBe(403);
      expect(query.mock.calls[0]?.[1]).toEqual(["12", "ADMIN"]);
    }
    finally
    {
      await app.close();
    }
  });

  it("allows only ADMIN to forward validated parser tests and their result states", async () =>
  {
    const parserSecret = "p".repeat(32);
    const forwarded: {
      secret: string | undefined; board: string; command?: string; disabled?: boolean;
    }[] = [];
    let maintenanceUnavailable = false;
    const parser = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { board: string; command?: string; disabled?: boolean };
        forwarded.push({ secret: request.headers["x-ezgreen-parser-api-secret"] as string | undefined, ...payload });
        if(request.url === "/internal/command")
        {
          const result = payload.command === "bad"
            ? { status: 400, body: { error: { code: "invalid-command" } } }
            : { status: 200, body: { status: "written" } };
          response.writeHead(result.status, { "content-type": "application/json" });
          response.end(JSON.stringify(result.body));
          return;
        }
        if(request.url === "/internal/maintenance")
        {
          const result = maintenanceUnavailable
            ? { status: 503, body: { error: { code: "unavailable" } } }
            : { status: 200, body: { status: payload.disabled ? "disabled" : "resumed" } };
          response.writeHead(result.status, { "content-type": "application/json" });
          response.end(JSON.stringify(result.body));
          return;
        }
        const results: Record<string, { status: number; body: object }> = {
          "sp;1": { status: 200, body: { status: "reply", message: { kind: "plantMoisture", plant: 1 } } },
          "sp;2": { status: 422, body: { status: "boardError", message: { kind: "error", code: "P007" } } },
          "sp;3": { status: 504, body: { status: "timeout" } },
          "sp;4": { status: 409, body: { status: "disconnected" } },
          bad: { status: 400, body: { error: { code: "invalid-command" } } },
          unavailable: { status: 409, body: { error: { code: "unavailable" } } },
        };
        const result = results[payload.command] ?? results["sp;1"];
        response.writeHead(result.status, { "content-type": "application/json" });
        response.end(JSON.stringify(result.body));
      });
    });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");

    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ id: "7", allowed: true, board_type: "plant" }] });
    const app = await createServer(pool, secret, pool, { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret });
    const publish = vi.spyOn(app.topicHub, "publish").mockResolvedValue();
    const headers = { ...trusted, "x-ezgreen-user-id": "12" };
    const send = (command: string) => app.inject({
      method: "POST", url: "/internal/admin/parser/test", headers, payload: { board: "plant-board", command },
    });
    const sendCommand = (command: string) => app.inject({
      method: "POST", url: "/internal/admin/parser/command", headers, payload: { board: "plant-board", command },
    });
    const sendMaintenance = (disabled: boolean) => app.inject({
      method: "POST", url: "/internal/admin/parser/maintenance", headers, payload: { board: "plant-board", disabled },
    });
    try
    {
      expect((await send("sp;1")).json()).toEqual({ status: "reply", message: { kind: "plantMoisture", plant: 1 } });
      expect((await send("sp;2")).statusCode).toBe(422);
      expect((await send("sp;3")).statusCode).toBe(504);
      expect((await send("sp;4")).statusCode).toBe(409);
      expect((await send("bad")).statusCode).toBe(400);
      expect((await send("unavailable")).statusCode).toBe(409);
      expect(query.mock.calls[0]?.[1]).toEqual(["12", "ADMIN"]);
      expect((await app.inject({
        method: "POST", url: "/internal/admin/parser/test", headers, payload: { board: "plant-board", command: "sp;1", userId: 99 },
      })).statusCode).toBe(400);
      expect((await sendCommand("ap;1;1;1;1;1.2;3.1;40;70")).json()).toEqual({ status: "written" });
      expect((await sendCommand("bad")).statusCode).toBe(400);
      expect((await sendMaintenance(true)).json()).toEqual({ status: "disabled" });
      expect((await sendMaintenance(false)).json()).toEqual({ status: "resumed" });
      maintenanceUnavailable = true;
      const partial = await sendMaintenance(true);
      maintenanceUnavailable = false;
      expect(partial.statusCode).toBe(502);
      expect(partial.json()).toMatchObject({
        status: "partial_failure", persisted: true, maintenanceDisabled: true,
        error: { code: "parser" },
      });
      const maintenanceWrites = query.mock.calls.filter(([statement]) =>
        typeof statement === "string" && statement.includes("UPDATE boards SET maintenance_disabled"));
      expect(maintenanceWrites.map(([, values]) => values)).toEqual([
        ["7", "plant-board", true], ["7", "plant-board", false], ["7", "plant-board", true],
      ]);
      expect(publish.mock.calls).toEqual([
        [["plant", "dashboard"]],
        [["plant", "dashboard"]],
        [["plant", "dashboard"]],
      ]);
      expect(forwarded.every((entry) => entry.secret === parserSecret && entry.board === "plant-board")).toBe(true);

      query.mockResolvedValueOnce({ rows: [{ allowed: false }] });
      expect((await send("sp;1")).statusCode).toBe(403);
      expect(forwarded).toHaveLength(11);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("reloads the board snapshot before asking the parser to resync and reports parser outcomes", async () =>
  {
    const parserSecret = "p".repeat(32);
    const resyncRequests: { board: string; boardId: string }[] = [];
    let parserOutcome: { status: number; body: object } = { status: 202, body: { status: "accepted" } };
    const parser = createHttpServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        if(request.url === "/internal/resync")
          resyncRequests.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { board: string; boardId: string });
        response.writeHead(parserOutcome.status, { "content-type": "application/json" });
        response.end(JSON.stringify(parserOutcome.body));
      });
    });
    parser.listen(0, "127.0.0.1");
    await once(parser, "listening");
    const address = parser.address();
    if(!address || typeof address === "string") throw new Error("Expected parser test server address");

    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    vi.spyOn(pool, "query").mockImplementation(async (text: unknown) =>
      typeof text === "string" && text.includes("FROM boards")
        ? { rows: [{ id: "7", name: "plant-board" }] }
        : { rows: [{ allowed: true }] });
    const cache = new BoardConfigurationCache(pool, null, () => {});
    const order: string[] = [];
    const refresh = vi.fn(async () => {
      order.push("refresh");
      return { boardId: "7", boardType: "plant" as const, commands: ["pt;30\n", "dn\n"], notices: [],
        zoneIdentities: [], moistureIdentities: [], plannedDay: "2026-01-02", staleSchedule: false };
    });
    vi.spyOn(cache, "withBoardLock").mockImplementation(async (_boardId, operation) =>
      operation(refresh as never, () => {}));
    const app = await createServer(pool, secret, pool,
      { url: new URL(`http://127.0.0.1:${address.port}`), secret: parserSecret }, null, pool, cache);
    const requestResync = (id = "7") => app.inject({ method: "POST", url: `/internal/admin/boards/${id}/resync`, headers: trusted });
    try
    {
      parser.on("request", () => order.push("parser"));
      const accepted = await requestResync();
      expect(accepted.statusCode).toBe(202);
      expect(accepted.json()).toEqual({ status: "accepted", boardId: "7", commands: 2 });
      expect(order).toEqual(["refresh", "parser"]);
      expect(resyncRequests).toEqual([{ board: "plant-board", boardId: "7" }]);

      parserOutcome = { status: 409, body: { error: { code: "unavailable", message: "Board is not connected" } } };
      const unavailable = await requestResync();
      expect(unavailable.statusCode).toBe(409);
      expect(unavailable.json()).toEqual({ error: { code: "board-unavailable", message: "Board is unavailable" } });

      refresh.mockRejectedValueOnce(new Error("reload failed"));
      const reloadFailed = await requestResync();
      expect(reloadFailed.statusCode).toBe(503);
      expect(resyncRequests).toHaveLength(2);

      expect((await requestResync("0")).statusCode).toBe(400);
    }
    finally
    {
      await app.close();
      await new Promise<void>((resolve, reject) => parser.close((error) => error ? reject(error) : resolve()));
    }
  });

  it("rejects unapproved Google identities and lets ADMIN approve an identity", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const client = {
      query: vi.fn()
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ count: 1 }] })
        .mockResolvedValueOnce({ rows: [] }),
      release: vi.fn(),
    };
    const connect = vi.spyOn(pool, "connect").mockResolvedValue(client as never);
    const app = await createServer(pool, secret);
    try
    {
      const resolve = await app.inject({
        method: "POST",
        url: "/internal/auth/google/resolve",
        headers: { "x-ezgreen-secret": secret },
        payload: { subject: "google-subject-1", displayName: "Approved User" },
      });
      expect(resolve.statusCode).toBe(403);
      expect(resolve.json()).toEqual({
        error: { code: "identity_not_approved", message: "Google identity is not approved" },
      });
      expect(connect).toHaveBeenCalledOnce();

      const query = vi.spyOn(pool, "query")
        .mockResolvedValueOnce({ rows: [{ allowed: true }] })
        .mockResolvedValueOnce({ rows: [{ id: "12" }] })
        .mockResolvedValueOnce({ rows: [] });
      const approved = await app.inject({
        method: "POST",
        url: "/internal/admin/users/12/google-identity",
        headers: trusted,
        payload: { subject: "google-subject-1" },
      });
      expect(approved.statusCode).toBe(200);
      expect(approved.json()).toEqual({ userId: "12", approved: true });
      expect(query.mock.calls[0]?.[1]).toEqual(["12", "ADMIN"]);
    }
    finally
    {
      await app.close();
    }
  });
});
