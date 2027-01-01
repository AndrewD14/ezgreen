ALTER TABLE parser_schedule_observations
  ADD COLUMN generation UUID,
  ADD COLUMN current_temperatures JSONB,
  ADD CONSTRAINT parser_schedule_observations_snapshot_check CHECK (
    (generation IS NULL AND current_temperatures IS NULL) OR
    (generation IS NOT NULL AND current_temperatures IS NOT NULL AND jsonb_typeof(current_temperatures) = 'array')
  );

CREATE INDEX parser_schedule_observations_generation_idx
  ON parser_schedule_observations (board_id, generation) WHERE generation IS NOT NULL;
