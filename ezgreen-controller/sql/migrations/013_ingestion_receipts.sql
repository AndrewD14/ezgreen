CREATE TABLE ingestion_receipts (
  event_id UUID PRIMARY KEY,
  kind TEXT NOT NULL,
  fingerprint BYTEA NOT NULL,
  stored BOOLEAN NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
