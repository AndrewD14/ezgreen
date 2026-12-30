import { describe, expect, it } from "vitest";
import { parseMessage } from "../../src/serial/serialProtocol.js";

describe("parseMessage", () =>
{
  it("parses a scaled plant moisture reading", () =>
  {
    expect(parseMessage("pm;2;4321;1;1700000000")).toEqual({
      kind: "plantMoisture",
      plant: 2,
      value: 43.21,
      wateringAttempt: 1,
      timestamp: 1700000000,
    });
  });

  it.each([
    ["cs;4321;7", { kind: "sensorTest", sensor: 7, value: 43.21 }],
    ["gw;1;725;123", { kind: "waterLevel", sensor: 1, value: 7.25, timestamp: 123 }],
    ["gh;1;5512;123", { kind: "humidity", sensor: 1, value: 55.12, timestamp: 123 }],
    ["gl;1;15025;123", { kind: "light", sensor: 1, value: 150.25, timestamp: 123 }],
    ["gt;1;-150;123", { kind: "temperature", sensor: 1, value: -1.5, timestamp: 123 }],
    ["gZ;1;7012;123", { kind: "zoneTemperature", zone: 1, value: 70.12, timestamp: 123 }],
    ["gH;1;6012;123", { kind: "zoneHumidity", zone: 1, value: 60.12, timestamp: 123 }],
    ["gL;1;30025;123", { kind: "zoneLight", zone: 1, value: 300.25, timestamp: 123 }],
    ["zF;1;on;123", { kind: "zoneFan", zone: 1, state: "on", timestamp: 123 }],
    ["zH;1;off;123", { kind: "zoneHumidifier", zone: 1, state: "off", timestamp: 123 }],
    ["zL;1;on;123", { kind: "zoneLightState", zone: 1, state: "on", timestamp: 123 }],
  ])("parses documented reading %s", (line, expected) =>
  {
    expect(parseMessage(line)).toEqual(expected);
  });

  it("distinguishes receipt acknowledgement, configuration requests, and completion", () =>
  {
    expect(parseMessage("ok\n")).toEqual({ kind: "acknowledged" });
    expect(parseMessage("ok\n", "window")).toEqual({ kind: "acknowledged" });
    expect(parseMessage("ready\n")).toEqual({ kind: "configurationRequested" });
    expect(parseMessage("cfgok\n")).toEqual({ kind: "configurationComplete" });
    expect(parseMessage("dfcfg\n", "environment")).toEqual({ kind: "defaultConfiguration" });
    expect(parseMessage("dfcfg\n", "plant").kind).toBe("unknown");
    expect(parseMessage("dfcfg;extra\n", "environment").kind).toBe("unknown");
    expect(parseMessage("dn\n").kind).toBe("unknown");
    expect(parseMessage("ok;extra\n").kind).toBe("unknown");
    expect(parseMessage("ready;extra\n").kind).toBe("unknown");
    expect(parseMessage("cfgok;extra\n").kind).toBe("unknown");
  });

  it("distinguishes window position and automatic-control replies", () =>
  {
    expect(parseMessage("wc;f;o;123")).toEqual({
      kind: "windowState", position: "front", state: "open", timestamp: 123,
    });
    expect(parseMessage("wc;1;0;true;false;1;0")).toEqual({
      kind: "windowAutomatic", frontOpen: true, frontClose: false, sideOpen: true,
      sideClose: false, topOpen: true, topClose: false,
    });
    for(const line of ["wc;f;o;123;extra", "wc;1;0;1;0;1;2", "wc;1;0;1;0;1;0;123"])
    {
      expect(parseMessage(line).kind).toBe("unknown");
    }
  });

  it("only accepts documented heater states", () =>
  {
    expect(parseMessage("zT;1;0;12")).toMatchObject({ kind: "zoneHeat", state: "off", stage: null });
    expect(parseMessage("zT;1;1;13")).toMatchObject({ kind: "zoneHeat", state: "on", stage: 1 });
    expect(parseMessage("zT;1;2;13")).toMatchObject({ kind: "zoneHeat", state: "on", stage: 2 });
    for(const line of ["zT;1;3;12", "zT;1;-1;12", "zT;1;off;12", "zT;1;1;on;12"])
    {
      expect(parseMessage(line).kind).toBe("unknown");
    }
  });

  it("rejects malformed readings and unknown prototype-like prefixes", () =>
  {
    for(const line of [
      "gw;1;700;2;extra", "pm;1;100;2", "gZ;1;0x20;3", "gt;1;1e3;3",
      "gh;9007199254740992;1;3", "wc;constructor;o;1", "toString;1", "constructor;1",
      "pm;-1;100;0;123", "gw;-1;700;123", "cs;4321;-7", "gZ;-1;7012;123",
      "zF;-1;on;123",
    ])
    {
      expect(parseMessage(line).kind).toBe("unknown");
    }
  });

  it.each([
    ["dp;1;4550;8000", "plantSettings", [45.5, 80]],
    ["ds;1;2;3;4;120;310", "plantSensor", [2, 3, 4, 1.2, 3.1]],
    ["dv;1;2;3;4;5;6", "plantValve", [2, 3, 4, 5, 6]],
    ["dw;1;2", "plantPumpAssignment", [2]],
    ["dW;1;2;3;4", "waterPump", [2, 3, 4]],
    ["dF;1;2;3;4;5", "fan", [2, 3, 4, 5]],
    ["dT;1;2;3;4;5;6;7;8;9", "heater", [2, 3, 4, 5, 6, 7, 8, 9]],
    ["dH;1;2;3;4;5", "humidifier", [2, 3, 4, 5]],
    ["dh;1;s;2;3;4;5;44", "humidityTempSensor", ["s", 2, 3, 4, 5, "44"]],
    ["dh;1;d;2;3;4;5;", "humidityTempSensor", ["d", 2, 3, 4, 5, ""]],
    ["dL;1;2;3;4;5", "light", [2, 3, 4, 5]],
    ["dl;1;2;3;4;5;44", "luminositySensor", [2, 3, 4, 5, "44"]],
  ])("parses device information %s with typed fields", (line, device, fields) =>
  {
    expect(parseMessage(line, device === "luminositySensor" ? "environment" : undefined))
      .toEqual({ kind: "deviceInfo", device, id: 1, fields });
  });

  it("uses the board type to distinguish the two dl reply forms", () =>
  {
    expect(parseMessage("dl;1;2;3;4;120;310", "plant")).toEqual({
      kind: "deviceInfo", device: "waterLevelSensor", id: 1, fields: [2, 3, 4, 1.2, 3.1],
    });
    expect(parseMessage("dl;1;2;3;4;5;44", "environment")).toEqual({
      kind: "deviceInfo", device: "luminositySensor", id: 1, fields: [2, 3, 4, 5, "44"],
    });
    for(const [line, board] of [
      ["dl;1;2;3;4;120;310", undefined],
      ["dl;1;2;3;4;120;310", "environment"],
      ["dl;1;2;3;4;5;4;4", "plant"],
      ["dp;1;bad;5000", "plant"],
      ["dh;1;s;2;3;4;5;444", "environment"],
      ["dh;1;s;2;3;4;5;\x07", "environment"],
      ["U101;bad\0command", "plant"],
    ] as const)
    {
      expect(parseMessage(line, board).kind).toBe("unknown");
    }
  });

  it("parses zone configuration fields, scales values, and validates time and mode encodings", () =>
  {
    const line = "dZ;1;0;0;0;0;0;0;0;0;0;0;0;0;0;9000;8000;9000;8000;6700;7000;6700;7000;500;600;0;0;0;0;0;0;0";
    expect(parseMessage(line, "environment")).toEqual({
      kind: "deviceInfo", device: "zone", id: 1,
      fields: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 90, 80, 90, 80, 67, 70, 67, 70, 5, 600, 0, 0,
        false, false, false, 0, false],
    });
    const fields = line.split(";");
    fields[1] = "1002";
    fields[2] = "23"; fields[3] = "59"; fields[27] = "1"; fields[30] = "2"; fields[31] = "1";
    const message = parseMessage(fields.join(";"), "environment");
    expect(message).toMatchObject({ kind: "deviceInfo", id: 1002, fields: [
      23, 59, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 90, 80, 90, 80, 67, 70, 67, 70, 5, 600, 0, 0,
      true, false, false, 2, true,
    ] });
    for(const [index, invalid] of [[1, "0"], [1, "-1"], [1, "9007199254740992"], [2, "24"], [3, "60"],
      [14, "1.5"], [15, "-1"], [22, "-1"], [27, "true"], [30, "3"], [31, "2"]] as const)
    {
      const bad = [...fields];
      bad[index] = invalid;
      expect(parseMessage(bad.join(";"), "environment").kind).toBe("unknown");
    }
    expect(parseMessage(fields.slice(0, -1).join(";"), "environment").kind).toBe("unknown");
    expect(parseMessage(`${fields.join(";")};extra`, "environment").kind).toBe("unknown");
    expect(parseMessage(fields.join(";"), "plant").kind).toBe("unknown");
  });

  it.each([
    ["P001", "Plant moisture sensor not found", "plant"],
    ["P002", "Water-level sensor not found", "waterLevelSensor"],
    ["P003", "Water pump actuator not found", "pump"],
    ["P004", "Plant moisture sensor does not have the specified water pump assigned", "plant,pump"],
    ["P005", "Plant moisture sensor not found", "plant"],
    ["P006", "Plant moisture sensor reading failed its range check", "plant"],
    ["P007", "Plant moisture sensor is disconnected or open", "plant"],
    ["P008", "Plant moisture sensor voltage is high or shorted to voltage", "plant"],
    ["P009", "Plant moisture sensor voltage is low or shorted to ground", "plant"],
    ["P010", "Watering attempts exceeded the threshold; watering is disabled for the plant moisture sensor", "plant"],
    ["P011", "Unable to add plant moisture sensor; maximum plant moisture sensor count reached", ""],
    ["P012", "Unable to add plant moisture sensor; plant moisture sensor ID already exists", "plant"],
    ["P013", "Unable to add water-level sensor; maximum sensor count reached", "waterLevelSensor"],
    ["P014", "Unable to add water-level sensor; sensor ID already exists", "waterLevelSensor"],
    ["P015", "Unable to add water pump; maximum pump count reached", "pump"],
    ["P016", "Unable to add water pump; pump ID already exists", "pump"],
    ["P017", "Unable to update plant moisture sensor; plant moisture sensor not found", "plant"],
    ["P018", "Unable to assign water valve; plant moisture sensor not found", "plant"],
    ["E001", "Zone not found", "zone"],
    ["E002", "Unable to add zone; maximum zone count reached", "zone"],
    ["E003", "Unable to add zone; zone ID already exists", "zone"],
    ["E004", "Fan actuator not found", "fan"],
    ["E005", "Unable to add fan actuator; maximum fan actuator count reached", "fan"],
    ["E006", "Unable to add fan actuator; fan actuator ID already exists", "fan"],
    ["E007", "Heater actuator not found", "heater"],
    ["E008", "Unable to add heater actuator; maximum heater actuator count reached", "heater"],
    ["E009", "Unable to add heater actuator; heater actuator ID already exists", "heater"],
    ["E010", "Humidifier actuator not found", "humidifier"],
    ["E011", "Unable to add humidifier actuator; maximum humidifier actuator count reached", "humidifier"],
    ["E012", "Unable to add humidifier actuator; humidifier actuator ID already exists", "humidifier"],
    ["E013", "Humidity/temperature sensor not found", "humidityTempSensor"],
    ["E014", "Unable to add humidity/temperature sensor; maximum humidity/temperature sensor count reached", "humidityTempSensor"],
    ["E015", "Unable to add humidity/temperature sensor; humidity/temperature sensor ID already exists", "humidityTempSensor"],
    ["E016", "Light sensor not found", "luminositySensor"],
    ["E017", "Unable to add light sensor; maximum sensor count reached", "luminositySensor"],
    ["E018", "Unable to add light sensor; sensor ID already exists", "luminositySensor"],
    ["E019", "Light actuator not found", "light"],
    ["E020", "Unable to add light actuator; maximum light actuator count reached", "light"],
    ["E021", "Unable to add light actuator; light actuator ID already exists", "light"],
    ["E022", "Heating temperature not set; heat-on temperature must be lower than heat-off temperature", "zone"],
    ["E023", "Cooling temperature not set; cooling-on temperature must be greater than cooling-off temperature", "zone"],
    ["E024", "Unable to read humidity/temperature sensor", "humidityTempSensor"],
    ["E025", "Unable to read light sensor", "luminositySensor"],
    ["E026", "Automatic heating, cooling, or humidity control was disabled because no valid sensor reading was available for the zone; clear the affected sensor error to re-enable it", "zone"],
    ["E027", "Automatically switched to timer mode; clear the sensor error and use eL to re-enable sensor-and-timer automatic lighting", "zone"],
    ["E028", "Unable to add humidity/temperature sensor; sensor type is invalid", "humidityTempSensor"],
    ["W001", "Window open temperature must be greater than close temperature", ""],
    ["U100", "Message timed out because no newline was received", ""],
    ["U101", "Invalid command; the original message is returned", ""],
    ["U102", "Invalid parsed data; the original message is returned", ""],
    ["U103", "Invalid date while setting time; the original message is returned", ""],
    ["U104", "Invalid time while setting time; the original message is returned", ""],
  ])("parses documented error %s", (code, description, parameterList) =>
  {
    const parameters = parameterList ? parameterList.split(",") : [];
    const fields = parameters.map((_, index) => String(index + 7));
    const message = parseMessage([code, ...fields].join(";"));

    expect(message).toMatchObject({
      kind: "error",
      code,
      description,
      scope: { P: "plant", E: "environment", W: "window", U: "board" }[code[0]],
    });
    if(message.kind !== "error") throw new Error("expected error");

    parameters.forEach((parameter, index) =>
    {
      const expected = index + 7;

      if(parameter === "plant") expect(message.plant).toBe(expected);
      else if(parameter === "pump") expect(message.pump).toBe(expected);
      else
      {
        expect(message.target).toBe(parameter);
        expect(message.targetId).toBe(expected);
      }
    });
  });

  it("keeps an echoed command and rejects missing or invalid error parameters", () =>
  {
    for(const code of ["U101", "U102", "U103", "U104"])
      expect(parseMessage(`${code};bad;command`)).toMatchObject({ kind: "error", code, detail: "bad;command" });
    for(const line of ["P007", "P004;1", "E024;bad", "W001;1", "U100;extra"])
    {
      expect(parseMessage(line).kind).toBe("unknown");
    }
  });
});
