CREATE TABLE parser_schedule_observations (
  event_id UUID PRIMARY KEY REFERENCES parser_notification_receipts (event_id),
  board_id BIGINT NOT NULL REFERENCES boards (id),
  component TEXT NOT NULL CHECK (component IN ('initialization', 'dailySchedule')),
  observed_at TIMESTAMPTZ NOT NULL,
  temperatures JSONB NOT NULL CHECK (jsonb_typeof(temperatures) = 'array')
);

CREATE INDEX parser_schedule_observations_board_time_idx
  ON parser_schedule_observations (board_id, observed_at DESC);
