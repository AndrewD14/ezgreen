CREATE TABLE parser_schedule_status_events (
  event_id UUID PRIMARY KEY REFERENCES parser_notification_receipts (event_id),
  board_id BIGINT NOT NULL REFERENCES boards (id),
  component TEXT NOT NULL CHECK (component IN ('initialization', 'dailySchedule')),
  state TEXT NOT NULL CHECK (state IN ('initialized', 'updated', 'failed')),
  observed_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX parser_schedule_status_events_board_time_idx
  ON parser_schedule_status_events (board_id, observed_at DESC);
