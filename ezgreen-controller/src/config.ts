import { isAbsolute } from "node:path";

export interface ControllerConfig
{
  host: "127.0.0.1";
  port: number;
  parserUrl: URL;
  parserApiSecret: string | null;
  parserNotificationSecret: string | null;
  websiteSecret: string;
  recoveryDirectory: string | null;
  archiveDirectory: string | null;
  wateringEnabled: boolean;
  database: { host: string; port: number; database: string; user: string; password: string };
}

function required(env: NodeJS.ProcessEnv, key: string): string
{
  const value = env[key];
  if(!value) throw new Error(`${key} is required`);
  return value;
}

function port(value: string, name: string): number
{
  if(!/^\d+$/.test(value)) throw new Error(`${name} must be an integer from 1 to 65535`);
  const result = Number(value);
  if(!Number.isSafeInteger(result) || result < 1 || result > 65535)
  {
    throw new Error(`${name} must be an integer from 1 to 65535`);
  }
  return result;
}

export function configFromEnv(env: NodeJS.ProcessEnv = process.env): ControllerConfig
{
  const host = env.CONTROLLER_HOST ?? "127.0.0.1";
  if(host !== "127.0.0.1") throw new Error("CONTROLLER_HOST must be 127.0.0.1");
  let parserUrl: URL;
  try { parserUrl = new URL(env.PARSER_API_URL ?? "http://127.0.0.1:8782"); }
  catch(error)
  {
    if(error instanceof TypeError) throw new Error("PARSER_API_URL must be a valid HTTP loopback URL");
    throw error;
  }
  if(parserUrl.protocol !== "http:" || !["localhost", "127.0.0.1", "[::1]"].includes(parserUrl.hostname) ||
    parserUrl.username || parserUrl.password || parserUrl.hash || parserUrl.search || parserUrl.port === "0")
  {
    throw new Error("PARSER_API_URL must be an HTTP loopback URL without credentials, query, or fragment");
  }
  if(parserUrl.hostname === "localhost") parserUrl.hostname = "127.0.0.1";
  const websiteSecret = required(env, "WEBSITE_SHARED_SECRET");
  if(!/^[\x21-\x7e]{32,256}$/.test(websiteSecret))
  {
    throw new Error("WEBSITE_SHARED_SECRET must contain 32 to 256 printable ASCII characters without spaces");
  }
  const parserApiSecret = env.PARSER_API_SECRET || null;
  if(parserApiSecret && !/^[\x21-\x7e]{32,256}$/.test(parserApiSecret))
    throw new Error("PARSER_API_SECRET must contain 32 to 256 printable ASCII characters without spaces");
  if(parserApiSecret === websiteSecret)
    throw new Error("PARSER_API_SECRET must differ from WEBSITE_SHARED_SECRET");
  const parserNotificationSecret = env.PARSER_NOTIFICATION_SECRET || null;
  if(parserNotificationSecret && !/^[\x21-\x7e]{32,256}$/.test(parserNotificationSecret))
    throw new Error("PARSER_NOTIFICATION_SECRET must contain 32 to 256 printable ASCII characters without spaces");
  if(parserNotificationSecret && (parserNotificationSecret === websiteSecret || parserNotificationSecret === parserApiSecret))
    throw new Error("PARSER_NOTIFICATION_SECRET must differ from the website and parser API secrets");
  const recoveryDirectory = env.CONTROLLER_RECOVERY_DIR || null;
  if(recoveryDirectory && (!isAbsolute(recoveryDirectory) || recoveryDirectory.includes("\0")))
    throw new Error("CONTROLLER_RECOVERY_DIR must be an absolute path");
  const archiveDirectory = env.CONTROLLER_ARCHIVE_DIR || null;
  if(archiveDirectory && (!isAbsolute(archiveDirectory) || archiveDirectory.includes("\0")))
    throw new Error("CONTROLLER_ARCHIVE_DIR must be an absolute path");
  const wateringEnabled = env.CONTROLLER_WATERING_ENABLED ?? "0";
  if(wateringEnabled !== "0" && wateringEnabled !== "1")
    throw new Error("CONTROLLER_WATERING_ENABLED must be 0 or 1");
  const databaseHost = required(env, "PGHOST");
  const localSocket = databaseHost.startsWith("/") && !databaseHost.startsWith("//") && !databaseHost.includes("\0");
  if(!["localhost", "127.0.0.1", "::1"].includes(databaseHost) && !localSocket)
  {
    throw new Error("PGHOST must be a loopback address or local Unix socket directory");
  }
  return {
    host,
    port: port(env.CONTROLLER_PORT ?? "8781", "CONTROLLER_PORT"),
    parserUrl,
    parserApiSecret,
    parserNotificationSecret,
    websiteSecret,
    recoveryDirectory,
    archiveDirectory,
    wateringEnabled: wateringEnabled === "1",
    database: {
      host: databaseHost, port: port(env.PGPORT ?? "5432", "PGPORT"),
      database: required(env, "PGDB"), user: required(env, "PGUSER"), password: required(env, "PGPASS"),
    },
  };
}

export function loadEnv(): void
{
  try { process.loadEnvFile(".env"); }
  catch(error)
  {
    if(!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
}
