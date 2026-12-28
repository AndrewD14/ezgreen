import { once } from "node:events";
import { randomUUID } from "node:crypto";
import WebSocket from "ws";
import { describe, expect, it, vi } from "vitest";
import { createPool } from "../src/db.ts";
import { createServer } from "../src/server.ts";

const secret = "website-secret-".padEnd(32, "w");
const headers = { "x-ezgreen-secret": secret, "x-ezgreen-user-id": "1" };

async function exchange(socket: WebSocket, message: object): Promise<unknown>
{
  const received = once(socket, "message");
  socket.send(JSON.stringify(message));
  const [data] = await received;
  return JSON.parse(data.toString());
}

describe("authorized topic subscriptions", () =>
{
  it("authenticates, validates, routes narrowly, and unsubscribes", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: true }] });
    const app = await createServer(pool, secret);
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const connect = async (identity?: Record<string, string | string[]>): Promise<WebSocket> => {
        const socket = new WebSocket(`${address}/internal/subscriptions`, { headers: identity });
        await once(socket, "open");
        return socket;
      };
      expect((await app.inject({ method: "GET", url: "/internal/subscriptions" })).statusCode).toBe(401);
      await expect(connect()).rejects.toThrow("401");
      expect(query).not.toHaveBeenCalled();
      await expect(connect({ ...headers, "x-ezgreen-secret": "wrong" })).rejects.toThrow("401");
      await expect(connect({ ...headers, "x-ezgreen-secret": [secret, secret] })).rejects.toThrow("401");
      expect(query).not.toHaveBeenCalled();
      query.mockResolvedValueOnce({ rows: [{ allowed: false }] });
      await expect(connect(headers)).rejects.toThrow("403");
      const first = await connect(headers);
      const second = await connect({ ...headers, "x-ezgreen-user-id": "2" });
      expect(await exchange(first, { type: "subscribe", topics: ["plant", "plant/1"] }))
        .toEqual({ type: "subscribed", topics: ["plant", "plant/1"] });
      expect(await exchange(second, { type: "subscribe", topics: ["plant/2"] }))
        .toEqual({ type: "subscribed", topics: ["plant/2"] });
      expect(await exchange(first, { type: "subscribe", topics: ["plant/0"] }))
        .toEqual({ type: "error", code: "validation" });
      const unrelated = vi.fn();
      second.on("message", unrelated);
      const messages: unknown[] = [];
      const record = (data: WebSocket.RawData): void => { messages.push(JSON.parse(data.toString())); };
      first.on("message", record);
      await app.topicHub.publish(["plant", "plant/1"], "1");
      await vi.waitFor(() => expect(messages).toEqual([
        { type: "refresh", topic: "plant", resourceId: "1" },
        { type: "refresh", topic: "plant/1", resourceId: "1" },
      ]));
      first.off("message", record);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unrelated).not.toHaveBeenCalled();
      expect(await exchange(first, { type: "unsubscribe", topics: ["plant/1"] }))
        .toEqual({ type: "unsubscribed", topics: ["plant/1"] });
      const received = vi.fn();
      first.on("message", received);
      await app.topicHub.publish(["plant/1"]);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(received).not.toHaveBeenCalled();
      await expect(app.topicHub.publish(["plant/0"])).rejects.toThrow("Invalid refresh");
      first.terminate();
      second.terminate();
    }
    finally { await app.close(); }
  });

  it("revokes existing subscriptions and reports a database outage only once until recovery", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: true }] });
    const app = await createServer(pool, secret);
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const client = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(client, "open");
      expect(await exchange(client, { type: "subscribe", topics: ["alert"] }))
        .toEqual({ type: "subscribed", topics: ["alert"] });
      const outage = Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
      query.mockRejectedValue(outage);
      const firstNotice = once(client, "message");
      await app.topicHub.revalidate();
      expect(JSON.parse((await firstNotice)[0].toString())).toEqual({ type: "database_unavailable" });
      const duplicates = vi.fn();
      client.on("message", duplicates);
      await app.topicHub.revalidate();
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(duplicates).not.toHaveBeenCalled();
      query.mockResolvedValue({ rows: [{ allowed: true }] });
      await app.topicHub.revalidate();
      query.mockRejectedValue(outage);
      const nextNotice = once(client, "message");
      await app.topicHub.revalidate();
      expect(JSON.parse((await nextNotice)[0].toString())).toEqual({ type: "database_unavailable" });
      query.mockResolvedValue({ rows: [{ allowed: false }] });
      const closed = once(client, "close");
      await app.topicHub.revalidate();
      const [code] = await closed;
      expect(code).toBe(1008);
    }
    finally { await app.close(); }
  });

  it("reports parser write connection failures immediately without claiming a non-outage failure is an outage", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: true }] });
    const connect = vi.spyOn(pool, "connect");
    const parserSecret = "p".repeat(32);
    const app = await createServer(pool, secret, pool, null, parserSecret);
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const client = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(client, "open");
      await exchange(client, { type: "subscribe", topics: ["alert"] });
      const messages: unknown[] = [];
      client.on("message", (data) => messages.push(JSON.parse(data.toString())));
      const submit = () => app.inject({
        method: "POST", url: "/internal/parser/events", headers: { "x-ezgreen-parser-secret": parserSecret },
        payload: { eventId: randomUUID(), type: "connection",
          record: { device: "board", path: "port", event: "connected", at: "2026-01-01T00:00:00.000Z" } },
      });
      connect.mockRejectedValue(Object.assign(new Error("constraint failure"), { code: "23514" }));
      const failed = await submit();
      expect(failed.statusCode).toBe(503);
      expect(failed.json().error.code).toBe("event_processing_failed");
      expect(messages).toEqual([]);
      connect.mockRejectedValue(Object.assign(new Error("offline"), { code: "ECONNREFUSED" }));
      const unavailable = await submit();
      expect(unavailable.statusCode).toBe(503);
      expect(unavailable.json().error.code).toBe("database_unavailable");
      await vi.waitFor(() => expect(messages).toEqual([{ type: "database_unavailable" }]));
      expect((await submit()).statusCode).toBe(503);
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(messages).toHaveLength(1);
      await app.topicHub.revalidate();
      expect((await submit()).statusCode).toBe(503);
      await vi.waitFor(() => expect(messages).toHaveLength(2));
      expect(messages[1]).toEqual({ type: "database_unavailable" });
    }
    finally { await app.close(); }
  });

  it("restricts transient persistence errors to currently authorized alert subscribers", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: true }] });
    const app = await createServer(pool, secret);
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const alert = new WebSocket(`${address}/internal/subscriptions`, { headers });
      const plant = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { ...headers, "x-ezgreen-user-id": "2" } });
      await Promise.all([once(alert, "open"), once(plant, "open")]);
      await Promise.all([exchange(alert, { type: "subscribe", topics: ["alert"] }),
        exchange(plant, { type: "subscribe", topics: ["plant"] })]);
      const otherMessages = vi.fn();
      plant.on("message", otherMessages);
      const eventId = randomUUID();
      const received = once(alert, "message");
      await app.topicHub.reportParserPersistenceFailure("board", eventId);
      expect(JSON.parse((await received)[0].toString()))
        .toEqual({ type: "parser_persistence_failed", board: "board", eventId });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(otherMessages).not.toHaveBeenCalled();
      query.mockResolvedValue({ rows: [{ allowed: false }] });
      const closed = once(alert, "close");
      await app.topicHub.reportParserPersistenceFailure("board", eventId);
      expect((await closed)[0]).toBe(1008);
    }
    finally { await app.close(); }
  });

  it("allows only ADMIN diagnostics subscriptions and revokes them without dropping USER topics", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    let admin = true;
    let adminOffline = false;
    vi.spyOn(pool, "query").mockImplementation(async (_sql, values) => {
      if(values?.[1] === "ADMIN" && adminOffline)
        throw Object.assign(new Error("offline"), { code: "ECONNREFUSED" });
      return { rows: [{ allowed: values?.[1] !== "ADMIN" || (values?.[0] === "1" && admin) }] };
    });
    const app = await createServer(pool, secret);
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const first = new WebSocket(`${address}/internal/subscriptions`, { headers });
      const second = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { ...headers, "x-ezgreen-user-id": "2" } });
      await Promise.all([once(first, "open"), once(second, "open")]);
      expect(await exchange(first, { type: "subscribe", topics: ["diagnostics", "plant"] }))
        .toEqual({ type: "subscribed", topics: ["diagnostics", "plant"] });
      expect(await exchange(second, { type: "subscribe", topics: ["diagnostics", "plant"] }))
        .toEqual({ type: "error", code: "forbidden" });
      expect(await exchange(second, { type: "subscribe", topics: ["plant"] }))
        .toEqual({ type: "subscribed", topics: ["plant"] });
      const unrelated = vi.fn();
      second.on("message", unrelated);
      const message = once(first, "message");
      await app.topicHub.publish(["diagnostics"]);
      expect(JSON.parse((await message)[0].toString())).toEqual({ type: "refresh", topic: "diagnostics" });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(unrelated).not.toHaveBeenCalled();

      adminOffline = true;
      const outage = once(first, "message");
      await app.topicHub.publish(["diagnostics"]);
      expect(JSON.parse((await outage)[0].toString())).toEqual({ type: "database_unavailable" });
      adminOffline = false;
      admin = false;
      const revoked = once(first, "message");
      await app.topicHub.revalidate();
      expect(JSON.parse((await revoked)[0].toString())).toEqual({ type: "error", code: "forbidden" });
      const firstMessages: object[] = [];
      first.on("message", (data) => firstMessages.push(JSON.parse(data.toString())));
      await app.topicHub.publish(["diagnostics", "plant"]);
      await vi.waitFor(() => expect(firstMessages).toEqual([{ type: "refresh", topic: "plant" }]));
      expect(first.readyState).toBe(WebSocket.OPEN);
      await vi.waitFor(() => expect(unrelated).toHaveBeenCalledOnce());
    }
    finally { await app.close(); }
  });

  it("does not report a diagnostics revocation after the client unsubscribes during a role check", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    let block = false;
    let release!: (value: { rows: { allowed: boolean }[] }) => void;
    const pending = new Promise<{ rows: { allowed: boolean }[] }>((resolve) => { release = resolve; });
    const query = vi.spyOn(pool, "query").mockImplementation(async (_sql, values) => {
      if(block && values?.[1] === "ADMIN") return pending;
      return { rows: [{ allowed: true }] };
    });
    const app = await createServer(pool, secret);
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const socket = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(socket, "open");
      await exchange(socket, { type: "subscribe", topics: ["diagnostics"] });
      block = true;
      const before = query.mock.calls.length;
      const publishing = app.topicHub.publish(["diagnostics"]);
      await vi.waitFor(() => expect(query.mock.calls.length).toBeGreaterThanOrEqual(before + 2));
      expect(await exchange(socket, { type: "unsubscribe", topics: ["diagnostics"] }))
        .toEqual({ type: "unsubscribed", topics: ["diagnostics"] });
      const extra = vi.fn();
      socket.on("message", extra);
      release({ rows: [{ allowed: false }] });
      await publishing;
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(extra).not.toHaveBeenCalled();
    }
    finally
    {
      release({ rows: [{ allowed: false }] });
      await app.close();
    }
  });

  it("continues revalidating other subscribers while one role query is stalled", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    const query = vi.spyOn(pool, "query").mockResolvedValue({ rows: [{ allowed: true }] });
    const app = await createServer(pool, secret);
    let release!: (value: { rows: { allowed: boolean }[] }) => void;
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const first = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(first, "open");
      const second = new WebSocket(`${address}/internal/subscriptions`,
        { headers: { ...headers, "x-ezgreen-user-id": "2" } });
      await once(second, "open");
      await Promise.all([exchange(first, { type: "subscribe", topics: ["alert"] }),
        exchange(second, { type: "subscribe", topics: ["alert"] })]);
      const pending = new Promise<{ rows: { allowed: boolean }[] }>((resolve) => { release = resolve; });
      query.mockReturnValueOnce(pending).mockResolvedValueOnce({ rows: [{ allowed: false }] });
      const closed = once(second, "close");
      const checking = app.topicHub.revalidate();
      expect((await closed)[0]).toBe(1008);
      release({ rows: [{ allowed: true }] });
      await checking;
    }
    finally
    {
      if(release) release({ rows: [{ allowed: true }] });
      await app.close();
    }
  });

  it("disconnects a client that floods pending subscription requests", async () =>
  {
    const pool = createPool({ host: "127.0.0.1", port: 5432, database: "unused", user: "unused", password: "unused" });
    let release!: (value: { rows: { allowed: boolean }[] }) => void;
    const pending = new Promise<{ rows: { allowed: boolean }[] }>((resolve) => { release = resolve; });
    vi.spyOn(pool, "query").mockResolvedValueOnce({ rows: [{ allowed: true }] }).mockReturnValue(pending);
    const app = await createServer(pool, secret);
    try
    {
      const address = (await app.listen({ host: "127.0.0.1", port: 0 })).replace("http:", "ws:");
      const client = new WebSocket(`${address}/internal/subscriptions`, { headers });
      await once(client, "open");
      const closed = once(client, "close");
      for(let i = 0; i < 65; i++) client.send(JSON.stringify({ type: "subscribe", topics: ["plant"] }));
      await closed;
    }
    finally
    {
      release({ rows: [{ allowed: true }] });
      await app.close();
    }
  });
});
