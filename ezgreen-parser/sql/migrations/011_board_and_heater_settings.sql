ALTER TABLE boards
  ADD COLUMN plant_read_interval_seconds INTEGER CHECK (plant_read_interval_seconds >= 0),
  ADD CONSTRAINT boards_plant_interval_check CHECK (plant_read_interval_seconds IS NULL OR board_type = 'plant');

CREATE TABLE board_relay_expanders (
  board_id        BIGINT NOT NULL REFERENCES boards (id),
  serial_bus      INTEGER NOT NULL CHECK (serial_bus >= 0),
  expander_board  INTEGER NOT NULL CHECK (expander_board >= 0),
  relay_count     INTEGER NOT NULL CHECK (relay_count >= 0),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (board_id, serial_bus, expander_board)
);

ALTER TABLE devices
  ADD COLUMN heater_stage_count SMALLINT,
  ADD COLUMN stage2_serial_bus INTEGER CHECK (stage2_serial_bus >= 0),
  ADD COLUMN stage2_expander_board INTEGER CHECK (stage2_expander_board >= 0),
  ADD COLUMN stage2_relay INTEGER CHECK (stage2_relay >= 0),
  ADD CONSTRAINT devices_heater_stages_check CHECK ((
    (heater_stage_count IS NULL AND stage2_serial_bus IS NULL AND stage2_expander_board IS NULL AND stage2_relay IS NULL)
    OR
    (device_type = 'heater' AND serial_bus IS NOT NULL AND expander_board IS NOT NULL AND relay IS NOT NULL
      AND (
        (heater_stage_count = 1 AND stage2_serial_bus IS NULL AND stage2_expander_board IS NULL AND stage2_relay IS NULL)
        OR
        (heater_stage_count = 2 AND stage2_serial_bus IS NOT NULL AND stage2_expander_board IS NOT NULL AND stage2_relay IS NOT NULL)
      ))
  ) IS TRUE);
