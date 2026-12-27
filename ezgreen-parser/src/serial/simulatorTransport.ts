import { Socket } from "node:net";

type Callback = (error?: Error | null) => void;

export function simulatorEnabledFromEnv(env: NodeJS.ProcessEnv = process.env): boolean
{
  const value = env.SIMULATOR_ENABLED ?? "0";

  if(value !== "0" && value !== "1") throw new Error("SIMULATOR_ENABLED must be 0 or 1");
  if(value === "1" && env.NODE_ENV !== "development" && env.NODE_ENV !== "test")
  {
    throw new Error("The simulator is allowed only when NODE_ENV is development or test");
  }
  return value === "1";
}

export class SimulatorTransport extends Socket
{
  private readonly host: string;
  private readonly portNumber: number;
  private opened = false;

  constructor(path: string, enabled: boolean)
  {
    super();
    if(!enabled || (process.env.NODE_ENV !== "development" && process.env.NODE_ENV !== "test"))
    {
      throw new Error("Simulator transport is disabled");
    }
    const url = new URL(path);

    if(url.protocol !== "sim:" || url.username || url.password || url.search || url.hash ||
       (url.pathname !== "" && url.pathname !== "/") ||
       !["127.0.0.1", "[::1]", "localhost"].includes(url.hostname))
    {
      throw new Error("Simulator address must use a loopback host");
    }
    const port = Number(url.port);

    if(!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("Simulator address must include a valid port");
    this.host = url.hostname === "localhost" ? "127.0.0.1" : url.hostname.replace(/^\[|\]$/g, "");
    this.portNumber = port;
    this.on("close", () => { this.opened = false; });
  }

  get isOpen(): boolean
  {
    return this.opened && !this.destroyed;
  }

  open(callback: Callback): void
  {
    const onError = (error: Error): void => {
      this.removeListener("connect", onConnect);
      callback(error);
    };
    const onConnect = (): void => {
      this.removeListener("error", onError);
      this.opened = true;
      callback(null);
    };

    this.once("error", onError);
    this.once("connect", onConnect);
    this.connect(this.portNumber, this.host);
  }

  close(callback: Callback): void
  {
    if(this.destroyed)
    {
      callback(null);
      return;
    }
    this.once("close", () => callback(null));
    this.destroy();
  }

  drain(callback: Callback): void
  {
    // The Socket write callback has already reported that data reached the OS.
    process.nextTick(callback, null);
  }
}
