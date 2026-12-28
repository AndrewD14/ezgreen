CREATE TABLE board_configuration_events (
  id BIGSERIAL PRIMARY KEY,
  device TEXT NOT NULL CHECK (btrim(device) <> ''),
  state TEXT NOT NULL CHECK (state IN ('default', 'configured')),
  received_at TIMESTAMPTZ NOT NULL CHECK (isfinite(received_at))
);

CREATE INDEX board_configuration_events_device_id_idx ON board_configuration_events (device, id DESC);

ALTER TABLE alerts ADD COLUMN parser_default_configuration_board TEXT;
CREATE UNIQUE INDEX alerts_one_open_per_default_configuration_board_idx
  ON alerts (parser_default_configuration_board)
  WHERE parser_default_configuration_board IS NOT NULL AND closed_at IS NULL;

CREATE TABLE parser_configuration_reconciliation_receipts (
  event_id BIGINT PRIMARY KEY REFERENCES board_configuration_events (id)
);
