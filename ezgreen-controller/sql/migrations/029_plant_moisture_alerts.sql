ALTER TABLE alerts ADD COLUMN moisture_range_plant_id BIGINT REFERENCES plants (id);

CREATE UNIQUE INDEX alerts_one_open_per_plant_moisture_range_idx
  ON alerts (moisture_range_plant_id)
  WHERE moisture_range_plant_id IS NOT NULL AND closed_at IS NULL;
