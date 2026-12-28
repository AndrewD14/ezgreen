CREATE TABLE window_boards (
  board_id                 BIGINT PRIMARY KEY REFERENCES boards (id),
  zone_id                  BIGINT REFERENCES zones (id),
  return_to_automatic      BOOLEAN NOT NULL,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE window_settings (
  board_id                 BIGINT NOT NULL REFERENCES window_boards (board_id),
  position                 TEXT NOT NULL CHECK (position IN ('front', 'side', 'top')),
  automatic_open           BOOLEAN NOT NULL,
  automatic_close          BOOLEAN NOT NULL,
  open_temperature         REAL,
  close_temperature        REAL,
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (board_id, position),
  CHECK (open_temperature > close_temperature)
);

CREATE TABLE window_position_readings (
  id            BIGSERIAL PRIMARY KEY,
  board_id      BIGINT NOT NULL REFERENCES boards (id),
  position      TEXT NOT NULL CHECK (position IN ('front', 'side', 'top')),
  state         TEXT NOT NULL CHECK (state IN ('open', 'closed')),
  device_time   BIGINT NOT NULL,
  received_at   TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX window_position_readings_board_position_time_idx
  ON window_position_readings (board_id, position, received_at DESC);
