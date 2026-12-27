import type { FastifyReply, FastifyRequest } from "fastify";

export async function databaseFailure(request: FastifyRequest, reply: FastifyReply, error: unknown): Promise<void>
{
  const code = error instanceof Error && "code" in error && typeof error.code === "string" &&
    /^[A-Z0-9_]{1,32}$/.test(error.code) ? error.code : "UNKNOWN";
  request.log.error({ code }, "Database operation failed");
  await reply.code(503).send({ error: { code: "database_unavailable", message: "Database operation failed" } });
}
