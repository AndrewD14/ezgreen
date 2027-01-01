import { BlockList, connect, isIP } from "node:net";
import { pathToFileURL } from "node:url";

const excluded = new BlockList();
excluded.addSubnet("127.0.0.0", 8, "ipv4");
excluded.addAddress("0.0.0.0", "ipv4");
excluded.addAddress("::", "ipv6");
excluded.addAddress("::1", "ipv6");

export function parseArguments(args)
{
  if(args.length !== 5) throw new Error(
    "Usage: node check-network.mjs <server-ip> <website-port> <controller-port> <parser-port> <postgres-port>",
  );
  const [host, ...values] = args;
  const family = isIP(host);
  if(!family || excluded.check(host, family === 4 ? "ipv4" : "ipv6"))
    throw new Error("Provide the server's non-loopback IPv4 or IPv6 address");
  const ports = values.map((value) => {
    if(!/^[1-9]\d{0,4}$/.test(value) || Number(value) > 65535) throw new Error("Invalid port");
    return Number(value);
  });
  if(new Set(ports).size !== ports.length) throw new Error("Ports must be distinct");
  return { host, website: ports[0], controller: ports[1], parser: ports[2], postgres: ports[3] };
}

export function probe(host, port, timeout = 3000)
{
  return new Promise((resolve) => {
    const socket = connect({ host, port });
    const finish = (result) => {
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeout, () => finish("timeout"));
    socket.once("connect", () => finish("open"));
    socket.once("error", (error) => finish(error.code === "ECONNREFUSED" ? "refused" : `error:${error.code ?? "unknown"}`));
  });
}

export async function checkNetwork(options, connectPort = probe)
{
  const control = await connectPort(options.host, options.website);
  if(control !== "open") return { control, services: null };
  const entries = await Promise.all(["controller", "parser", "postgres"].map(async (name) =>
    [name, await connectPort(options.host, options[name])]));
  return { control, services: Object.fromEntries(entries) };
}

export function resultCode(result)
{
  if(!result.services) return 2;
  const states = Object.values(result.services);
  if(states.some((state) => state === "open")) return 1;
  if(states.some((state) => state !== "refused" && state !== "timeout")) return 2;
  return 0;
}

async function main()
{
  const options = parseArguments(process.argv.slice(2));
  const result = await checkNetwork(options);
  const code = resultCode(result);
  if(!result.services)
  {
    console.error(`Inconclusive: website control port is ${result.control}; verify the target and network path.`);
    process.exitCode = 2;
    return;
  }
  for(const [name, state] of Object.entries(result.services)) console.log(`${name}: ${state}`);
  if(code === 1)
  {
    console.error("At least one internal service accepted a connection.");
    process.exitCode = 1;
  }
  else if(code === 2)
  {
    console.error("Inconclusive: a network error prevented a check.");
    process.exitCode = 2;
  }
  else console.log("No internal service accepted a connection from this device. Repeat for every relevant network and address.");
}

if(process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  main().catch((error) => { console.error(error.message); process.exitCode = 2; });
