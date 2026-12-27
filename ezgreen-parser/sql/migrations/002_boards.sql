CREATE TABLE boards (
  id                    BIGSERIAL PRIMARY KEY,
  name                  TEXT NOT NULL CHECK (btrim(name) <> ''),
  board_type            TEXT NOT NULL CHECK (board_type IN ('plant', 'environment', 'window')),
  port_path             TEXT NOT NULL CHECK (btrim(port_path) <> ''),
  baud_rate             INTEGER NOT NULL CHECK (baud_rate > 0),
  enabled               BOOLEAN NOT NULL DEFAULT true,
  maintenance_disabled  BOOLEAN NOT NULL DEFAULT false,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at            TIMESTAMPTZ
);

CREATE UNIQUE INDEX boards_active_name_idx ON boards (name) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX boards_active_port_path_idx ON boards (port_path) WHERE deleted_at IS NULL;
