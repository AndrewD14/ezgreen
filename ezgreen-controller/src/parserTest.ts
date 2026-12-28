export type ParserTestResult =
  | { status: "reply"; message: Record<string, unknown> }
  | { status: "boardError"; message: Record<string, unknown> }
  | { status: "timeout" }
  | { status: "disconnected" };

export class ParserTestRequestError extends Error
{
  readonly code: "busy" | "board-unavailable" | "invalid-command" | "unavailable";

  constructor(code: "busy" | "board-unavailable" | "invalid-command" | "unavailable", message: string)
  {
    super(message);
    this.code = code;
  }
}

function isRecord(value: unknown): value is Record<string, unknown>
{
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parserEndpoint(baseUrl: URL): URL
{
  const url = new URL("/internal/test", baseUrl);
  if(url.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) ||
    url.username || url.password || url.port === "0")
    throw new ParserTestRequestError("unavailable", "Invalid parser API URL");
  if(url.hostname === "localhost") url.hostname = "127.0.0.1";
  return url;
}

async function responseJson(response: Response): Promise<unknown>
{
  if(!response.body || !/^application\/json(?:\s*;|$)/i.test(response.headers.get("content-type") ?? ""))
    throw new ParserTestRequestError("unavailable", "Invalid parser API response");
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try
  {
    for(;;)
    {
      const { done, value } = await reader.read();
      if(done) break;
      bytes += value.byteLength;
      if(bytes > 8192)
      {
        await reader.cancel();
        throw new ParserTestRequestError("unavailable", "Parser API response is too large");
      }
      chunks.push(value);
    }
  }
  finally
  {
    reader.releaseLock();
  }
  try { return JSON.parse(Buffer.concat(chunks).toString("utf8")); }
  catch { throw new ParserTestRequestError("unavailable", "Invalid parser API response"); }
}

export async function requestParserTest(
  baseUrl: URL, secret: string, board: string, command: string,
): Promise<ParserTestResult>
{
  const response = await fetch(parserEndpoint(baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json", "x-ezgreen-parser-api-secret": secret },
    body: JSON.stringify({ board, command }),
    redirect: "error",
    signal: AbortSignal.timeout(32000),
  });
  const body: unknown = await responseJson(response);
  if(!isRecord(body)) throw new ParserTestRequestError("unavailable", "Invalid parser API response");
  if(response.status === 200 && body.status === "reply" && isRecord(body.message))
    return { status: "reply", message: body.message };
  if(response.status === 422 && body.status === "boardError" && isRecord(body.message))
    return { status: "boardError", message: body.message };
  if(response.status === 504 && body.status === "timeout") return { status: "timeout" };
  if(response.status === 409 && body.status === "disconnected") return { status: "disconnected" };
  if(isRecord(body.error) && typeof body.error.code === "string")
  {
    if(body.error.code === "busy") throw new ParserTestRequestError("busy", "A test request is already in progress");
    if(body.error.code === "unavailable") throw new ParserTestRequestError("board-unavailable", "Board is unavailable");
    if(body.error.code === "invalid-command") throw new ParserTestRequestError("invalid-command", "Invalid test request");
  }
  throw new ParserTestRequestError("unavailable", "Parser API rejected the test request");
}
