ALTER TABLE plant_moisture
  ADD COLUMN calibration_dry REAL,
  ADD COLUMN calibration_wet REAL,
  ADD COLUMN moisture_percent REAL,
  ADD CONSTRAINT plant_moisture_calibration_check CHECK (
    (calibration_dry IS NULL AND calibration_wet IS NULL AND moisture_percent IS NULL)
    OR (calibration_dry IS NOT NULL AND calibration_wet IS NOT NULL AND calibration_dry <> calibration_wet
      AND moisture_percent IS NOT NULL AND moisture_percent >= 0 AND moisture_percent <= 100)
  );

ALTER TABLE alerts ADD COLUMN moisture_verified BOOLEAN NOT NULL DEFAULT false;
