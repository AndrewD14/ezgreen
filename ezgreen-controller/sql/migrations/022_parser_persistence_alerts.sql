ALTER TABLE alerts
  ADD COLUMN parser_persistence_event_id UUID,
  ADD COLUMN parser_persistence_fingerprint BYTEA,
  ADD CONSTRAINT alerts_parser_persistence_identity_check
    CHECK ((parser_persistence_event_id IS NULL) = (parser_persistence_fingerprint IS NULL));

CREATE UNIQUE INDEX alerts_one_open_per_parser_persistence_event_idx
  ON alerts (parser_persistence_event_id, parser_persistence_fingerprint)
  WHERE parser_persistence_event_id IS NOT NULL AND closed_at IS NULL;
