CREATE TABLE google_identity (
  subject       TEXT PRIMARY KEY CHECK (btrim(subject) <> ''),
  app_user_id   BIGINT NOT NULL REFERENCES app_users (id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at    TIMESTAMPTZ
);

CREATE INDEX google_identity_active_user_idx
  ON google_identity (app_user_id) WHERE deleted_at IS NULL;
