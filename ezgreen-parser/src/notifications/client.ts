import { randomUUID } from "node:crypto";
import type { ErrorMessage, ParsedMessage } from "../serial/serialProtocol.js";
import type { SerialDeviceStatus } from "../serial/serialUsb.js";
import type { TemperatureScheduleObservation } from "../scheduleObservation.js";

export type ParserNotification = (
  | { type: "change"; board: string; kind: string; key: string; item: ParsedMessage | { reason: string; path: string } | { event: "connected" | "disconnected"; path: string }; at: string }
  | { type: "alert"; source: "board" | "database" | "serial"; board: string; message: string; kind: string; key: string; at: string;
      detail?: ParsedMessage | (ErrorMessage & { sensorId: number | null }) }
  | { type: "status"; component: "board"; board: string; state: SerialDeviceStatus; path: string; wasConnected: boolean; at: string }
  | { type: "status"; component: "controller"; state: "connected" | "disconnected"; at: string }
  | { type: "status"; component: "initialization"; board: string; state: "initialized" | "failed";
      message: string | null; notices: string[]; at: string; boardId?: string; scheduleObservation?: TemperatureScheduleObservation }
  | { type: "status"; component: "dailySchedule"; board: string; state: "updated" | "failed";
      message: string | null; notices: string[]; at: string; boardId?: string; scheduleObservation?: TemperatureScheduleObservation }
) & { eventId?: string };

export interface NotificationPublisher
{
  send(event: ParserNotification): Promise<void> | void;
}

export class NotificationClient implements NotificationPublisher
{
  private readonly url: URL;
  private readonly secret: string;

  constructor(address: string, secret: string | undefined, private readonly timeoutMs = 1000)
  {
    const url = new URL(address);

    if(url.protocol !== "http:" || url.username || url.password || url.hash ||
       !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
    {
      throw new Error("Controller notification URL must be an HTTP loopback address without credentials or fragment");
    }
    if(!secret || !/^[\x21-\x7e]{32,256}$/.test(secret))
    {
      throw new Error("PARSER_NOTIFICATION_SECRET must contain 32 to 256 printable ASCII characters without spaces");
    }
    if(!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new Error("Notification timeout must be a positive integer");
    if(url.hostname === "localhost") url.hostname = "127.0.0.1";
    this.url = url;
    this.secret = secret;
  }

  async send(event: ParserNotification): Promise<void>
  {
    const response = await fetch(this.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ezgreen-parser-secret": this.secret },
      body: JSON.stringify({ ...event, eventId: event.eventId ?? randomUUID() }),
      redirect: "error",
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if(response.body) await response.body.cancel();
    if(!response.ok) throw new Error(`Controller returned HTTP ${response.status}`);
  }
}
