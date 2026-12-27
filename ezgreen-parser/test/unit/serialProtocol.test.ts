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
});
