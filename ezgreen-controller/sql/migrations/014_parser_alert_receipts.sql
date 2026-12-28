CREATE TABLE parser_notification_receipts (
  event_id UUID PRIMARY KEY,
  payload JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE alerts ADD COLUMN parser_error_source JSONB;
CREATE UNIQUE INDEX alerts_one_open_per_parser_error_idx
  ON alerts (parser_error_source)
  WHERE parser_error_source IS NOT NULL AND closed_at IS NULL;
