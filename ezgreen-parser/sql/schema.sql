-- Tables for the ezgreen database. Apply with: npm run db:schema
-- Measurement/event tables are written by ezgreen-parser (src/sinks/pgSink.ts); configuration tables
-- (plant_sensors, environment_sensors, water_level_sensors, ...) are written by the website.

-- Replaced by the per-measurement tables below.
DROP TABLE IF EXISTS readings;

-- Sensor hardware registered by the IT person: a row means the sensor is wired to a board and configured.
-- `enabled` = turned on. Assignment happens later from the site: when a user adds a plant or an
-- environment (zone) they pick a free sensor (enabled AND not yet assigned); the site then records the
-- assignment and sends the matching command from "Greenhouse Serial Message Formatting".
-- Boards address a sensor by serial bus -> IO-expander board -> port.
-- Replaced by the per-family tables below.
DROP TABLE IF EXISTS sensors;

-- Soil moisture sensors for the plant boards. The board has no sensor number of its own: `ap` registers
-- the sensor as part of the plant. Which plant a sensor is on lives in plants.plant_sensor_id; a sensor is
-- available when enabled and no plant references it.
-- Calibrate first with cs;m;bus;board;port;id, then assign with ap;plant;bus;board;port;dry;wet;low;high.
CREATE TABLE IF NOT EXISTS plant_sensors (
  id               BIGSERIAL   PRIMARY KEY,
  device           TEXT        NOT NULL,          -- board name from devices.config.ts (p1MCU, ...)
  serial_bus       INTEGER     NOT NULL,
  board            INTEGER     NOT NULL,          -- IO-expander board number on that serial bus
  port             INTEGER     NOT NULL,
  calibration_dry  REAL,                          -- ap mDry / mWet, volts; set during IT calibration
  calibration_wet  REAL,
  enabled          BOOLEAN     NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (device, serial_bus, board, port)
);

-- Assignment moved to plants.plant_sensor_id.
ALTER TABLE plant_sensors DROP COLUMN IF EXISTS plant;

-- Plants the user has created. `device` + `plant` is the plant's identity on its board (ap p#) and joins
-- plant_moisture. `plant_sensor_id` is NULL when the plant was created without a sensor or its sensor was
-- removed; the Plants and plant detail pages flag that. Valve / pump / pot settings (pv) come later.
CREATE TABLE IF NOT EXISTS plants (
  id                BIGSERIAL   PRIMARY KEY,
  name              TEXT        NOT NULL,
  image_url         TEXT,                         -- path under public/ or an absolute URL
  device            TEXT        NOT NULL,
  plant             INTEGER     NOT NULL,
  plant_sensor_id   BIGINT      REFERENCES plant_sensors (id) ON DELETE SET NULL,
  moisture_low      REAL,                         -- ap mLow / mHigh: desired moisture band, percent
  moisture_high     REAL,
  watering_enabled  BOOLEAN     NOT NULL DEFAULT true,   -- pe
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (device, plant),
  UNIQUE (plant_sensor_id),
  CHECK (moisture_low IS NULL OR moisture_high IS NULL OR moisture_low < moisture_high)
);

-- Humidity/temperature (ah) and luminosity (al) sensors for the environment boards. `sensor_id` is the
-- number the site gives the board in ah/al when assigning the sensor to a zone; the board then averages
-- it into that zone's gZ / gH / gL readings.
CREATE TABLE IF NOT EXISTS environment_sensors (
  id               BIGSERIAL   PRIMARY KEY,
  device           TEXT        NOT NULL,          -- board name from devices.config.ts (envMCU, ...)
  kind             TEXT        NOT NULL CHECK (kind IN ('humidity_temp', 'luminosity')),
  model            TEXT        CHECK (model IN ('dht22', 'sht45')),   -- humidity_temp only (ah type d / s)
  serial_bus       INTEGER     NOT NULL,
  board            INTEGER     NOT NULL,
  port             INTEGER     NOT NULL,
  i2c_address      TEXT,                          -- echoed back by dh / dl device info
  sensor_id        INTEGER,                       -- board-side number once assigned
  zone             INTEGER,                       -- zone # once assigned; NULL = available
  enabled          BOOLEAN     NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (device, serial_bus, board, port),
  UNIQUE (device, kind, sensor_id),
  CHECK ((kind = 'humidity_temp') = (model IS NOT NULL)),
  CHECK ((sensor_id IS NULL) = (zone IS NULL))
);

-- Water level sensors (aw) on the plant boards. Registered straight onto the board by IT; nothing for the
-- user to assign.
CREATE TABLE IF NOT EXISTS water_level_sensors (
  id               BIGSERIAL   PRIMARY KEY,
  device           TEXT        NOT NULL,
  sensor_id        INTEGER     NOT NULL,          -- aw sensor #
  serial_bus       INTEGER     NOT NULL,
  board            INTEGER     NOT NULL,
  port             INTEGER     NOT NULL,
  enabled          BOOLEAN     NOT NULL DEFAULT true,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (device, serial_bus, board, port),
  UNIQUE (device, sensor_id)
);

-- pm;plant;value;wateringAttempt;timestamp
CREATE TABLE IF NOT EXISTS plant_moisture (
  id                BIGSERIAL PRIMARY KEY,
  device            TEXT        NOT NULL,
  plant             INTEGER     NOT NULL,
  value             REAL        NOT NULL,
  watering_attempt  INTEGER     NOT NULL,
  device_time       BIGINT      NOT NULL,   -- timestamp field as sent by the Arduino
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS plant_moisture_device_plant_received_at_idx
  ON plant_moisture (device, plant, received_at DESC);

-- gt;sensor;value;timestamp (sensor set) and gZ;zone;value;timestamp (zone set).
-- The boards average their sensors and report per zone; zone rows are the canonical source for the
-- site. Sensor rows are only stored in case a board ever emits gt/gh/gl.
CREATE TABLE IF NOT EXISTS temperature (
  id           BIGSERIAL PRIMARY KEY,
  device       TEXT        NOT NULL,
  sensor       INTEGER,
  zone         INTEGER,
  value        REAL        NOT NULL,
  device_time  BIGINT      NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((sensor IS NULL) <> (zone IS NULL))
);

CREATE INDEX IF NOT EXISTS temperature_device_sensor_received_at_idx
  ON temperature (device, sensor, received_at DESC) WHERE sensor IS NOT NULL;
CREATE INDEX IF NOT EXISTS temperature_device_zone_received_at_idx
  ON temperature (device, zone, received_at DESC) WHERE zone IS NOT NULL;
-- Dashboard day/night buckets scan zone rows by time range across all devices.
CREATE INDEX IF NOT EXISTS temperature_zone_received_at_idx
  ON temperature (received_at) WHERE zone IS NOT NULL;

-- gh;sensor;value;timestamp (sensor set) and gH;zone;value;timestamp (zone set).
CREATE TABLE IF NOT EXISTS humidity (
  id           BIGSERIAL PRIMARY KEY,
  device       TEXT        NOT NULL,
  sensor       INTEGER,
  zone         INTEGER,
  value        REAL        NOT NULL,
  device_time  BIGINT      NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((sensor IS NULL) <> (zone IS NULL))
);

CREATE INDEX IF NOT EXISTS humidity_device_sensor_received_at_idx
  ON humidity (device, sensor, received_at DESC) WHERE sensor IS NOT NULL;
CREATE INDEX IF NOT EXISTS humidity_device_zone_received_at_idx
  ON humidity (device, zone, received_at DESC) WHERE zone IS NOT NULL;
CREATE INDEX IF NOT EXISTS humidity_zone_received_at_idx
  ON humidity (received_at) WHERE zone IS NOT NULL;

-- gl;sensor;value;timestamp (sensor set) and gL;zone;value;timestamp (zone set).
CREATE TABLE IF NOT EXISTS luminosity (
  id           BIGSERIAL PRIMARY KEY,
  device       TEXT        NOT NULL,
  sensor       INTEGER,
  zone         INTEGER,
  value        REAL        NOT NULL,
  device_time  BIGINT      NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK ((sensor IS NULL) <> (zone IS NULL))
);

CREATE INDEX IF NOT EXISTS luminosity_device_sensor_received_at_idx
  ON luminosity (device, sensor, received_at DESC) WHERE sensor IS NOT NULL;
CREATE INDEX IF NOT EXISTS luminosity_device_zone_received_at_idx
  ON luminosity (device, zone, received_at DESC) WHERE zone IS NOT NULL;
CREATE INDEX IF NOT EXISTS luminosity_zone_received_at_idx
  ON luminosity (received_at) WHERE zone IS NOT NULL;

-- One row per local calendar day from https://api.sunrise-sunset.org/v2 (attribution required).
-- Written by src/sun/sunTimes.ts.
-- Event columns are nullable: near the poles an event may not occur on a given day.
CREATE TABLE IF NOT EXISTS sun_times (
  id                           BIGSERIAL PRIMARY KEY,
  day                          DATE             NOT NULL,
  lat                          DOUBLE PRECISION NOT NULL,
  lng                          DOUBLE PRECISION NOT NULL,
  tzid                         TEXT             NOT NULL,
  utc_offset                   TEXT             NOT NULL,
  sun_status                   TEXT             NOT NULL CHECK (sun_status IN ('normal', 'midnight_sun', 'polar_night')),
  sunrise                      TIMESTAMPTZ,
  sunset                       TIMESTAMPTZ,
  solar_noon                   TIMESTAMPTZ,
  day_length                   INTEGER,         -- seconds between sunrise and sunset
  civil_twilight_begin         TIMESTAMPTZ,     -- same as dawn
  civil_twilight_end           TIMESTAMPTZ,     -- same as dusk
  nautical_twilight_begin      TIMESTAMPTZ,
  nautical_twilight_end        TIMESTAMPTZ,
  astronomical_twilight_begin  TIMESTAMPTZ,     -- same as first_light
  astronomical_twilight_end    TIMESTAMPTZ,     -- same as last_light
  golden_hour_morning_begin    TIMESTAMPTZ,
  golden_hour_morning_end      TIMESTAMPTZ,
  golden_hour_evening_begin    TIMESTAMPTZ,
  golden_hour_evening_end      TIMESTAMPTZ,
  blue_hour_morning_begin      TIMESTAMPTZ,
  blue_hour_morning_end        TIMESTAMPTZ,
  blue_hour_evening_begin      TIMESTAMPTZ,
  blue_hour_evening_end        TIMESTAMPTZ,
  sunrise_azimuth              REAL,            -- degrees clockwise from north
  sunset_azimuth               REAL,
  solar_noon_azimuth           REAL,
  solar_noon_altitude          REAL,            -- degrees above horizon
  moonrise                     TIMESTAMPTZ,
  moonset                      TIMESTAMPTZ,
  moon_phase                   TEXT,
  moon_illumination            REAL,            -- percent lit at local noon
  raw                          JSONB            NOT NULL,   -- full API response for this day
  fetched_at                   TIMESTAMPTZ      NOT NULL DEFAULT now(),
  UNIQUE (day, lat, lng)
);

CREATE INDEX IF NOT EXISTS sun_times_day_idx
  ON sun_times (day DESC);

CREATE TABLE IF NOT EXISTS unparsed_messages (
  id           BIGSERIAL PRIMARY KEY,
  device       TEXT        NOT NULL,
  path         TEXT        NOT NULL,
  line         TEXT        NOT NULL,
  reason       TEXT        NOT NULL,
  gap_ms       INTEGER     NOT NULL,
  chunk_bytes  INTEGER     NOT NULL,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS unparsed_messages_received_at_idx
  ON unparsed_messages (received_at DESC);

CREATE TABLE IF NOT EXISTS connection_events (
  id      BIGSERIAL PRIMARY KEY,
  device  TEXT        NOT NULL,
  path    TEXT        NOT NULL,
  event   TEXT        NOT NULL CHECK (event IN ('connected', 'disconnected')),
  at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS connection_events_at_idx
  ON connection_events (at DESC);

-- Error codes reported by the boards (P### plant, E### environment, W### window, U### any board).
-- `plant` / `pump` are set when the code carries them; any other device or sensor the code refers to goes in
-- `target_type` / `target` (zone, fan, waterLevelSensor, ...). `detail` holds text after a code without numeric
-- parameters, such as the message echoed by U101–U104.
-- `cleared_at` is set by the site when the user clears the error (it also sends ce).
CREATE TABLE IF NOT EXISTS device_errors (
  id           BIGSERIAL   PRIMARY KEY,
  device       TEXT        NOT NULL,
  scope        TEXT        NOT NULL,
  code         TEXT        NOT NULL,
  description  TEXT        NOT NULL,
  plant        INTEGER,
  pump         INTEGER,
  target_type  TEXT,
  target       INTEGER,
  detail       TEXT,
  received_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  cleared_at   TIMESTAMPTZ
);

ALTER TABLE device_errors ADD COLUMN IF NOT EXISTS target_type TEXT;
ALTER TABLE device_errors ADD COLUMN IF NOT EXISTS target INTEGER;
ALTER TABLE device_errors ADD COLUMN IF NOT EXISTS detail TEXT;
ALTER TABLE device_errors DROP CONSTRAINT IF EXISTS device_errors_scope_check;
ALTER TABLE device_errors ADD CONSTRAINT device_errors_scope_check
  CHECK (scope IN ('plant', 'environment', 'window', 'board'));

CREATE INDEX IF NOT EXISTS device_errors_device_plant_received_at_idx
  ON device_errors (device, plant, received_at DESC);
CREATE INDEX IF NOT EXISTS device_errors_open_idx
  ON device_errors (received_at DESC) WHERE cleared_at IS NULL;
