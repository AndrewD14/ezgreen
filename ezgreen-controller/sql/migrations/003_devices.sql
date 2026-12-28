CREATE TABLE zones (
  id            BIGSERIAL PRIMARY KEY,
  name          TEXT NOT NULL CHECK (btrim(name) <> ''),
  board_id      BIGINT REFERENCES boards (id),
  zone_number   INTEGER NOT NULL CHECK (zone_number >= 0),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ
);

CREATE UNIQUE INDEX zones_active_board_number_idx
  ON zones (board_id, zone_number) WHERE deleted_at IS NULL AND board_id IS NOT NULL;

CREATE TABLE devices (
  id                    BIGSERIAL PRIMARY KEY,
  name                  TEXT NOT NULL CHECK (btrim(name) <> ''),
  device_type           TEXT NOT NULL CHECK (device_type IN (
    'moisture_sensor', 'water_level_sensor', 'humidity_temperature_sensor',
    'luminosity_sensor', 'water_pump', 'valve', 'fan', 'heater',
    'humidifier', 'light'
  )),
  board_id              BIGINT REFERENCES boards (id),
  device_number         INTEGER CHECK (device_number >= 0),
  serial_bus            INTEGER CHECK (serial_bus >= 0),
  expander_board        INTEGER CHECK (expander_board >= 0),
  port                  INTEGER CHECK (port >= 0),
  relay                 INTEGER CHECK (relay >= 0),
  sensor_model          TEXT,
  i2c_address           TEXT,
  calibration_low       REAL,
  calibration_high      REAL,
  assigned_plant_id     BIGINT REFERENCES plants (id),
  assigned_zone_id      BIGINT REFERENCES zones (id),
  enabled               BOOLEAN NOT NULL DEFAULT true,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at            TIMESTAMPTZ,
  CHECK (assigned_plant_id IS NULL OR assigned_zone_id IS NULL)
);

CREATE INDEX devices_active_board_idx ON devices (board_id) WHERE deleted_at IS NULL;
CREATE INDEX devices_active_plant_idx ON devices (assigned_plant_id) WHERE deleted_at IS NULL;
CREATE INDEX devices_active_zone_idx ON devices (assigned_zone_id) WHERE deleted_at IS NULL;
