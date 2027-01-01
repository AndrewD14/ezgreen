ALTER TABLE alerts ADD COLUMN alarm_measurement TEXT
  CHECK (alarm_measurement IN ('temperature', 'humidity', 'luminosity', 'moisture'));

UPDATE alerts SET alarm_measurement = alarms.measurement
FROM alarms WHERE alerts.alarm_id = alarms.id;
