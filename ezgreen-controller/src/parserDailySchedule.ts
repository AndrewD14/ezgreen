import type pg from "pg";
import { parserStatus, storeParserStatus, type ParserStatus } from "./parserStatus.ts";

export interface DailyScheduleNotification extends ParserStatus
{
  eventId: string;
  type: "status";
  component: "dailySchedule";
  board: string;
  state: "updated" | "failed";
  message: string | null;
  notices: string[];
  at: string;
}

export function dailyScheduleNotification(value: unknown): DailyScheduleNotification | null
{
  const event = parserStatus(value);
  if(!event || event.component !== "dailySchedule" || (event.state !== "updated" && event.state !== "failed") ||
    (event.state === "updated") !== (event.message === null)) return null;
  return { ...event, component: "dailySchedule", state: event.state };
}

export class DailyScheduleBoardNotFound extends Error {}

export function storeDailyScheduleStatus(pool: pg.Pool, event: DailyScheduleNotification): Promise<boolean>
{
  return storeParserStatus(pool, event, "daily_schedule",
    () => new DailyScheduleBoardNotFound("Environmental board is not configured"));
}
