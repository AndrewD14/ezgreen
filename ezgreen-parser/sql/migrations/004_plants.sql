ALTER TABLE plants ADD COLUMN board_id BIGINT REFERENCES boards (id);
ALTER TABLE plants ADD COLUMN pot_size INTEGER CHECK (pot_size >= 0);
ALTER TABLE plants ADD COLUMN plant_type INTEGER CHECK (plant_type >= 0);
ALTER TABLE plants ADD COLUMN deleted_at TIMESTAMPTZ;

ALTER TABLE devices ADD CONSTRAINT devices_pump_plant_assignment_check
  CHECK (device_type <> 'water_pump' OR assigned_plant_id IS NULL);

CREATE TABLE plant_water_pumps (
  plant_id        BIGINT PRIMARY KEY REFERENCES plants (id),
  pump_device_id  BIGINT NOT NULL REFERENCES devices (id)
);

ALTER TABLE plants DROP CONSTRAINT IF EXISTS plants_device_plant_key;
CREATE UNIQUE INDEX plants_active_device_number_idx
  ON plants (device, plant) WHERE deleted_at IS NULL;
CREATE UNIQUE INDEX plants_active_board_number_idx
  ON plants (board_id, plant) WHERE deleted_at IS NULL AND board_id IS NOT NULL;
CREATE UNIQUE INDEX devices_active_plant_type_idx
  ON devices (assigned_plant_id, device_type)
  WHERE deleted_at IS NULL AND assigned_plant_id IS NOT NULL
    AND device_type IN ('moisture_sensor', 'valve');
