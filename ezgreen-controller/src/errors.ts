import type { FastifyReply, FastifyRequest } from "fastify";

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
  const code = error instanceof Error && "code" in error && typeof error.code === "string" &&
    /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : "UNKNOWN";
  request.log.error({ code }, "Database operation failed");
  await reply.code(503).send({ error: { code: "database_unavailable", message: "Database operation failed" } });
}
