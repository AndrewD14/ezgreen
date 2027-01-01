CREATE TABLE parser_command_outcomes (
  event_id UUID PRIMARY KEY REFERENCES ingestion_receipts (event_id),
  device TEXT NOT NULL,
  board_id BIGINT REFERENCES boards (id),
  operation TEXT NOT NULL CHECK (operation IN ('write', 'test')),
  command TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('written', 'writeFailed', 'reply', 'boardError', 'timeout', 'disconnected')),
  message JSONB,
  occurred_at TIMESTAMPTZ NOT NULL
);

CREATE INDEX parser_command_outcomes_board_time_idx
  ON parser_command_outcomes (device, occurred_at DESC, event_id DESC);
