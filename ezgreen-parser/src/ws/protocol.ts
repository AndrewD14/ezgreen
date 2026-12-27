// Wire format between ezgreen-parser (server) and the web server (client).
// Data lives in Postgres; the socket only says which table changed and carries live
// device status (which has no table). Copy this file into the web project as-is.

export type WireStatus = "disconnected" | "connecting" | "connected" | "error";

/** Tables the web server reads; names match sql/schema.sql. */
export type WireTable = "readings" | "unparsed_messages" | "connection_events";

export interface WireDevice
{
  device: string;
  path: string;
  status: WireStatus;
  /** True once the device has connected at least once since the parser started. */
  wasConnected: boolean;
}

/** parser -> web */
export type ServerMessage =
  | { type: "devices"; devices: WireDevice[] }
  | { type: "status"; device: WireDevice }
  | { type: "invalidate"; table: WireTable; device: string }
  | { type: "sendResult"; id: string; ok: boolean; error?: string };

/** web -> parser */
export type ClientMessage =
  | { type: "send"; id: string; device: string; command: string };
