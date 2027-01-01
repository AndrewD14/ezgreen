ALTER TABLE plant_water_pumps DROP CONSTRAINT plant_water_pumps_pkey;
ALTER TABLE plant_water_pumps
  ADD COLUMN id BIGSERIAL PRIMARY KEY,
  ADD COLUMN created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  ADD COLUMN deleted_at TIMESTAMPTZ;

CREATE UNIQUE INDEX plant_water_pumps_active_plant_idx
  ON plant_water_pumps (plant_id) WHERE deleted_at IS NULL;
CREATE INDEX plant_water_pumps_active_pump_idx
  ON plant_water_pumps (pump_device_id) WHERE deleted_at IS NULL;

ALTER TABLE user_roles ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE role_permissions ADD COLUMN deleted_at TIMESTAMPTZ;

CREATE INDEX plants_active_board_idx ON plants (board_id) WHERE deleted_at IS NULL;
CREATE INDEX alarms_active_zone_idx ON alarms (zone_id) WHERE deleted_at IS NULL AND enabled;
CREATE INDEX alarms_active_plant_idx ON alarms (plant_id) WHERE deleted_at IS NULL AND enabled;
CREATE INDEX alerts_alarm_history_idx ON alerts (alarm_id, opened_at DESC) WHERE alarm_id IS NOT NULL;
CREATE INDEX alerts_board_history_idx ON alerts (board_id, opened_at DESC) WHERE board_id IS NOT NULL;
CREATE INDEX temperature_zone_history_idx ON temperature (zone, received_at DESC) WHERE zone IS NOT NULL;
CREATE INDEX humidity_zone_history_idx ON humidity (zone, received_at DESC) WHERE zone IS NOT NULL;
CREATE INDEX luminosity_zone_history_idx ON luminosity (zone, received_at DESC) WHERE zone IS NOT NULL;
