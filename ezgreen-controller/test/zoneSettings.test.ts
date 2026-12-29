import { describe, expect, it } from "vitest";
import { parseZoneSettings } from "../src/parser/zoneSettings.ts";

describe("zone settings validation", () =>
{
  it("rejects temperatures that violate board ordering at REAL precision", () =>
  {
    expect(parseZoneSettings({ target: "cooling", dayOn: 80, dayOff: 80, nightOn: 75, nightOff: 70 })).toBeNull();
    expect(parseZoneSettings({ target: "cooling", dayOn: 80.000001, dayOff: 80, nightOn: 75, nightOff: 70 })).toBeNull();
    expect(parseZoneSettings({ target: "heating", dayOn: 70, dayOff: 65, nightOn: 60, nightOff: 65,
      stage2Differential: 2, stage2DelaySeconds: 30 })).toBeNull();
    expect(parseZoneSettings({ target: "heating", dayOn: 60, dayOff: 65, nightOn: 60, nightOff: 65,
      stage2Differential: -1, stage2DelaySeconds: 30 })).toBeNull();
    expect(parseZoneSettings({ target: "heating", dayOn: 60, dayOff: 65, nightOn: 60, nightOff: 65,
      stage2Differential: 1, stage2DelaySeconds: 2147483648 })).toBeNull();
  });

  it("rejects non-finite, out-of-range, fractional, and extra fields", () =>
  {
    for(const input of [
      { target: "humidity", day: 101, night: 50 }, { target: "humidity", day: NaN, night: 50 },
      { target: "lightThreshold", value: -1 }, { target: "lightThreshold", value: Infinity },
      { target: "climateInterval", milliseconds: 1.5 }, { target: "lightInterval", milliseconds: 4294967297 },
      { target: "lightInterval", milliseconds: 1, extra: true },
    ]) expect(parseZoneSettings(input)).toBeNull();
    expect(parseZoneSettings({ target: "lightInterval", milliseconds: 4294967296 })).not.toBeNull();
  });
});
