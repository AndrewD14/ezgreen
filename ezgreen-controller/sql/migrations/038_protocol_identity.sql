ALTER TABLE plant_moisture
  ALTER COLUMN plant DROP NOT NULL,
  ADD COLUMN sensor_id BIGINT;

CREATE INDEX plant_moisture_sensor_history_idx
  ON plant_moisture (device, sensor_id, received_at DESC, id DESC) WHERE sensor_id IS NOT NULL;

ALTER TABLE device_errors ADD COLUMN plant_sensor_id BIGINT;
ALTER TABLE device_errors ADD COLUMN target_is_database_id BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE window_automatic_readings ALTER COLUMN device_time DROP NOT NULL;

ALTER TABLE water_level_readings ALTER COLUMN sensor_number TYPE BIGINT;
ALTER TABLE temperature ALTER COLUMN sensor TYPE BIGINT, ALTER COLUMN zone TYPE BIGINT;
ALTER TABLE humidity ALTER COLUMN sensor TYPE BIGINT, ALTER COLUMN zone TYPE BIGINT;
ALTER TABLE luminosity ALTER COLUMN sensor TYPE BIGINT, ALTER COLUMN zone TYPE BIGINT;
ALTER TABLE equipment_state_readings ALTER COLUMN zone_number TYPE BIGINT;
ALTER TABLE device_information_replies ALTER COLUMN source_number TYPE BIGINT;
ALTER TABLE device_errors ALTER COLUMN pump TYPE BIGINT, ALTER COLUMN target TYPE BIGINT;
