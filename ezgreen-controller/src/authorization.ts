import { timingSafeEqual } from "node:crypto";
import type { FastifyReply, FastifyRequest } from "fastify";
import type pg from "pg";
import { databaseFailure } from "./errors.ts";

function singleHeader(request: FastifyRequest, name: string): string | null
{
  const raw = request.raw.rawHeaders;
  let count = 0;
  for(let i = 0; i < raw.length; i += 2)
  {
    if(raw[i]?.toLowerCase() === name) count++;
  }
  const value = request.headers[name];
  return count === 1 && typeof value === "string" ? value : null;
}

function matchesSecret(received: string | null, expected: string): boolean
{
  if(received === null) return false;
  const actualBytes = Buffer.from(received, "utf8");
  const expectedBytes = Buffer.from(expected, "utf8");
  return actualBytes.length === expectedBytes.length && timingSafeEqual(actualBytes, expectedBytes);
}

export function hasTrustedSecret(request: FastifyRequest, header: string, expected: string): boolean
{
  return matchesSecret(singleHeader(request, header), expected);
}

export function validDatabaseId(value: unknown): value is string
{
  return typeof value === "string" && /^[1-9]\d{0,18}$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

export async function hasRole(pool: pg.Pool, userId: string, requiredRole: "ADMIN" | "USER"): Promise<boolean>
{
  const result = await pool.query<{ allowed: boolean }>(`
    SELECT EXISTS (
      SELECT 1 FROM user_roles ur JOIN roles r ON r.id = ur.role_id
      WHERE ur.user_id = u.id AND ur.deleted_at IS NULL
        AND r.deleted_at IS NULL AND (r.code = 'ADMIN' OR ($2 = 'USER' AND r.code = 'USER'))
    ) AS allowed
    FROM app_users u WHERE u.id = $1::bigint AND u.enabled AND u.deleted_at IS NULL
  `, [userId, requiredRole]);
  return result.rows[0]?.allowed === true;
}

export async function authorize(
  request: FastifyRequest,
  reply: FastifyReply,
  pool: pg.Pool,
  websiteSecret: string,
  requiredRole: "ADMIN" | "USER",
): Promise<string | null>
{
  const secret = singleHeader(request, "x-ezgreen-secret");
  const userId = singleHeader(request, "x-ezgreen-user-id");
  if(!matchesSecret(secret, websiteSecret) || !validDatabaseId(userId))
  {
    await reply.code(401).send({ error: { code: "unauthorized", message: "Trusted identity is required" } });
    return null;
  }
  let allowed: boolean;
  try
  {
    allowed = await hasRole(pool, userId, requiredRole);
  }
  catch(error)
  {
    await databaseFailure(request, reply, error);
    return null;
  }
  if(!allowed)
  {
    await reply.code(403).send({ error: { code: "forbidden", message: "Permission denied" } });
    return null;
  }
  return userId;
}
