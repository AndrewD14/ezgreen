import type pg from "pg";
import type WebSocket from "ws";
import { hasRole, validDatabaseId } from "./authorization.ts";
import { databaseConnectionFailure } from "./errors.ts";

interface Subscriber
{
  socket: WebSocket;
  userId: string;
  topics: Set<string>;
  pending: Promise<void>;
  queued: number;
  authorization: Promise<boolean> | null;
  adminAuthorization: Promise<"allowed" | "forbidden" | "unavailable"> | null;
  outageNotified: boolean;
}

function validTopic(topic: unknown): topic is string
{
  if(typeof topic !== "string") return false;
  if(["dashboard", "plant", "environment", "alert", "diagnostics"].includes(topic)) return true;
  return topic.startsWith("plant/") && validDatabaseId(topic.slice(6));
}

/** Manages the controller-to-website side of authorized refresh subscriptions. */
export class TopicHub
{
  private readonly subscribers = new Set<Subscriber>();
  private readonly timer: NodeJS.Timeout;
  private readonly pool: pg.Pool;
  private readonly report: (message: string) => void;
  private checking = false;

  constructor(pool: pg.Pool, report: (message: string) => void)
  {
    this.pool = pool;
    this.report = report;
    this.timer = setInterval(() => {
      void this.revalidate().catch(() => this.report("Subscription revalidation failed"));
    }, 5000);
    this.timer.unref();
  }

  attach(socket: WebSocket, userId: string): void
  {
    const subscriber: Subscriber = {
      socket, userId, topics: new Set(), pending: Promise.resolve(), queued: 0, authorization: null,
      adminAuthorization: null, outageNotified: false,
    };
    this.subscribers.add(subscriber);
    socket.on("close", () => this.subscribers.delete(subscriber));
    socket.on("error", () => {
      this.report("Subscription socket error");
      socket.terminate();
    });
    socket.on("message", (data, binary) => {
      if(subscriber.queued >= 64)
      {
        this.report("Subscription client sent too many pending messages");
        socket.terminate();
        return;
      }
      subscriber.queued++;
      subscriber.pending = subscriber.pending.then(() => this.message(subscriber, data, binary)).catch(() => {
        this.report("Subscription processing failed");
        socket.close(1011, "Subscription processing failed");
      }).finally(() => { subscriber.queued--; });
    });
  }

  async publish(topics: readonly string[], resourceId?: string): Promise<void>
  {
    if(!topics.every(validTopic) || (resourceId !== undefined && !validDatabaseId(resourceId)))
      throw new Error("Invalid refresh topic or resource ID");
    const unique = [...new Set(topics)];
    await Promise.all([...this.subscribers].map(async (subscriber) => {
      if(!unique.some((topic) => subscriber.topics.has(topic))) return;
      if(!await this.authorized(subscriber)) return;
      if(unique.includes("diagnostics") && subscriber.topics.has("diagnostics"))
      {
        const admin = await this.authorizedAdmin(subscriber);
        if(admin === "unavailable") return;
        if(admin === "forbidden" && subscriber.topics.has("diagnostics")) this.revokeDiagnostics(subscriber);
      }
      for(const topic of unique)
      {
        if(subscriber.topics.has(topic))
          this.send(subscriber, { type: "refresh", topic, ...(resourceId === undefined ? {} : { resourceId }) });
      }
    }));
  }

  async revalidate(): Promise<void>
  {
    if(this.checking) return;
    this.checking = true;
    try
    {
      await Promise.all([...this.subscribers].map(async (subscriber) => {
        if(!await this.authorized(subscriber) || !subscriber.topics.has("diagnostics")) return;
        if(await this.authorizedAdmin(subscriber) === "forbidden" && subscriber.topics.has("diagnostics"))
          this.revokeDiagnostics(subscriber);
      }));
    }
    finally { this.checking = false; }
  }

  reportDatabaseFailure(error: unknown): void
  {
    if(!databaseConnectionFailure(error)) return;
    for(const subscriber of this.subscribers) this.notifyOutage(subscriber);
  }

  async reportParserPersistenceFailure(board: string, eventId: string): Promise<void>
  {
    await Promise.all([...this.subscribers].map(async (subscriber) => {
      if(!subscriber.topics.has("alert") || !await this.authorized(subscriber)) return;
      this.send(subscriber, { type: "parser_persistence_failed", board, eventId });
    }));
  }

  close(): void
  {
    clearInterval(this.timer);
    for(const subscriber of this.subscribers) subscriber.socket.terminate();
    this.subscribers.clear();
  }

  private async message(subscriber: Subscriber, data: WebSocket.RawData, binary: boolean): Promise<void>
  {
    if(binary) return this.send(subscriber, { type: "error", code: "validation" });
    let value: unknown;
    try
    {
      const buffer = Array.isArray(data) ? Buffer.concat(data) : data instanceof ArrayBuffer ? Buffer.from(data) : data;
      value = JSON.parse(buffer.toString("utf8"));
    }
    catch(error)
    {
      if(!(error instanceof SyntaxError)) throw error;
      return this.send(subscriber, { type: "error", code: "validation" });
    }
    if(!value || typeof value !== "object" || Array.isArray(value))
      return this.send(subscriber, { type: "error", code: "validation" });
    if(!("type" in value) || !("topics" in value) || !Array.isArray(value.topics) ||
      Object.keys(value).some((key) => key !== "type" && key !== "topics") ||
      (value.type !== "subscribe" && value.type !== "unsubscribe") ||
      value.topics.length < 1 || value.topics.length > 64 || !value.topics.every(validTopic))
      return this.send(subscriber, { type: "error", code: "validation" });
    const topics: string[] = [...new Set(value.topics)];
    if(value.type === "subscribe")
    {
      if(!await this.authorized(subscriber)) return;
      if(topics.includes("diagnostics"))
      {
        const admin = await this.authorizedAdmin(subscriber);
        if(admin === "unavailable") return;
        if(admin === "forbidden")
        {
          this.revokeDiagnostics(subscriber);
          return;
        }
      }
      if(new Set([...subscriber.topics, ...topics]).size > 64)
        return this.send(subscriber, { type: "error", code: "validation" });
      for(const topic of topics) subscriber.topics.add(topic);
    }
    else for(const topic of topics) subscriber.topics.delete(topic);
    this.send(subscriber, { type: value.type === "subscribe" ? "subscribed" : "unsubscribed", topics });
  }

  private authorized(subscriber: Subscriber): Promise<boolean>
  {
    if(subscriber.authorization) return subscriber.authorization;
    const pending = this.checkAuthorization(subscriber);
    subscriber.authorization = pending;
    void pending.then(() => {
      if(subscriber.authorization === pending) subscriber.authorization = null;
    }, () => {
      if(subscriber.authorization === pending) subscriber.authorization = null;
    });
    return pending;
  }

  private async checkAuthorization(subscriber: Subscriber): Promise<boolean>
  {
    if(!this.subscribers.has(subscriber)) return false;
    try
    {
      const allowed = await hasRole(this.pool, subscriber.userId, "USER");
      if(!this.subscribers.has(subscriber)) return false;
      if(!allowed)
      {
        subscriber.topics.clear();
        subscriber.socket.close(1008, "Permission revoked");
        this.subscribers.delete(subscriber);
        return false;
      }
      subscriber.outageNotified = false;
      return true;
    }
    catch(error)
    {
      this.report("Subscription authorization failed");
      if(databaseConnectionFailure(error))
      {
        this.notifyOutage(subscriber);
      }
      else this.send(subscriber, { type: "error", code: "authorization_unavailable" });
      return false;
    }
  }

  private authorizedAdmin(subscriber: Subscriber): Promise<"allowed" | "forbidden" | "unavailable">
  {
    if(subscriber.adminAuthorization) return subscriber.adminAuthorization;
    const pending = this.checkAdminAuthorization(subscriber);
    subscriber.adminAuthorization = pending;
    void pending.then(() => {
      if(subscriber.adminAuthorization === pending) subscriber.adminAuthorization = null;
    }, () => {
      if(subscriber.adminAuthorization === pending) subscriber.adminAuthorization = null;
    });
    return pending;
  }

  private async checkAdminAuthorization(subscriber: Subscriber): Promise<"allowed" | "forbidden" | "unavailable">
  {
    if(!this.subscribers.has(subscriber)) return "unavailable";
    try
    {
      const allowed = await hasRole(this.pool, subscriber.userId, "ADMIN");
      if(!this.subscribers.has(subscriber)) return "unavailable";
      return allowed ? "allowed" : "forbidden";
    }
    catch(error)
    {
      this.report("Subscription authorization failed");
      if(databaseConnectionFailure(error)) this.notifyOutage(subscriber);
      else this.send(subscriber, { type: "error", code: "authorization_unavailable" });
      return "unavailable";
    }
  }

  private revokeDiagnostics(subscriber: Subscriber): void
  {
    subscriber.topics.delete("diagnostics");
    this.send(subscriber, { type: "error", code: "forbidden" });
  }

  private notifyOutage(subscriber: Subscriber): void
  {
    if(subscriber.outageNotified) return;
    subscriber.outageNotified = true;
    this.send(subscriber, { type: "database_unavailable" });
  }

  private send(subscriber: Subscriber, message: object): void
  {
    if(!this.subscribers.has(subscriber) || subscriber.socket.readyState !== 1) return;
    if(subscriber.socket.bufferedAmount > 1024 * 1024)
    {
      this.report("Subscription client is not keeping up");
      subscriber.socket.terminate();
      return;
    }
    try { subscriber.socket.send(JSON.stringify(message)); }
    catch
    {
      this.report("Subscription send failed");
      subscriber.socket.terminate();
    }
  }
}
