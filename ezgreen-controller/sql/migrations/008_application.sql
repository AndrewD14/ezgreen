CREATE TABLE app_users (
  id                         BIGSERIAL PRIMARY KEY,
  display_name               TEXT NOT NULL CHECK (btrim(display_name) <> ''),
  enabled                    BOOLEAN NOT NULL,
  temperature_unit           TEXT NOT NULL CHECK (temperature_unit IN ('F', 'C')),
  notifications_enabled      BOOLEAN NOT NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at                 TIMESTAMPTZ
);

CREATE TABLE roles (
  id          BIGSERIAL PRIMARY KEY,
  code        TEXT NOT NULL CHECK (btrim(code) <> ''),
  deleted_at  TIMESTAMPTZ
);

CREATE UNIQUE INDEX roles_active_code_idx ON roles (code) WHERE deleted_at IS NULL;

CREATE TABLE permissions (
  id            BIGSERIAL PRIMARY KEY,
  code          TEXT NOT NULL UNIQUE CHECK (btrim(code) <> ''),
  description   TEXT NOT NULL
);

CREATE TABLE user_roles (
  user_id  BIGINT NOT NULL REFERENCES app_users (id),
  role_id  BIGINT NOT NULL REFERENCES roles (id),
  PRIMARY KEY (user_id, role_id)
);

CREATE TABLE role_permissions (
  role_id        BIGINT NOT NULL REFERENCES roles (id),
  permission_id  BIGINT NOT NULL REFERENCES permissions (id),
  PRIMARY KEY (role_id, permission_id)
);

CREATE TABLE user_permissions (
  user_id        BIGINT NOT NULL REFERENCES app_users (id),
  permission_id  BIGINT NOT NULL REFERENCES permissions (id),
  granted        BOOLEAN NOT NULL,
  PRIMARY KEY (user_id, permission_id)
);

CREATE TABLE notification_preferences (
  user_id   BIGINT NOT NULL REFERENCES app_users (id),
  category  TEXT NOT NULL CHECK (btrim(category) <> ''),
  enabled   BOOLEAN NOT NULL,
  PRIMARY KEY (user_id, category)
);

CREATE TABLE alarms (
  id           BIGSERIAL PRIMARY KEY,
  name         TEXT NOT NULL CHECK (btrim(name) <> ''),
  measurement  TEXT NOT NULL CHECK (measurement IN ('temperature', 'humidity', 'luminosity', 'moisture')),
  zone_id      BIGINT REFERENCES zones (id),
  plant_id     BIGINT REFERENCES plants (id),
  low_value    REAL NOT NULL,
  high_value   REAL NOT NULL,
  enabled      BOOLEAN NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  deleted_at   TIMESTAMPTZ,
  CHECK (low_value < high_value),
  CHECK (
    (measurement = 'moisture' AND plant_id IS NOT NULL AND zone_id IS NULL)
    OR (measurement <> 'moisture' AND zone_id IS NOT NULL AND plant_id IS NULL)
  )
);

CREATE TABLE alerts (
  id                BIGSERIAL PRIMARY KEY,
  kind              TEXT NOT NULL CHECK (btrim(kind) <> ''),
  category          TEXT,
  message           TEXT NOT NULL,
  alarm_id          BIGINT REFERENCES alarms (id),
  board_id          BIGINT REFERENCES boards (id),
  device_id         BIGINT REFERENCES devices (id),
  plant_id          BIGINT REFERENCES plants (id),
  zone_id           BIGINT REFERENCES zones (id),
  reading_value     REAL,
  range_low         REAL,
  range_high        REAL,
  opened_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  closed_at         TIMESTAMPTZ,
  closing_reason    TEXT,
  acknowledged_at   TIMESTAMPTZ,
  acknowledged_by   BIGINT REFERENCES app_users (id),
  CHECK ((acknowledged_at IS NULL) = (acknowledged_by IS NULL)),
  CHECK (closed_at IS NOT NULL OR closing_reason IS NULL)
);

CREATE UNIQUE INDEX alerts_one_open_per_alarm_idx
  ON alerts (alarm_id) WHERE alarm_id IS NOT NULL AND closed_at IS NULL;
CREATE INDEX alerts_opened_at_idx ON alerts (opened_at DESC);
