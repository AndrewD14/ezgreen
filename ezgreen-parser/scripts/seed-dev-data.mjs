// Fills the dev database with realistic-looking readings for the last N days:  npm run db:seed [-- --days 14]
// Remove them again with:  npm run db:seed -- --clear
// Seeded rows use device names starting with "seed:" so they never mix with real boards.

import pg from "pg";

try
{
  process.loadEnvFile(".env");
}
catch
{
  // No .env; rely on the process environment.
}

const { PGHOST, PGPORT, PGDB, PGUSER, PGPASS } = process.env;

if(!PGHOST || !PGDB || !PGUSER || !PGPASS)
{
  console.error("PGHOST, PGDB, PGUSER and PGPASS must be set (see .env.example)");
  process.exit(1);
}

const args = process.argv.slice(2);
const clearOnly = args.includes("--clear");
const daysArg = args.indexOf("--days");
const DAYS = daysArg >= 0 ? Number(args[daysArg + 1]) : 14;

if(!Number.isInteger(DAYS) || DAYS < 1 || DAYS > 366)
{
  console.error("--days must be an integer between 1 and 366");
  process.exit(1);
}

const SEED_PREFIX = "seed:";
const ENV_DEVICE = `${SEED_PREFIX}envMCU`;
const PLANT_DEVICES = [`${SEED_PREFIX}p1MCU`, `${SEED_PREFIX}p2MCU`];
// Boards average their sensors and report one value per zone; sensor-level rows are never produced.
const ZONES = [1, 2];
// Plants the "user" created. Plant N sits on sensor port N of its board. One plant has no sensor attached,
// so its port stays a free spare and the board sends no readings for it.
const PLANT_CATALOG = [
  { device: 0, plant: 1, name: "Lettuce", image: "/plants/lettuce.jpg" },
  { device: 0, plant: 2, name: "Cucumber", image: "/plants/cucumber.webp" },
  { device: 0, plant: 3, name: "Basil" },
  { device: 1, plant: 1, name: "Peppers" },
  // Sensor fails a few hours before the end of the window: readings stop and the board reports P007.
  { device: 1, plant: 2, name: "Strawberries", failHoursAgo: 3 },
  { device: 1, plant: 3, name: "Tomato", noSensor: true },
];
const SENSOR_PORTS = [1, 2, 3, 4];             // moisture sensor ports wired on each plant board
const CAL = { dry: 1.2, wet: 3.1 };            // volts: dry soil reads low, saturated soil reads high
const STEP_MS = 10 * 60 * 1000;                // one reading every 10 minutes
const BATCH = 1000;                            // rows per INSERT

// Deterministic noise so re-seeding produces the same curves.
function mulberry32(seed)
{
  return () => {
    seed |= 0;
    seed = (seed + 0x6d2b79f5) | 0;

    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);

    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;

    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rand = mulberry32(42);
const noise = (amplitude) => (rand() * 2 - 1) * amplitude;
const round2 = (n) => Math.round(n * 100) / 100;
const clamp = (n, lo, hi) => Math.min(hi, Math.max(lo, n));

function localDayKey(date)
{
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");

  return `${y}-${m}-${d}`;
}

/** Hours since local midnight as a float, e.g. 14.5 for 2:30 pm. */
function localHour(date)
{
  return date.getHours() + date.getMinutes() / 60;
}

// Temperature: coolest just before dawn (~5 am), warmest mid-afternoon (~3 pm).
function temperatureAt(date, offset)
{
  const phase = ((localHour(date) - 15) / 24) * 2 * Math.PI;

  return round2(68 + 6 * Math.cos(phase) + offset + noise(0.4));
}

// Humidity moves opposite to temperature.
function humidityAt(date, offset)
{
  const phase = ((localHour(date) - 5) / 24) * 2 * Math.PI;

  return round2(clamp(55 + 10 * Math.cos(phase) + offset + noise(1.5), 20, 90));
}

// Light: 0 at night, a bell between sunrise and sunset with some cloud noise.
function lightAt(date, sun, offset)
{
  const t = date.getTime();

  if(t <= sun.sunrise || t >= sun.sunset) return 0;

  const progress = (t - sun.sunrise) / (sun.sunset - sun.sunrise);
  const bell = Math.sin(progress * Math.PI);

  return round2(clamp(850 * bell * (1 + offset) + noise(60), 0, 1200));
}

// Soil moisture drains for ~2 days then is watered back up; each plant on its own schedule.
// Returns the sensor voltage (what the board sends); percent is derived from the calibration on display.
function moistureAt(date, startMs, plantPhaseMs, cycleMs)
{
  const into = ((date.getTime() + plantPhaseMs) % cycleMs) / cycleMs;
  const attempt = Math.floor((date.getTime() + plantPhaseMs) / cycleMs) - Math.floor((startMs + plantPhaseMs) / cycleMs);
  const percent = clamp(78 - 38 * into + noise(0.8), 25, 85);

  return { value: round2(CAL.dry + (percent / 100) * (CAL.wet - CAL.dry)), attempt };
}

async function insertRows(client, table, columns, rows, returning)
{
  const returned = [];

  for(let i = 0; i < rows.length; i += BATCH)
  {
    const chunk = rows.slice(i, i + BATCH);
    const params = [];
    const tuples = chunk.map((row) => {
      const slots = row.map((v) => {
        params.push(v);

        return `$${params.length}`;
      });

      return `(${slots.join(", ")})`;
    });

    const sql = `INSERT INTO ${table} (${columns.join(", ")}) VALUES ${tuples.join(", ")}${returning ? ` RETURNING ${returning}` : ""}`;
    const result = await client.query(sql, params);

    if(returning) returned.push(...result.rows.map((r) => r[returning]));
  }

  console.info(`  ${table}: ${rows.length} rows`);

  return returned;
}

async function clearSeed(client)
{
  for(const table of ["plants", "plant_moisture", "temperature", "humidity", "luminosity", "connection_events", "unparsed_messages", "device_errors", "plant_sensors", "environment_sensors", "water_level_sensors"])
  {
    const { rowCount } = await client.query(`DELETE FROM ${table} WHERE device LIKE $1`, [`${SEED_PREFIX}%`]);

    if(rowCount) console.info(`  removed ${rowCount} rows from ${table}`);
  }
}

/** Sunrise/sunset per local day from sun_times, falling back to 6:30 / 18:30 local. */
async function loadSunTimes(client, start, end)
{
  const { rows } = await client.query(
    `SELECT DISTINCT ON (day) to_char(day, 'YYYY-MM-DD') AS day, sunrise, sunset
       FROM sun_times
      WHERE day BETWEEN $1::date AND $2::date
      ORDER BY day, fetched_at DESC`,
    [localDayKey(start), localDayKey(end)],
  );

  const byDay = new Map(rows.map((r) => [r.day, r]));

  return (date) => {
    const row = byDay.get(localDayKey(date));

    if(row?.sunrise && row?.sunset) return { sunrise: row.sunrise.getTime(), sunset: row.sunset.getTime() };

    const sunrise = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 6, 30);
    const sunset = new Date(date.getFullYear(), date.getMonth(), date.getDate(), 18, 30);

    return { sunrise: sunrise.getTime(), sunset: sunset.getTime() };
  };
}

const client = new pg.Client({ host: PGHOST, port: Number(PGPORT) || 5432, database: PGDB, user: PGUSER, password: PGPASS });

await client.connect();

try
{
  console.info("clearing previous seed rows");
  await clearSeed(client);

  if(clearOnly)
  {
    console.info("done");
  }
  else
  {
    const now = new Date();
    const end = new Date(Math.floor(now.getTime() / STEP_MS) * STEP_MS);
    const start = new Date(end.getFullYear(), end.getMonth(), end.getDate() - (DAYS - 1), 0, 0, 0, 0);
    const sunFor = await loadSunTimes(client, start, end);
    const bootTime = start.getTime();

    console.info(`seeding ${DAYS} day(s): ${start.toLocaleString()} -> ${end.toLocaleString()}`);

    const zoneOffset = { 1: -0.6, 2: 0.9 };
    const lightOffset = { 1: -0.08, 2: 0.05 };
    const temperature = [];
    const humidity = [];
    const luminosity = [];
    const moisture = [];
    const measurementCols = ["device", "sensor", "zone", "value", "device_time", "received_at"];

    for(let t = start.getTime(); t <= end.getTime(); t += STEP_MS)
    {
      const at = new Date(t);
      const deviceTime = t - bootTime;
      const sun = sunFor(at);

      for(const zone of ZONES)
      {
        temperature.push([ENV_DEVICE, null, zone, temperatureAt(at, zoneOffset[zone]), deviceTime, at]);
        humidity.push([ENV_DEVICE, null, zone, humidityAt(at, -zoneOffset[zone] * 2), deviceTime, at]);
        luminosity.push([ENV_DEVICE, null, zone, lightAt(at, sun, lightOffset[zone]), deviceTime, at]);
      }

      // Moisture changes slowly; one reading an hour is plenty. Plants without a sensor send nothing,
      // and a failed sensor stops reporting.
      if(at.getMinutes() === 0)
      {
        for(const p of PLANT_CATALOG)
        {
          if(p.noSensor) continue;
          if(p.failHoursAgo && t > end.getTime() - p.failHoursAgo * 60 * 60 * 1000) continue;

          const cycleMs = (40 + p.device * 6 + p.plant * 4) * 60 * 60 * 1000;
          const phaseMs = (p.device * 7 + p.plant * 11) * 60 * 60 * 1000;
          const { value, attempt } = moistureAt(at, start.getTime(), phaseMs, cycleMs);

          moisture.push([PLANT_DEVICES[p.device], p.plant, value, attempt, deviceTime, at]);
        }
      }
    }

    const connections = [];

    for(const device of [ENV_DEVICE, ...PLANT_DEVICES])
    {
      const path = `/dev/tty${device.slice(SEED_PREFIX.length)}`;

      connections.push([device, path, "connected", start]);

      // One blip per device somewhere in the window.
      const blip = new Date(start.getTime() + rand() * (end.getTime() - start.getTime()));

      connections.push([device, path, "disconnected", blip]);
      connections.push([device, path, "connected", new Date(blip.getTime() + 8000 + rand() * 20000)]);
    }

    // Board error reports: the failed sensor's P007, plus an old one that was already cleared.
    const errors = [];

    for(const p of PLANT_CATALOG)
    {
      if(!p.failHoursAgo) continue;

      const failedAt = new Date(end.getTime() - p.failHoursAgo * 60 * 60 * 1000 + 60_000);

      errors.push([PLANT_DEVICES[p.device], "plant", "P007", "Moisture sensor is disconnected or open", p.plant, null, failedAt, null]);
    }

    const oldErrorAt = new Date(start.getTime() + 2 * 24 * 60 * 60 * 1000);

    errors.push([PLANT_DEVICES[0], "plant", "P006", "Moisture sensor for plant failed in range", 1, null, oldErrorAt, new Date(oldErrorAt.getTime() + 30 * 60_000)]);

    // Sensor hardware matching the readings above, plus unassigned spares so the "pick a free sensor"
    // flow has something to offer.
    const envSensors = [];
    const envCols = ["device", "kind", "model", "serial_bus", "board", "port", "sensor_id", "zone", "enabled", "created_at", "updated_at"];

    for(const zone of ZONES)
    {
      envSensors.push([ENV_DEVICE, "humidity_temp", zone === 1 ? "sht45" : "dht22", 1, 1, zone, zone, zone, true, start, start]);
      envSensors.push([ENV_DEVICE, "luminosity", null, 1, 1, 4 + zone, zone, zone, true, start, start]);
    }

    envSensors.push([ENV_DEVICE, "humidity_temp", "sht45", 1, 1, 3, null, null, true, start, start]);
    envSensors.push([ENV_DEVICE, "luminosity", null, 1, 1, 7, null, null, false, start, start]);

    // Every plant board has SENSOR_PORTS wired; plants reference theirs by id below.
    const plantSensors = [];
    const plantCols = ["device", "serial_bus", "board", "port", "calibration_dry", "calibration_wet", "enabled", "created_at", "updated_at"];

    for(const device of PLANT_DEVICES)
    {
      for(const port of SENSOR_PORTS) plantSensors.push([device, 1, 1, port, CAL.dry, CAL.wet, true, start, start]);
    }

    const waterSensors = [[PLANT_DEVICES[0], 1, 1, 2, 1, true, start, start]];
    const waterCols = ["device", "sensor_id", "serial_bus", "board", "port", "enabled", "created_at", "updated_at"];

    await insertRows(client, "temperature", measurementCols, temperature);
    await insertRows(client, "humidity", measurementCols, humidity);
    await insertRows(client, "luminosity", measurementCols, luminosity);
    await insertRows(client, "plant_moisture", ["device", "plant", "value", "watering_attempt", "device_time", "received_at"], moisture);
    await insertRows(client, "connection_events", ["device", "path", "event", "at"], connections);
    await insertRows(client, "device_errors", ["device", "scope", "code", "description", "plant", "pump", "received_at", "cleared_at"], errors);
    await insertRows(client, "environment_sensors", envCols, envSensors);
    await insertRows(client, "water_level_sensors", waterCols, waterSensors);

    const sensorIds = await insertRows(client, "plant_sensors", plantCols, plantSensors, "id");
    const sensorIdFor = (deviceIndex, port) => sensorIds[deviceIndex * SENSOR_PORTS.length + SENSOR_PORTS.indexOf(port)];

    const plants = PLANT_CATALOG.map((p, i) => [
      p.name,
      p.image ?? null,
      PLANT_DEVICES[p.device],
      p.plant,
      p.noSensor ? null : sensorIdFor(p.device, p.plant),
      45 + (i % 3) * 5,            // desired moisture band, percent
      70 + (i % 3) * 5,
      true,
      start,
      start,
    ]);

    await insertRows(client, "plants", ["name", "image_url", "device", "plant", "plant_sensor_id", "moisture_low", "moisture_high", "watering_enabled", "created_at", "updated_at"], plants);

    console.info("done");
  }
}
finally
{
  await client.end();
}
