import type { SerialDeviceConfig } from "./serialUsb.js";

// `port` is the expected path; the collector only opens it if listPorts() reports it.
export const DEFAULT_BAUD_RATE = 1000000;

const piDevices: SerialDeviceConfig[] = [
  { name: "p1MCU", boardType: "plant", port: "/dev/ttyP1MCU", baudRate: DEFAULT_BAUD_RATE },
  { name: "p2MCU", boardType: "plant", port: "/dev/ttyP2MCU", baudRate: DEFAULT_BAUD_RATE },
  { name: "envMCU", boardType: "environment", port: "/dev/ttyEnvMCU", baudRate: DEFAULT_BAUD_RATE },
  { name: "winMCU", boardType: "window", port: "/dev/ttyWinMCU", baudRate: DEFAULT_BAUD_RATE },
];

// Dev boards on the Windows machine; serial numbers pin them even if COM numbers change.
// These test sketches still run at 2M; the real boards were moved to 1M.
const TEST_BAUD_RATE = 2000000;

const windowsDevices: SerialDeviceConfig[] = [
  { name: "testMCU", port: "COM5", baudRate: TEST_BAUD_RATE, serialNumber: "85139303331351B0C132" },
  { name: "testMCU2", port: "COM6", baudRate: TEST_BAUD_RATE, serialNumber: "A&2FCA44E3&0&10" },
];

export const deviceConfigs: SerialDeviceConfig[] = process.platform === "win32" ? windowsDevices : piDevices;
