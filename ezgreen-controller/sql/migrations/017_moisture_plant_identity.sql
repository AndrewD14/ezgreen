ALTER TABLE plant_moisture ADD COLUMN plant_id BIGINT REFERENCES plants (id);

CREATE INDEX plant_moisture_plant_history_idx
  ON plant_moisture (plant_id, received_at DESC, id DESC) WHERE plant_id IS NOT NULL;
