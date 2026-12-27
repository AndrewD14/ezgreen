CREATE TABLE equipment_state_readings (
  id            BIGSERIAL PRIMARY KEY,
  board_id      BIGINT NOT NULL REFERENCES boards (id),
  zone_number   INTEGER NOT NULL CHECK (zone_number >= 0),
  equipment     TEXT NOT NULL CHECK (equipment IN ('fan', 'heater', 'humidifier', 'light')),
  state         TEXT NOT NULL CHECK (state IN ('on', 'off')),
  stage         INTEGER,
  device_time   BIGINT NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (
    (equipment = 'heater' AND ((state = 'off' AND stage IS NULL) OR (state = 'on' AND stage IS NOT NULL AND stage IN (1, 2))))
    OR (equipment <> 'heater' AND stage IS NULL)
  )
);

CREATE INDEX equipment_state_readings_source_time_idx
  ON equipment_state_readings (board_id, zone_number, equipment, received_at DESC);

CREATE TABLE water_level_readings (
  id             BIGSERIAL PRIMARY KEY,
  board_id       BIGINT NOT NULL REFERENCES boards (id),
  sensor_number  INTEGER NOT NULL CHECK (sensor_number >= 0),
  value          REAL NOT NULL,
  device_time    BIGINT NOT NULL,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX water_level_readings_source_time_idx
  ON water_level_readings (board_id, sensor_number, received_at DESC);

CREATE TABLE device_information_replies (
  id             BIGSERIAL PRIMARY KEY,
  board_id       BIGINT NOT NULL REFERENCES boards (id),
  reply_type     TEXT NOT NULL CHECK (btrim(reply_type) <> ''),
  source_number  INTEGER NOT NULL CHECK (source_number >= 0),
  fields         JSONB NOT NULL,
  raw_line       TEXT NOT NULL,
  received_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX device_information_replies_source_time_idx
  ON device_information_replies (board_id, reply_type, source_number, received_at DESC);

CREATE TABLE window_automatic_readings (
  id               BIGSERIAL PRIMARY KEY,
  board_id         BIGINT NOT NULL REFERENCES boards (id),
  front_open       BOOLEAN NOT NULL,
  front_close      BOOLEAN NOT NULL,
  side_open        BOOLEAN NOT NULL,
  side_close       BOOLEAN NOT NULL,
  top_open         BOOLEAN NOT NULL,
  top_close        BOOLEAN NOT NULL,
  device_time      BIGINT NOT NULL,
  received_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX window_automatic_readings_board_time_idx
  ON window_automatic_readings (board_id, received_at DESC);
