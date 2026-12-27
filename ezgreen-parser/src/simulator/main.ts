import type { BoardType } from "../serial/boardType.js";
import { simulatorEnabledFromEnv } from "../serial/simulatorTransport.js";
import type { SimulatedBoardConfig } from "./board.js";
import { E2E_BOARDS, Simulator } from "./simulator.js";

function integer(value: string | undefined, label: string): number
{
  if(!value || !/^\d+$/.test(value)) throw new Error(`${label} must be an integer`);
  const parsed = Number(value);

  if(!Number.isSafeInteger(parsed)) throw new Error(`${label} is outside the safe integer range`);
  return parsed;
}

function board(value: string | undefined): SimulatedBoardConfig
{
  const parts = value?.split(",") ?? [];

  if(parts.length !== 3 || !parts[0] || !["plant", "environment", "window"].includes(parts[1]))
  {
    throw new Error("--board must be NAME,TYPE,PORT (type: plant, environment, window)");
  }
  const type: BoardType = parts[1] === "plant" ? "plant" : parts[1] === "environment" ? "environment" : "window";

  return { name: parts[0], type, port: integer(parts[2], "board port") };
}

async function main(): Promise<void>
{
  try { process.loadEnvFile(".env"); }
  catch(error)
  {
    if(!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
  }
  const args = process.argv.slice(2);

  if(args.includes("--help"))
  {
    console.info("Usage: npm run simulator -- [--board NAME,TYPE,PORT]... [--control-port PORT] [--interval-ms MS]");
    return;
  }
  if(!simulatorEnabledFromEnv()) throw new Error("Enable SIMULATOR_ENABLED in development or test to run the simulator");
  const configs: SimulatedBoardConfig[] = [];
  let controlPort = 17600;
  let intervalMs = 1000;

  for(let i = 0; i < args.length; i++)
  {
    if(args[i] === "--board") configs.push(board(args[++i]));
    else if(args[i] === "--control-port") controlPort = integer(args[++i], "control port");
    else if(args[i] === "--interval-ms") intervalMs = integer(args[++i], "interval");
    else throw new Error(`Unknown simulator option: ${args[i]}`);
  }

  const simulator = new Simulator(configs.length ? configs : E2E_BOARDS, controlPort, intervalMs);
  await simulator.start();
  console.info(`[sim] control API: http://127.0.0.1:${simulator.port}`);
  for(const item of simulator.boards) console.info(`[sim] ${item.config.name} (${item.config.type}): sim://127.0.0.1:${item.port}`);

  let stopping = false;
  const stop = (): void => {
    if(stopping) return;
    stopping = true;
    void simulator.stop().catch((error: unknown) => {
      console.error("[sim] shutdown failed:", error);
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
}

main().catch((error: unknown) => {
  console.error("[sim] failed:", error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
