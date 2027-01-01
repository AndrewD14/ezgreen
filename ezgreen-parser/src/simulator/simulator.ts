import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { SimulatedBoard, SimulatorStateError, type SimulatedBoardConfig } from "./board.js";

class RequestError extends Error
{
  constructor(readonly status: number, message: string) { super(message); }
}

export const E2E_BOARDS: readonly SimulatedBoardConfig[] = [
  { name: "e2e:plant", type: "plant", port: 17601 },
  { name: "e2e:environment", type: "environment", port: 17602 },
  { name: "e2e:window", type: "window", port: 17603 },
];

export class Simulator
{
  readonly boards: readonly SimulatedBoard[];
  private readonly server: Server;

  constructor(configs: readonly SimulatedBoardConfig[], private readonly controlPort: number, intervalMs = 1000)
  {
    if(!configs.length || new Set(configs.map((board) => board.name)).size !== configs.length)
    {
      throw new Error("Simulator requires uniquely named boards");
    }
    if(!Number.isInteger(controlPort) || controlPort < 0 || controlPort > 65535) throw new Error("Invalid control port");
    this.boards = configs.map((config) => new SimulatedBoard(config, intervalMs));
    this.server = createServer((request, response) => {
      void this.handle(request, response).catch((error: unknown) => {
        const status = error instanceof RequestError ? error.status : error instanceof SimulatorStateError ? 409 : 500;

        if(status === 500) console.error("[sim:control]", error);
        if(!response.headersSent)
        {
          response.writeHead(status, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: status === 500 ? "Internal simulator error" : String(error instanceof Error ? error.message : error) }));
        }
        else response.destroy();
      });
    });
    this.server.on("error", (error) => console.error(`[sim:control] ${error.message}`));
  }

  get port(): number
  {
    const address = this.server.address();

    if(!address || typeof address === "string") throw new Error("Simulator control API is not listening");
    return address.port;
  }

  async start(): Promise<void>
  {
    try
    {
      for(const board of this.boards) await board.start();
      await new Promise<void>((resolve, reject) => {
        this.server.once("error", reject);
        this.server.listen(this.controlPort, "127.0.0.1", () => {
          this.server.removeListener("error", reject);
          resolve();
        });
      });
    }
    catch(error)
    {
      const results = await Promise.allSettled(this.boards.map((board) => board.stop()));
      for(const result of results) if(result.status === "rejected") console.error("[sim] cleanup failed:", result.reason);
      throw error;
    }
  }

  async stop(): Promise<void>
  {
    if(this.server.listening)
    {
      await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve()));
    }
    await Promise.all(this.boards.map((board) => board.stop()));
  }

  private async handle(request: IncomingMessage, response: ServerResponse): Promise<void>
  {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");

    if(request.method === "GET" && url.pathname === "/boards")
    {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(this.boards.map((board) => ({ ...board.config, port: board.port }))));
      return;
    }
    const match = /^\/boards\/([^/]+)\/(action|commands|actuators)$/.exec(url.pathname);

    if(!match || !((request.method === "POST" && match[2] === "action") ||
      (request.method === "GET" && (match[2] === "commands" || match[2] === "actuators"))))
    {
      throw new RequestError(404, "Unknown simulator route");
    }
    let name: string;
    try { name = decodeURIComponent(match[1]); }
    catch(error)
    {
      if(error instanceof URIError) throw new RequestError(400, "Invalid board name encoding");
      throw error;
    }
    const board = this.boards.find((item) => item.config.name === name);

    if(!board) throw new RequestError(404, "Unknown board");
    if(match[2] === "commands")
    {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(board.commandHistory()));
      return;
    }
    if(match[2] === "actuators")
    {
      const states = board.actuatorStates();
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(states));
      return;
    }
    const chunks: Buffer[] = [];
    let bytes = 0;
    for await(const chunk of request)
    {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);

      bytes += buffer.length;
      if(bytes > 8192) throw new RequestError(413, "Request too large");
      chunks.push(buffer);
    }
    let data: unknown;
    try { data = JSON.parse(Buffer.concat(chunks).toString("utf8")); }
    catch(error)
    {
      if(error instanceof SyntaxError) throw new RequestError(400, "Invalid JSON");
      throw error;
    }
    if(!data || typeof data !== "object" || !("action" in data)) throw new RequestError(400, "Action is required");

    switch(data.action)
    {
      case "send":
        if(!("line" in data) || typeof data.line !== "string" || !data.line ||
           /[\r\n\0]/.test(data.line) || data.line.length > 4096) throw new RequestError(400, "Invalid line");
        board.send(data.line);
        break;
      case "disconnect": board.disconnect(); break;
      case "silent":
      case "skipCfgok":
        if(!("enabled" in data) || typeof data.enabled !== "boolean") throw new RequestError(400, "enabled must be boolean");
        if(data.action === "silent") board.setSilent(data.enabled);
        else board.setSkipCfgok(data.enabled);
        break;
      default: throw new RequestError(400, "Unknown action");
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ ok: true }));
  }
}
