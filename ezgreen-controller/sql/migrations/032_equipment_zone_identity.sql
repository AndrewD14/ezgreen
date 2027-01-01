ALTER TABLE equipment_state_readings ADD COLUMN zone_id BIGINT REFERENCES zones (id);

CREATE INDEX equipment_state_readings_zone_time_idx
  ON equipment_state_readings (zone_id, equipment, received_at DESC) WHERE zone_id IS NOT NULL;
