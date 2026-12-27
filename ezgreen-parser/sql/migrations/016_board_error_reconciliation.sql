LOCK TABLE device_errors IN SHARE MODE;

CREATE TABLE parser_error_reconciliation_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT true CHECK (singleton),
  baseline_id BIGINT NOT NULL CHECK (baseline_id >= 0)
);
INSERT INTO parser_error_reconciliation_state (singleton, baseline_id)
  SELECT true, COALESCE(max(id), 0) FROM device_errors;

CREATE TABLE parser_error_reconciliation_receipts (
  error_id BIGINT PRIMARY KEY REFERENCES device_errors (id) ON DELETE CASCADE,
  failure TEXT,
  processed_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
