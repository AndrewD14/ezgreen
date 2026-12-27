ALTER TABLE alerts ADD COLUMN parser_disconnection_board TEXT;
CREATE UNIQUE INDEX alerts_one_open_per_disconnected_board_idx
  ON alerts (parser_disconnection_board)
  WHERE parser_disconnection_board IS NOT NULL AND closed_at IS NULL;
CREATE INDEX connection_events_device_id_idx ON connection_events (device, id DESC);
