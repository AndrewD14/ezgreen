import type { FastifyReply, FastifyRequest } from "fastify";

export type ControllerErrorCode =
  | "validation"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "database_unavailable"
  | "parser"
  | "parser_unavailable"
  | "board_unavailable"
  | "board_error"
  | "no_reply"
  | "partial_failure";

export type ControllerActionStatus =
  | "accepted"
  | "written"
  | "confirmed"
  | "board_error"
  | "no_reply"
  | "partial_failure";

export interface ControllerError
{
  code: ControllerErrorCode;
  message: string;
}

export interface ControllerErrorEnvelope
{
  error: ControllerError;
}

export type ControllerActionResult<T extends Record<string, unknown> = Record<string, unknown>> =
  | ({ status: "accepted" } & T)
  | ({ status: "written" } & T)
  | ({ status: "confirmed" } & T)
  | ({ status: "board_error"; boardError: Record<string, unknown> } & T)
  | ({ status: "no_reply"; reason: "timeout" | "disconnected" } & T)
  | ({ status: "partial_failure"; persisted: boolean | null; error: ControllerError } & T);

export function errorEnvelope(code: ControllerErrorCode, message: string): ControllerErrorEnvelope
{
  return { error: { code, message } };
}

export function sendControllerError(
  reply: FastifyReply,
  statusCode: number,
  code: ControllerErrorCode,
  message: string,
): FastifyReply
{
  return reply.code(statusCode).send(errorEnvelope(code, message));
}

export function validationError(reply: FastifyReply, message = "Invalid request"): FastifyReply
{
  return sendControllerError(reply, 400, "validation", message);
}

export function unauthorizedError(reply: FastifyReply, message = "Trusted identity is required"): FastifyReply
{
  return sendControllerError(reply, 401, "unauthorized", message);
}

export function forbiddenError(reply: FastifyReply, message = "Permission denied"): FastifyReply
{
  return sendControllerError(reply, 403, "forbidden", message);
}

export function parserUnavailableError(reply: FastifyReply, message = "Parser operation is unavailable"): FastifyReply
{
  return sendControllerError(reply, 503, "parser_unavailable", message);
}

export function boardUnavailableError(reply: FastifyReply, message = "Board is unavailable"): FastifyReply
{
  return sendControllerError(reply, 409, "board_unavailable", message);
}

export function boardErrorResult(
  reply: FastifyReply,
  boardError: Record<string, unknown>,
  persisted: boolean | null = null,
): FastifyReply
{
  return reply.code(422).send({
    status: "board_error",
    persisted,
    boardError,
  });
}

export function noReplyResult(
  reply: FastifyReply,
  reason: "timeout" | "disconnected",
  persisted: boolean | null = null,
): FastifyReply
{
  return reply.code(reason === "timeout" ? 504 : 409).send({
    status: "no_reply",
    persisted,
    reason,
  });
}

export function partialFailureResult(
  reply: FastifyReply,
  code: ControllerErrorCode,
  message: string,
  persisted: boolean | null,
  details?: Record<string, unknown>,
): FastifyReply
{
  return reply.code(502).send({
    status: "partial_failure",
    persisted,
    error: { code, message },
    ...details,
  });
}

export function writtenResult(details?: Record<string, unknown>): Record<string, unknown>
{
  return { status: "written", persisted: true, ...details };
}

export function confirmedResult(details?: Record<string, unknown>): Record<string, unknown>
{
  return { status: "confirmed", persisted: true, ...details };
}

export function databaseConnectionFailure(error: unknown): boolean
{
  if(!(error instanceof Error)) return false;
  if(error.message === "Connection terminated unexpectedly" ||
    error.message === "Connection terminated due to connection timeout") return true;
  if(!("code" in error) || typeof error.code !== "string") return false;
  return error.code.startsWith("08") ||
    ["ECONNREFUSED", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EHOSTUNREACH", "ENOTFOUND",
      "57P01", "57P02", "57P03", "57P04"].includes(error.code);
}

export async function databaseFailure(request: FastifyRequest, reply: FastifyReply, error: unknown): Promise<void>
{
  request.log.error({ code: databaseErrorCode(error) }, "Database operation failed");
  await sendControllerError(reply, 503, "database_unavailable", "Database operation failed");
}

export function databaseErrorCode(error: unknown): string
{
  return error instanceof Error && "code" in error && typeof error.code === "string" &&
    /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : "UNKNOWN";
}
