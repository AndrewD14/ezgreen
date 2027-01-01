import { createServer, type Server, type Socket } from "node:net";
import { createInterface, type Interface } from "node:readline";
import type { BoardType } from "../serial/boardType.js";
import { parseCommand, type ParsedCommand } from "../serial/commands.js";

export interface SimulatedBoardConfig
{
  name: string;
  type: BoardType;
  port: number;
}

export interface RecordedCommand
{
  connection: number;
  line: string;
}

export class SimulatorStateError extends Error {}

interface SimulatedPlant
{
  serialBus: number;
  board: number;
  port: number;
  dry: number;
  wet: number;
  low: number;
  high: number;
  watering: boolean | null;
  valve: { potSize: number; plantType: number; board: number; relay: number; actuatorId: number } | null;
  pump: number | null;
}

interface SimulatedSensor
{
  zone: number;
  serialBus: number;
  board: number;
  port: number;
  model: string;
  address: [string, string] | null;
}

interface SimulatedSchedule
{
  zone: number;
  type: "temperature" | "humidity" | "light";
  startHour: number;
  startMinute: number;
  endHour: number;
  endMinute: number;
}

interface SimulatedAutomaticControl
{
  zone: number;
  type: "cooling" | "heating" | "humidity" | "lighting";
  enabled: boolean;
}

interface SimulatedZoneSetting
{
  zone: number;
  type: "cooling" | "heating" | "humidity" | "lightThreshold" | "lightInterval" | "climateInterval";
  values: number[];
}

function numberArg(command: ParsedCommand, index: number): number
{
  const value = command.args[index];

  if(typeof value !== "number") throw new Error(`Invalid numeric argument for ${command.name}`);
  return value;
}

function booleanArg(command: ParsedCommand, index: number): boolean
{
  const value = command.args[index];

  if(typeof value !== "boolean") throw new Error(`Invalid boolean argument for ${command.name}`);
  return value;
}

function stringArg(command: ParsedCommand, index: number): string
{
  const value = command.args[index];

  if(typeof value !== "string") throw new Error(`Invalid string argument for ${command.name}`);
  return value;
}

/** A loopback-only board simulator. Configuration commands do not invent acknowledgements. */
export class SimulatedBoard
{
  private readonly server: Server;
  private readonly commands: RecordedCommand[] = [];
  private connections = 0;
  private droppedCommands = 0;
  private socket: Socket | null = null;
  private commandResponses: string[] | null = null;
  private reader: Interface | null = null;
  private timer: NodeJS.Timeout | null = null;
  private readonly plants = new Map<number, SimulatedPlant>();
  private readonly relayExpanders = new Map<string, { serialBus: number; board: number; count: number }>();
  private readonly actuators = new Map<string, { serialBus: number; board: number; relay: number; enabled: boolean }>();
  private plantInterval: number | null = null;
  private readonly waterSensors = new Map<number, { serialBus: number; board: number; port: number; empty: number; full: number }>();
  private readonly pumps = new Map<number, [number, number, number]>();
  private readonly zones = new Set<number>();
  private readonly schedules = new Map<string, SimulatedSchedule>();
  private readonly automaticControls = new Map<string, SimulatedAutomaticControl>();
  private readonly zoneSettings = new Map<string, SimulatedZoneSetting>();
  private readonly climateSensors = new Map<number, SimulatedSensor>();
  private readonly lightSensors = new Map<number, SimulatedSensor>();
  private readonly equipment = new Map<string, number[]>();
  private readonly automatic = new Map<string, boolean>();
  private readonly windows = new Map<string, string>([["f", "c"], ["s", "c"], ["t", "c"]]);
  private readonly windowTemperatures = new Map<string, { open: number; close: number }>();
  private windowZone: number | null = null;
  private configured = false;
  private silent = false;
  private skipCfgok = false;
  private clockOffsetMs = 0;

  constructor(readonly config: SimulatedBoardConfig, private readonly intervalMs = 1000)
  {
    if(!config.name || !Number.isInteger(config.port) || config.port < 0 || config.port > 65535)
    {
      throw new Error("Invalid simulator board name or port");
    }
    if(!Number.isInteger(intervalMs) || intervalMs < 1) throw new Error("Invalid simulator reading interval");
    this.server = createServer((socket) => this.accept(socket));
    this.server.on("error", (error) => console.error(`[sim:${this.config.name}] ${error.message}`));
  }

  get port(): number
  {
    const address = this.server.address();

    if(!address || typeof address === "string") throw new Error("Simulator board is not listening");
    return address.port;
  }

  async start(): Promise<void>
  {
    await new Promise<void>((resolve, reject) => {
      this.server.once("error", reject);
      this.server.listen(this.config.port, "127.0.0.1", () => {
        this.server.removeListener("error", reject);
        resolve();
      });
    });
    this.timer = setInterval(() => this.emitReadings(), this.intervalMs);
  }

  async stop(): Promise<void>
  {
    if(this.timer) clearInterval(this.timer);
    this.timer = null;
    this.reader?.close();
    this.socket?.destroy();
    if(this.server.listening)
    {
      await new Promise<void>((resolve, reject) => this.server.close((error) => error ? reject(error) : resolve()));
    }
  }

  setSilent(value: boolean): void { this.silent = value; }
  setSkipCfgok(value: boolean): void { this.skipCfgok = value; }

  commandHistory(): { commands: RecordedCommand[]; dropped: number }
  {
    return { commands: this.commands.map((command) => ({ ...command })), dropped: this.droppedCommands };
  }

  actuatorStates(): { serialBus: number; board: number; relay: number; enabled: boolean }[]
  {
    if(this.config.type === "window") throw new SimulatorStateError("Board has no direct actuators");
    return [...this.actuators.values()].map((item) => ({ ...item }));
  }

  windowConfiguration(): { zone: number | null; temperatures: Record<string, { open: number; close: number }> }
  {
    if(this.config.type !== "window") throw new SimulatorStateError("Board is not a window controller");
    return {
      zone: this.windowZone,
      temperatures: Object.fromEntries([...this.windowTemperatures].map(([position, values]) => [position, { ...values }])),
    };
  }

  plantConfiguration(): {
    intervalSeconds: number | null;
    expanders: { serialBus: number; board: number; count: number }[];
    plants: { number: number; watering: boolean | null; valve: SimulatedPlant["valve"] }[];
  }
  {
    if(this.config.type !== "plant") throw new SimulatorStateError("Board is not a plant controller");
    return {
      intervalSeconds: this.plantInterval,
      expanders: [...this.relayExpanders.values()].map((item) => ({ ...item })),
      plants: [...this.plants.entries()].map(([number, plant]) => ({
        number, watering: plant.watering, valve: plant.valve ? { ...plant.valve } : null,
      })),
    };
  }

  environmentSchedules(): SimulatedSchedule[]
  {
    if(this.config.type !== "environment") throw new SimulatorStateError("Board is not an environmental controller");
    return [...this.schedules.values()].map((schedule) => ({ ...schedule }));
  }

  environmentAutomaticControls(): SimulatedAutomaticControl[]
  {
    if(this.config.type !== "environment") throw new SimulatorStateError("Board is not an environmental controller");
    return [...this.automaticControls.values()].map((control) => ({ ...control }));
  }

  environmentZoneSettings(): SimulatedZoneSetting[]
  {
    if(this.config.type !== "environment") throw new SimulatorStateError("Board is not an environmental controller");
    return [...this.zoneSettings.values()].map((setting) => ({ ...setting, values: [...setting.values] }));
  }

  disconnect(): void
  {
    if(!this.socket || this.socket.destroyed) throw new SimulatorStateError("Board is not connected");
    this.socket.destroy();
  }

  send(line: string): void
  {
    if(!line || /[\r\n\0]/.test(line) || line.length > 4096) throw new Error("Invalid simulator line");
    if(!this.socket || this.socket.destroyed) throw new SimulatorStateError("Board is not connected");
    if(this.silent) throw new SimulatorStateError("Board is silent");
    this.socket.write(`${line}\n`);
  }

  private accept(socket: Socket): void
  {
    if(this.socket && !this.socket.destroyed)
    {
      socket.destroy();
      return;
    }
    this.socket = socket;
    this.connections++;
    this.configured = false;
    this.plants.clear();
    this.relayExpanders.clear();
    this.actuators.clear();
    this.plantInterval = null;
    this.waterSensors.clear();
    this.pumps.clear();
    this.zones.clear();
    this.schedules.clear();
    this.automaticControls.clear();
    this.zoneSettings.clear();
    this.climateSensors.clear();
    this.lightSensors.clear();
    this.equipment.clear();
    this.automatic.clear();
    this.windowTemperatures.clear();
    this.windowZone = null;
    this.reader = createInterface({ input: socket, crlfDelay: Infinity });
    this.reader.on("line", (line) => this.handleLine(line));
    socket.on("error", (error) => console.error(`[sim:${this.config.name}] ${error.message}`));
    socket.on("close", () => {
      if(this.socket === socket)
      {
        this.reader?.close();
        this.reader = null;
        this.socket = null;
      }
    });
    this.output("ready");
  }

  private output(line: string): void
  {
    if(this.commandResponses)
    {
      this.commandResponses.push(line);
      return;
    }
    if(!this.silent && this.socket && !this.socket.destroyed) this.socket.write(`${line}\n`);
  }

  private timestamp(): number { return Math.floor((Date.now() + this.clockOffsetMs) / 1000); }

  private handleLine(line: string): void
  {
    if(this.commands.length === 1024)
    {
      this.commands.shift();
      this.droppedCommands++;
    }
    this.commands.push({ connection: this.connections, line });
    const command = parseCommand(this.config.type, line);

    if(!command)
    {
      this.output(`U101;${line}`);
      return;
    }
    const time = this.timestamp();
    const responses: string[] = [];
    this.commandResponses = responses;

    try
    {
      switch(command.name)
      {
      case "plant.clock":
      case "environment.clock":
      case "window.clock":
        this.clockOffsetMs = Date.UTC(numberArg(command, 0), numberArg(command, 1) - 1, numberArg(command, 2),
          numberArg(command, 3), numberArg(command, 4), numberArg(command, 5)) - Date.now();
        break;
      case "plant.initialize": this.plants.clear(); this.configured = false; break;
      case "plant.addPlant":
      {
        const id = numberArg(command, 0);

        if(this.plants.has(id)) this.output(`P012;${id}`);
        else this.plants.set(id, { ...this.plantConfig(command), watering: null, valve: null, pump: null });
        break;
      }
      case "plant.updatePlant":
      {
        const id = numberArg(command, 0);

        const previous = this.plants.get(id);
        if(!previous) this.output(`P017;${id}`);
        else this.plants.set(id, { ...this.plantConfig(command), watering: previous.watering, valve: previous.valve, pump: previous.pump });
        break;
      }
      case "plant.removePlant":
      {
        const id = numberArg(command, 0);

        if(!this.plants.delete(id)) this.output(`P001;${id}`);
        break;
      }
      case "plant.clearError":
      case "environment.clearError":
        break;
      case "plant.deviceInfo":
      {
        const kind = stringArg(command, 0);
        const id = numberArg(command, 1);
        if(kind === "W")
        {
          const pump = this.pumps.get(id);

          if(!pump) this.output(`P003;${id}`);
          else this.output(`dW;${id};${pump.join(";")}`);
          break;
        }
        if(kind === "w")
        {
          const sensor = this.waterSensors.get(id);
          if(!sensor) this.output(`P002;${id}`);
          else this.output(`dl;${id};${sensor.serialBus};${sensor.board};${sensor.port};${Math.round(sensor.empty * 100)};${Math.round(sensor.full * 100)}`);
          break;
        }
        const plant = this.plants.get(id);

        if(kind === "V" && plant?.pump !== null && plant?.pump !== undefined)
          this.output(`dw;${id};${plant.pump}`);
        else if(kind === "V" && !plant) this.output(`P001;${id}`);
        else if(kind !== "p" && kind !== "s")
        {
          console.warn(`[sim:${this.config.name}] unsupported device information ${kind}`);
          this.output(`U101;${line}`);
        }
        else if(!plant) this.output(`${kind === "p" ? "P001" : "P005"};${id}`);
        else if(kind === "p") this.output(`dp;${id};${Math.round(plant.low * 100)};${Math.round(plant.high * 100)}`);
        else this.output(`ds;${id};${plant.serialBus};${plant.board};${plant.port};${Math.round(plant.dry * 100)};${Math.round(plant.wet * 100)}`);
        break;
      }
      case "plant.addWaterLevelSensor":
      {
        const id = numberArg(command, 0);

        if(this.waterSensors.has(id)) this.output(`P014;${id}`);
        else this.waterSensors.set(id, { serialBus: numberArg(command, 1), board: numberArg(command, 2),
          port: numberArg(command, 3), empty: numberArg(command, 4), full: numberArg(command, 5) });
        break;
      }
      case "plant.removeWaterLevelSensor":
      {
        const id = numberArg(command, 0);

        if(!this.waterSensors.delete(id)) this.output(`P002;${id}`);
        break;
      }
      case "plant.addPump":
      {
        const id = numberArg(command, 0);

        if(this.pumps.has(id)) this.output(`P016;${id}`);
        else this.pumps.set(id, [numberArg(command, 1), numberArg(command, 2), numberArg(command, 3)]);
        break;
      }
      case "plant.removePump":
      {
        const id = numberArg(command, 0);

        if(!this.pumps.delete(id)) this.output(`P003;${id}`);
        break;
      }
      case "plant.relayExpanders":
      case "environment.relayExpanders":
      {
        const serialBus = numberArg(command, 0);
        const board = numberArg(command, 1);
        this.relayExpanders.set(`${serialBus}:${board}`, { serialBus, board, count: numberArg(command, 2) });
        break;
      }
      case "plant.actuator":
      case "environment.actuator":
      {
        const serialBus = numberArg(command, 0);
        const board = numberArg(command, 1);
        const relay = numberArg(command, 2);
        this.actuators.set(`${serialBus}:${board}:${relay}`,
          { serialBus, board, relay, enabled: booleanArg(command, 3) });
        break;
      }
      case "plant.interval": this.plantInterval = numberArg(command, 0); break;
      case "plant.watering":
      {
        const id = numberArg(command, 0);
        const plant = this.plants.get(id);
        if(!plant) this.output(`P001;${id}`);
        else plant.watering = booleanArg(command, 1);
        break;
      }
      case "plant.valve":
      {
        const id = numberArg(command, 0);
        const plant = this.plants.get(id);
        if(!plant) this.output(`P018;${id}`);
        else plant.valve = { potSize: numberArg(command, 1), plantType: numberArg(command, 2),
          board: numberArg(command, 3), relay: numberArg(command, 4), actuatorId: numberArg(command, 5) };
        break;
      }
      case "plant.updateValve":
      {
        const plant = this.plants.get(numberArg(command, 0));
        if(!plant?.valve) this.output(`U101;${line}`);
        else plant.valve = { ...plant.valve, potSize: numberArg(command, 1), plantType: numberArg(command, 2),
          board: numberArg(command, 3), relay: numberArg(command, 4) };
        break;
      }
      case "plant.removeValve":
      {
        const id = numberArg(command, 0);
        const plant = [...this.plants.values()].find((item) => item.valve?.actuatorId === id);
        if(!plant) this.output(`U101;${line}`);
        else plant.valve = null;
        break;
      }
      case "plant.updatePump":
      {
        const id = numberArg(command, 0);
        const pumpId = numberArg(command, 1);
        const plant = this.plants.get(id);
        if(!plant) this.output(`P017;${id}`);
        else if(!this.pumps.has(pumpId)) this.output(`P003;${pumpId}`);
        else plant.pump = pumpId;
        break;
      }
      case "plant.done":
      case "environment.done":
        this.configured = true;
        if(!this.skipCfgok) this.output("cfgok");
        break;
      case "plant.readPlant": this.plantReading(numberArg(command, 0), time); break;
      case "plant.readWaterLevel": this.waterReading(numberArg(command, 0), time); break;
      case "plant.testMoistureSensor":
      {
        const id = numberArg(command, 3);
        this.output(this.plants.has(id) ? `cs;225;${id}` : `P001;${id}`);
        break;
      }
      case "plant.testWaterLevelSensor":
      {
        const id = numberArg(command, 3);
        this.output(this.waterSensors.has(id) ? `cs;725;${id}` : `P002;${id}`);
        break;
      }
      case "environment.addZone":
      {
        const zone = numberArg(command, 0);
        if(this.zones.has(zone)) this.output(`E003;${zone}`);
        else this.zones.add(zone);
        break;
      }
      case "environment.removeZone":
      {
        const zone = numberArg(command, 0);
        if(!this.zones.delete(zone)) this.output(`E001;${zone}`);
        else
        {
          for(const [key, schedule] of this.schedules)
            if(schedule.zone === zone) this.schedules.delete(key);
          for(const [key, control] of this.automaticControls)
            if(control.zone === zone) this.automaticControls.delete(key);
          for(const [key, setting] of this.zoneSettings)
            if(setting.zone === zone) this.zoneSettings.delete(key);
        }
        break;
      }
      case "environment.autoCooling":
      case "environment.autoHeating":
      case "environment.autoHumidity":
      case "environment.autoLighting":
      {
        const zone = numberArg(command, 0);
        if(!this.zones.has(zone))
        {
          this.output(`E001;${zone}`);
          break;
        }
        const type = command.name === "environment.autoCooling" ? "cooling" :
          command.name === "environment.autoHeating" ? "heating" :
            command.name === "environment.autoHumidity" ? "humidity" : "lighting";
        this.automaticControls.set(`${zone}:${type}`, { zone, type, enabled: booleanArg(command, 1) });
        break;
      }
      case "environment.temperatureSchedule":
      case "environment.humiditySchedule":
      case "environment.lightSchedule":
      {
        const zone = numberArg(command, 0);
        if(!this.zones.has(zone))
        {
          this.output(`E001;${zone}`);
          break;
        }
        const type = command.name === "environment.temperatureSchedule" ? "temperature" :
          command.name === "environment.humiditySchedule" ? "humidity" : "light";
        this.schedules.set(`${zone}:${type}`, {
          zone, type, startHour: numberArg(command, 1), startMinute: numberArg(command, 2),
          endHour: numberArg(command, 3), endMinute: numberArg(command, 4),
        });
        break;
      }
      case "environment.coolingTemperatures":
      case "environment.heatingTemperatures":
      case "environment.humidityTargets":
      case "environment.lightThreshold":
      case "environment.lightInterval":
      case "environment.climateInterval":
      {
        const zone = numberArg(command, 0);
        if(!this.zones.has(zone))
        {
          this.output(`E001;${zone}`);
          break;
        }
        const values = command.args.slice(1).map((_, index) => numberArg(command, index + 1));
        if(command.name === "environment.coolingTemperatures" &&
          (values[0] <= values[1] || values[2] <= values[3]))
        {
          this.output(`E023;${zone}`);
          break;
        }
        if(command.name === "environment.heatingTemperatures" &&
          (values[0] >= values[1] || values[2] >= values[3]))
        {
          this.output(`E022;${zone}`);
          break;
        }
        const type = command.name === "environment.coolingTemperatures" ? "cooling" :
          command.name === "environment.heatingTemperatures" ? "heating" :
            command.name === "environment.humidityTargets" ? "humidity" :
              command.name === "environment.lightThreshold" ? "lightThreshold" :
                command.name === "environment.lightInterval" ? "lightInterval" : "climateInterval";
        this.zoneSettings.set(`${zone}:${type}`, { zone, type, values });
        break;
      }
      case "environment.addFan":
      case "environment.addHumidifier":
      case "environment.addLight":
      case "environment.addHeater":
      {
        const kind = { "environment.addFan": "F", "environment.addHumidifier": "H", "environment.addLight": "L", "environment.addHeater": "T" }[command.name];
        const id = numberArg(command, 0);
        const key = `${kind}:${id}`;
        const duplicate = { F: "E006", H: "E012", L: "E021", T: "E009" }[kind];

        if(this.equipment.has(key)) this.output(`${duplicate};${id}`);
        else
        {
          const args = command.args.map((_, index) => numberArg(command, index));
          this.equipment.set(key, kind === "T" ? args : [id, args[2], args[3], args[4], args[1]]);
        }
        break;
      }
      case "environment.removeFan":
      case "environment.removeHumidifier":
      case "environment.removeLight":
      case "environment.removeHeater":
      {
        const kind = { "environment.removeFan": "F", "environment.removeHumidifier": "H", "environment.removeLight": "L", "environment.removeHeater": "T" }[command.name];
        const id = numberArg(command, 0);
        const missing = { F: "E004", H: "E010", L: "E019", T: "E007" }[kind];

        if(!this.equipment.delete(`${kind}:${id}`)) this.output(`${missing};${id}`);
        break;
      }
      case "environment.deviceInfo":
      {
        const kind = stringArg(command, 0);
        const id = numberArg(command, 1);
        if(kind === "z")
        {
          if(!this.zones.has(id))
          {
            this.output(`E001;${id}`);
            break;
          }
          const schedule = (type: "temperature" | "humidity" | "light") =>
            [...this.schedules.values()].find((item) => item.zone === id && item.type === type);
          const light = schedule("light");
          const temperature = schedule("temperature");
          const humidity = schedule("humidity");
          const setting = (type: SimulatedZoneSetting["type"]) =>
            [...this.zoneSettings.values()].find((item) => item.zone === id && item.type === type);
          const cooling = setting("cooling");
          const heating = setting("heating");
          const humiditySetting = setting("humidity");
          const lightThreshold = setting("lightThreshold");
          const stage2 = [...this.equipment.entries()].some(([key, fields]) =>
            key.startsWith("T:") && fields[1] >= 2 && fields[2] === id);
          const control = (type: "cooling" | "heating" | "humidity" | "lighting") =>
            [...this.automaticControls.values()].find((item) => item.zone === id && item.type === type)?.enabled ?? false;
          const scaled = (value: number | undefined): number => value === undefined ? 0 : Math.round(value * 100);
          const pair = (item: SimulatedSchedule | undefined): number[] =>
            item ? [item.startHour, item.startMinute, item.endHour, item.endMinute] : [0, 0, 0, 0];
          const lightTimes = pair(light);
          const temperatureTimes = pair(temperature);
          const humidityTimes = pair(humidity);
          const coolingValues = cooling?.values ?? [0, 0, 0, 0];
          const heatingValues = heating?.values ?? [0, 0, 0, 0, 0, 0];
          const humidityValues = humiditySetting?.values ?? [0, 0];
          const fields = [
            ...lightTimes,
            ...temperatureTimes,
            ...humidityTimes,
            scaled(lightThreshold?.values[0]),
            ...coolingValues.slice(0, 4).map(scaled),
            ...heatingValues.slice(0, 4).map(scaled),
            scaled(heatingValues[4]),
            heatingValues[5] === undefined ? 0 : Math.round(heatingValues[5]),
            scaled(humidityValues[0]),
            scaled(humidityValues[1]),
            control("cooling") ? 1 : 0,
            control("heating") ? 1 : 0,
            control("humidity") ? 1 : 0,
            control("lighting") ? 0 : 2,
            stage2 ? 1 : 0,
          ];
          this.output(`dZ;${id};${fields.join(";")}`);
          break;
        }
        if(kind === "h" || kind === "l")
        {
          const sensor = (kind === "h" ? this.climateSensors : this.lightSensors).get(id);

          if(!sensor) this.output(`${kind === "h" ? "E013" : "E016"};${id}`);
          else
          {
            const model = kind === "h" ? `;${sensor.model}` : "";
            const address = sensor.address?.join("") ?? "";
            this.output(`d${kind};${id}${model};${sensor.serialBus};${sensor.board};${sensor.port};${sensor.zone};${address}`);
          }
          break;
        }
        const missing: Record<string, string> = { F: "E004", H: "E010", L: "E019", T: "E007" };
        const fields = this.equipment.get(`${kind}:${id}`);

        if(!(kind in missing))
        {
          console.warn(`[sim:${this.config.name}] unsupported device information ${kind}`);
          this.output(`U101;${line}`);
        }
        else if(!fields) this.output(`${missing[kind]};${id}`);
        else this.output(`d${kind};${fields.join(";")}`);
        break;
      }
      case "environment.addDht22":
      case "environment.addCht832x":
      case "environment.addSht45":
      {
        const id = numberArg(command, 0);
        const model = command.name === "environment.addDht22" ? "d" : command.name === "environment.addCht832x" ? "c" : "s";

        if(this.climateSensors.has(id)) this.output(`E015;${id}`);
        else this.climateSensors.set(id, this.sensorConfig(command, model));
        break;
      }
      case "environment.removeHumiditySensor":
      {
        const id = numberArg(command, 0);

        if(!this.climateSensors.delete(id)) this.output(`E013;${id}`);
        break;
      }
      case "environment.addLuminositySensor":
      {
        const id = numberArg(command, 0);

        if(this.lightSensors.has(id)) this.output(`E018;${id}`);
        else this.lightSensors.set(id, this.sensorConfig(command, "l"));
        break;
      }
      case "environment.removeLuminositySensor":
      {
        const id = numberArg(command, 0);

        if(!this.lightSensors.delete(id)) this.output(`E016;${id}`);
        break;
      }
      case "environment.readHumidity":
        this.sensorReading("gh", numberArg(command, 0), this.climateSensors, "E013", 5500, time);
        break;
      case "environment.readTemperature":
        this.sensorReading("gt", numberArg(command, 0), this.climateSensors, "E013", 7200, time);
        break;
      case "environment.readLuminosity":
        this.sensorReading("gl", numberArg(command, 0), this.lightSensors, "E016", 50000, time);
        break;
      case "environment.cooling":
      case "environment.humidifiers":
      case "environment.heating":
      {
        const zone = numberArg(command, 0);
        if(!this.zones.has(zone))
        {
          this.output(`E001;${zone}`);
          break;
        }
        if(command.name === "environment.heating")
        {
          const stage = numberArg(command, 1);
          this.output(`zT;${zone};${stage};${time}`);
        }
        else
        {
          const prefix = command.name === "environment.cooling" ? "zF" : "zH";
          this.output(`${prefix};${zone};${booleanArg(command, 1) ? "on" : "off"};${time}`);
        }
        break;
      }
      case "window.automatic":
        this.automatic.set(`${stringArg(command, 0)}${stringArg(command, 1)}`, booleanArg(command, 2));
        break;
      case "window.readAutomatic": this.outputAutomatic(time); break;
      case "window.temperatures":
      {
        const position = stringArg(command, 0);
        const open = numberArg(command, 1);
        const close = numberArg(command, 2);
        if(open <= close) this.output("W001");
        else this.windowTemperatures.set(position, { open, close });
        break;
      }
      case "window.zone": this.windowZone = numberArg(command, 0); break;
      case "window.control":
      {
        const position = stringArg(command, 0);
        const action = stringArg(command, 1);
        if(action === "s") break;
        for(const target of position === "a" ? ["f", "s", "t"] : [position])
        {
          this.windows.set(target, action);
          this.output(`wc;${target};${action};${time}`);
        }
        break;
      }
      default:
        console.warn(`[sim:${this.config.name}] unsupported command ${command.name}`);
        this.output(`U101;${line}`);
      }
    }
    finally
    {
      this.commandResponses = null;
    }
    if(!responses.some((response) => /^[PEWU]\d{3}(?:;|$)/.test(response))) this.output("ok");
    for(const response of responses) this.output(response);
  }

  private plantConfig(command: ParsedCommand): Omit<SimulatedPlant, "watering" | "valve" | "pump">
  {
    return {
      serialBus: numberArg(command, 1), board: numberArg(command, 2), port: numberArg(command, 3),
      dry: numberArg(command, 4), wet: numberArg(command, 5), low: numberArg(command, 6), high: numberArg(command, 7),
    };
  }

  private sensorConfig(command: ParsedCommand, model: string): SimulatedSensor
  {
    return {
      zone: numberArg(command, 1), serialBus: numberArg(command, 2), board: numberArg(command, 3),
      port: numberArg(command, 4), model,
      address: model === "d" ? null : [stringArg(command, 5), stringArg(command, 6)],
    };
  }

  private plantReading(id: number, time: number): void
  {
    this.output(this.plants.has(id) ? `pm;${id};225;0;${time}` : `P001;${id}`);
  }

  private waterReading(id: number, time: number): void
  {
    this.output(this.waterSensors.has(id) ? `gw;${id};725;${time}` : `P002;${id}`);
  }

  private sensorReading(prefix: string, id: number, sensors: ReadonlyMap<number, SimulatedSensor>, error: string, value: number, time: number): void
  {
    this.output(sensors.has(id) ? `${prefix};${id};${value};${time}` : `${error};${id}`);
  }

  private outputAutomatic(time: number): void
  {
    const flags = ["fo", "fc", "so", "sc", "to", "tc"].map((key) => this.automatic.get(key) ? 1 : 0);
    this.output(`wc;${flags.join(";")}`);
  }

  private emitReadings(): void
  {
    if(!this.socket || this.socket.destroyed || this.silent) return;
    const time = this.timestamp();

    if(this.config.type === "plant" && this.configured)
    {
      for(const plant of this.plants.keys()) this.plantReading(plant, time);
      for(const sensor of this.waterSensors.keys()) this.waterReading(sensor, time);
    }
    else if(this.config.type === "environment" && this.configured)
    {
      for(const zone of this.zones)
      {
        this.output(`gZ;${zone};7200;${time}`);
        this.output(`gH;${zone};5500;${time}`);
        this.output(`gL;${zone};50000;${time}`);
      }
    }
    else if(this.config.type === "window")
    {
      for(const [position, state] of this.windows) this.output(`wc;${position};${state};${time}`);
    }
  }
}
