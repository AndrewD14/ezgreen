import type pg from "pg";
import { parserStatus, storeParserStatus, type ParserStatus } from "./parserStatus.ts";

export interface InitializationNotification extends ParserStatus
{
  eventId: string;
  type: "status";
  component: "initialization";
  board: string;
  state: "initialized" | "failed";
  message: string | null;
  notices: string[];
  at: string;
}

export function initializationNotification(value: unknown): InitializationNotification | null
{
  const event = parserStatus(value);
  if(!event || event.component !== "initialization" || (event.state !== "initialized" && event.state !== "failed") ||
    (event.state === "initialized") !== (event.message === null)) return null;
  return { ...event, component: "initialization", state: event.state };
}

export class InitializationBoardNotFound extends Error {}

export function storeInitializationStatus(pool: pg.Pool, event: InitializationNotification): Promise<boolean>
{
  return storeParserStatus(pool, event, "initialization", () => new InitializationBoardNotFound("Board is not configured"));
}
