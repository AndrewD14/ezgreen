ALTER TABLE alerts ADD COLUMN parser_inactive_board TEXT;
CREATE UNIQUE INDEX alerts_one_open_per_inactive_board_idx
  ON alerts (parser_inactive_board)
  WHERE parser_inactive_board IS NOT NULL AND closed_at IS NULL;
