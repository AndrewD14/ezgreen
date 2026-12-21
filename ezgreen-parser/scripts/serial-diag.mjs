// Standalone serial diagnostic: same serialport + ReadlineParser setup as the daemon.
// Run on the server with the daemon STOPPED:  node scripts/serial-diag.mjs [--baud=115200] /dev/ttyACM2 [/dev/ttyACM0 ...]
// Prints every bad line with timing context and a per-port summary every 10 s.

import { ReadlineParser, SerialPort } from "serialport";

const SUMMARY_MS = 10000;
const HEX_CHUNKS = 8;

const KNOWN = new Set(["dn", "pm", "gw", "gh", "gl", "gt", "gZ", "gH", "gL", "zF", "zH", "zT", "wc", "dF", "dT", "dH", "dh", "dL", "dl", "dZ"]);

const args = process.argv.slice(2);
const baudArg = args.find((a) => a.startsWith("--baud="));
const BAUD = baudArg ? Number(baudArg.slice("--baud=".length)) : 1000000;
const paths = args.filter((a) => !a.startsWith("--"));

if(paths.length === 0 || !Number.isInteger(BAUD) || BAUD <= 0)
{
  console.error("usage: node scripts/serial-diag.mjs [--baud=115200] /dev/ttyACM2 [more ports...]");
  process.exit(1);
}

function isBad(line)
{
  const fields = line.trim().replace(/^\((.*)\)$/, "$1").replace(/^([A-Za-z]{2}):/, "$1;").split(";");

  if(fields.at(-1) === "") fields.pop();

  const prefix = fields[0];

  if(/^[PE]\d{3}$/.test(prefix)) return false;

  if(!KNOWN.has(prefix)) return true;

  return fields.slice(1).some((f) => f !== "on" && f !== "off" && !/^-?\d+$/.test(f) && !/^[a-zA-Z]$/.test(f) && !/^[0-9A-Fa-f]+$/.test(f));
}

function show(s)
{
  return JSON.stringify(s).slice(1, -1);
}

for(const path of paths)
{
  const stats = { lines: 0, bad: 0, bytes: 0, chunks: 0, maxGapMs: 0, maxChunk: 0 };
  let lastChunkAt = 0;
  let lastGapMs = 0;
  let lastChunkLen = 0;
  let prevLine = "";

  const port = new SerialPort({ path, baudRate: BAUD, autoOpen: false });
  const parser = port.pipe(new ReadlineParser({ delimiter: "\n" }));

  port.on("data", (chunk) => {
    const now = performance.now();

    if(lastChunkAt) lastGapMs = now - lastChunkAt;

    lastChunkAt = now;
    lastChunkLen = chunk.length;
    stats.chunks++;
    stats.bytes += chunk.length;
    stats.maxGapMs = Math.max(stats.maxGapMs, lastGapMs);
    stats.maxChunk = Math.max(stats.maxChunk, chunk.length);

    if(stats.chunks <= HEX_CHUNKS) console.log(`[${path}] chunk ${stats.chunks} hex=${chunk.toString("hex")} text="${show(chunk.toString("latin1"))}"`);
  });

  parser.on("data", (line) => {
    stats.lines++;

    // Port was opened mid-line; the first line is always a fragment.
    if(stats.lines > 1 && isBad(line))
    {
      stats.bad++;
      console.log(
        `[${path}] BAD #${stats.bad}  "${show(line)}"  prev="${show(prevLine)}"  ` +
        `chunk=${lastChunkLen}b  gapBeforeChunk=${lastGapMs.toFixed(1)}ms  line#${stats.lines}`,
      );
    }

    prevLine = line;
  });

  port.on("error", (err) => console.error(`[${path}] error:`, err.message));
  port.on("close", () => console.error(`[${path}] closed`));

  port.open((err) => {
    if(err)
    {
      console.error(`[${path}] open failed:`, err.message);

      return;
    }

    console.log(`[${path}] open @ ${BAUD}`);
  });

  setInterval(() => {
    const pct = stats.lines ? ((stats.bad / stats.lines) * 100).toFixed(3) : "0";

    console.log(
      `[${path}] lines=${stats.lines} bad=${stats.bad} (${pct}%) bytes=${stats.bytes} ` +
      `chunks=${stats.chunks} maxChunk=${stats.maxChunk}b maxGap=${stats.maxGapMs.toFixed(0)}ms`,
    );
  }, SUMMARY_MS);
}
