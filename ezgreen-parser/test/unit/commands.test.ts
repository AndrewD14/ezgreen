import { describe, expect, it } from "vitest";
import { COMMANDS, formatCommand, parseCommand } from "../../src/serial/commands.js";

const cases = [
  ["plant.addPlant", () => formatCommand("plant.addPlant", 1, 2, 3, 4, 1.2, 3.1, 40, 70), "ap;1;2;3;4;1.2;3.1;40;70\n"],
  ["plant.addWaterLevelSensor", () => formatCommand("plant.addWaterLevelSensor", 1, 2, 3, 4), "aw;1;2;3;4\n"],
  ["plant.addPump", () => formatCommand("plant.addPump", 1, 2, 3, 4), "aW;1;2;3;4\n"],
  ["plant.actuator", () => formatCommand("plant.actuator", 1, 2, 3, true), "ca;1;2;3;o\n"],
  ["plant.calibrateMoisture", () => formatCommand("plant.calibrateMoisture", 1, 2, 3, 4), "cs;m;1;2;3;4\n"],
  ["plant.calibrateWaterLevel", () => formatCommand("plant.calibrateWaterLevel", 1, 2, 3, 4), "cs;w;1;2;3;4\n"],
  ["plant.clearError", () => formatCommand("plant.clearError", 1), "ce;1\n"],
  ["plant.deviceInfo", () => formatCommand("plant.deviceInfo", "V", 1), "di;V;1\n"],
  ["plant.done", () => formatCommand("plant.done"), "dn\n"],
  ["plant.initialize", () => formatCommand("plant.initialize"), "ip\n"],
  ["plant.watering", () => formatCommand("plant.watering", 1, false), "pe;1;0\n"],
  ["plant.interval", () => formatCommand("plant.interval", 60), "pt;60\n"],
  ["plant.valve", () => formatCommand("plant.valve", 1, 2, 3, 4, 5, 6), "pv;1;2;3;4;5;6\n"],
  ["plant.removePlant", () => formatCommand("plant.removePlant", 1), "rd;p;1\n"],
  ["plant.removeValve", () => formatCommand("plant.removeValve", 1), "rd;v;1\n"],
  ["plant.removeWaterLevelSensor", () => formatCommand("plant.removeWaterLevelSensor", 1), "rd;w;1\n"],
  ["plant.removePump", () => formatCommand("plant.removePump", 1), "rd;W;1\n"],
  ["plant.relayExpanders", () => formatCommand("plant.relayExpanders", 1, 2, 3), "re;1;2;3\n"],
  ["plant.readPlant", () => formatCommand("plant.readPlant", 1), "sp;1\n"],
  ["plant.readWaterLevel", () => formatCommand("plant.readWaterLevel", 1), "sw;1\n"],
  ["plant.clock", () => formatCommand("plant.clock", 2028, 2, 29, 23, 59, 58), "ts;2028;2;29;23;59;58\n"],
  ["plant.updatePlant", () => formatCommand("plant.updatePlant", 1, 2, 3, 4, 1.2, 3.1, 40, 70), "up;1;p;2;3;4;1.2;3.1;40;70\n"],
  ["plant.updateValve", () => formatCommand("plant.updateValve", 1, 2, 3, 4, 5), "up;1;v;2;3;4;5\n"],
  ["plant.updatePump", () => formatCommand("plant.updatePump", 1, 2), "up;1;w;2\n"],
  ["environment.addFan", () => formatCommand("environment.addFan", 1, 2, 3, 4, 5), "aF;1;2;3;4;5\n"],
  ["environment.addDht22", () => formatCommand("environment.addDht22", 1, 2, 3, 4, 5), "ah;1;d;2;3;4;5\n"],
  ["environment.addCht832x", () => formatCommand("environment.addCht832x", 1, 2, 3, 4, 5, "4", "4"), "ah;1;c;2;3;4;5;4;4\n"],
  ["environment.addSht45", () => formatCommand("environment.addSht45", 1, 2, 3, 4, 5, "4", "4"), "ah;1;s;2;3;4;5;4;4\n"],
  ["environment.addHumidifier", () => formatCommand("environment.addHumidifier", 1, 2, 3, 4, 5), "aH;1;2;3;4;5\n"],
  ["environment.addLuminositySensor", () => formatCommand("environment.addLuminositySensor", 1, 2, 3, 4, 5, "3", "9"), "al;1;2;3;4;5;3;9\n"],
  ["environment.addLight", () => formatCommand("environment.addLight", 1, 2, 3, 4, 5), "aL;1;2;3;4;5\n"],
  ["environment.addHeater", () => formatCommand("environment.addHeater", 1, 2, 3, 4, 5, 6, 7, 8, 9), "aT;1;2;3;4;5;6;7;8;9\n"],
  ["environment.addZone", () => formatCommand("environment.addZone", 1), "az;1\n"],
  ["environment.actuator", () => formatCommand("environment.actuator", 1, 2, 3, true), "ca;1;2;3;1\n"],
  ["environment.cooling", () => formatCommand("environment.cooling", 1, false), "cC;1;0\n"],
  ["environment.clearError", () => formatCommand("environment.clearError", "h", 1), "ce;h;1\n"],
  ["environment.heating", () => formatCommand("environment.heating", 1, 2), "cH;1;2\n"],
  ["environment.humidifiers", () => formatCommand("environment.humidifiers", 1, true), "cM;1;1\n"],
  ["environment.deviceInfo", () => formatCommand("environment.deviceInfo", "z", 1), "di;z;1\n"],
  ["environment.done", () => formatCommand("environment.done"), "dn\n"],
  ["environment.autoCooling", () => formatCommand("environment.autoCooling", 1, true), "ec;1;1\n"],
  ["environment.autoHeating", () => formatCommand("environment.autoHeating", 1, true), "eh;1;1\n"],
  ["environment.autoHumidity", () => formatCommand("environment.autoHumidity", 1, true), "eH;1;1\n"],
  ["environment.autoLighting", () => formatCommand("environment.autoLighting", 1, true), "eL;1;1\n"],
  ["environment.humiditySchedule", () => formatCommand("environment.humiditySchedule", 1, 6, 30, 18, 30), "Ht;1;6;30;18;30\n"],
  ["environment.removeFan", () => formatCommand("environment.removeFan", 1), "rd;F;1\n"],
  ["environment.removeHumiditySensor", () => formatCommand("environment.removeHumiditySensor", 1), "rd;h;1\n"],
  ["environment.removeHumidifier", () => formatCommand("environment.removeHumidifier", 1), "rd;H;1\n"],
  ["environment.removeLuminositySensor", () => formatCommand("environment.removeLuminositySensor", 1), "rd;l;1\n"],
  ["environment.removeLight", () => formatCommand("environment.removeLight", 1), "rd;L;1\n"],
  ["environment.removeHeater", () => formatCommand("environment.removeHeater", 1), "rd;T;1\n"],
  ["environment.removeZone", () => formatCommand("environment.removeZone", 1), "rd;z;1\n"],
  ["environment.relayExpanders", () => formatCommand("environment.relayExpanders", 1, 2, 3), "re;1;2;3\n"],
  ["environment.coolingTemperatures", () => formatCommand("environment.coolingTemperatures", 1, 80.5, 75, 78, 73), "sC;1;80.5;75;78;73\n"],
  ["environment.lightThreshold", () => formatCommand("environment.lightThreshold", 1, 250.5), "sD;1;250.5\n"],
  ["environment.readHumidity", () => formatCommand("environment.readHumidity", 1, 2), "sh;1;2\n"],
  ["environment.heatingTemperatures", () => formatCommand("environment.heatingTemperatures", 1, 60, 65, 55, 60, 2.5, 120), "sH;1;60;65;55;60;2.5;120\n"],
  ["environment.readLuminosity", () => formatCommand("environment.readLuminosity", 1, 2), "sl;1;2\n"],
  ["environment.lightSchedule", () => formatCommand("environment.lightSchedule", 1, 6, 30, 18, 30), "sL;1;6;30;18;30\n"],
  ["environment.humidityTargets", () => formatCommand("environment.humidityTargets", 1, 55.5, 60), "sM;1;55.5;60\n"],
  ["environment.readTemperature", () => formatCommand("environment.readTemperature", 1, 2), "st;1;2\n"],
  ["environment.clock", () => formatCommand("environment.clock", 2026, 1, 2, 3, 4, 5), "ts;2026;1;2;3;4;5\n"],
  ["environment.temperatureSchedule", () => formatCommand("environment.temperatureSchedule", 1, 6, 30, 18, 30), "Tt;1;6;30;18;30\n"],
  ["environment.lightInterval", () => formatCommand("environment.lightInterval", 1, 4294967296), "zl;1;4294967296\n"],
  ["environment.climateInterval", () => formatCommand("environment.climateInterval", 1, 0), "zt;1;0\n"],
  ["window.automatic", () => formatCommand("window.automatic", "f", "o", true), "am;f;o;1\n"],
  ["window.control", () => formatCommand("window.control", "a", "s"), "cw;a;s\n"],
  ["window.readAutomatic", () => formatCommand("window.readAutomatic"), "sa\n"],
  ["window.temperatures", () => formatCommand("window.temperatures", "s", 80.5, 70), "st;s;80.5;70\n"],
  ["window.zone", () => formatCommand("window.zone", 1), "sz;1\n"],
  ["window.clock", () => formatCommand("window.clock", 2026, 1, 2, 3, 4, 5), "ts;2026;1;2;3;4;5\n"],
] as const;

describe("formatCommand", () =>
{
  it.each(cases)("formats %s", (_name, format, expected) =>
  {
    expect(format()).toBe(expected);
    const board = _name.split(".")[0];
    if(board !== "plant" && board !== "environment" && board !== "window") throw new Error("invalid board");
    expect(parseCommand(board, expected)?.name).toBe(_name);
  });

  it("does not recognize malformed or wrong-board commands", () =>
  {
    expect(parseCommand("window", "dn\n")).toBeNull();
    expect(parseCommand("plant", "ca;1;2;3;1\n")).toBeNull();
    expect(parseCommand("environment", "ca;1;2;3;o\n")).toBeNull();
    expect(parseCommand("plant", "ts;2025;2;29;0;0;0\n")).toBeNull();
  });

  it("covers the complete command catalog", () =>
  {
    expect(cases.map(([name]) => name).sort()).toEqual(Object.keys(COMMANDS).sort());
  });

  it("rejects malformed, out-of-range, and injected fields", () =>
  {
    for(const args of [
      ["plant.clock", 2025, 2, 29, 1, 2, 3],
      ["plant.clock", 2026, 1, 1, 24, 0, 0],
      ["environment.lightInterval", 1, 4294967297],
      ["environment.heating", 1, 3],
      ["environment.addSht45", 1, 2, 3, 4, 5, ";", "4"],
      ["window.control", "a", "x"],
      ["plant.addPlant", -1, 1, 1, 1, 1, 2, 40, 70],
      ["plant.done", "extra"],
      ["plant.interval", Infinity],
      ["missing"],
      ["toString"],
    ])
    {
      expect(() => Reflect.apply(formatCommand, undefined, args)).toThrow();
    }
    expect(formatCommand("plant.actuator", 1, 2, 3, false)).toBe("ca;1;2;3;f\n");
  });
});
