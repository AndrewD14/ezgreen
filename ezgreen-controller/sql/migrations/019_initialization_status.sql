CREATE TABLE parser_initialization_status (
  board_id BIGINT PRIMARY KEY REFERENCES boards (id),
  state TEXT NOT NULL CHECK (state IN ('initialized', 'failed')),
  observed_at TIMESTAMPTZ NOT NULL
);

CREATE UNIQUE INDEX alerts_one_open_per_board_initialization_idx
  ON alerts (board_id)
  WHERE kind = 'initialization' AND board_id IS NOT NULL AND closed_at IS NULL;
