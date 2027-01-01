CREATE TABLE parser_daily_schedule_status (
  board_id BIGINT PRIMARY KEY REFERENCES boards (id),
  state TEXT NOT NULL CHECK (state IN ('updated', 'failed')),
  observed_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX alerts_one_open_per_board_daily_schedule_idx
  ON alerts (board_id)
  WHERE kind = 'daily_schedule' AND board_id IS NOT NULL AND closed_at IS NULL;
