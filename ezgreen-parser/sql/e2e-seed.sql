-- Fixed simulator fixtures. These values are not production credentials.
INSERT INTO boards (name, board_type, port_path, baud_rate, created_at, updated_at) VALUES
  ('e2e:plant', 'plant', 'sim://127.0.0.1:17601', 1000000, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
  ('e2e:environment', 'environment', 'sim://127.0.0.1:17602', 1000000, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
  ('e2e:window', 'window', 'sim://127.0.0.1:17603', 1000000, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

INSERT INTO zones (name, board_id, zone_number, created_at, updated_at)
SELECT 'E2E zone', id, 1, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
FROM boards WHERE name = 'e2e:environment';

INSERT INTO zone_schedules (zone_id, schedule_type, mode, updated_at)
SELECT z.id, s.schedule_type, 'automatic', '2026-01-01T00:00:00Z'
FROM zones z CROSS JOIN (VALUES ('temperature'), ('humidity'), ('light')) AS s(schedule_type)
WHERE z.name = 'E2E zone';

INSERT INTO plants (name, device, plant, board_id, moisture_low, moisture_high, watering_enabled, created_at, updated_at)
SELECT 'E2E plant', name, 1, id, 40, 70, true, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
FROM boards WHERE name = 'e2e:plant';

INSERT INTO devices (name, device_type, board_id, serial_bus, expander_board, port, calibration_low, calibration_high, assigned_plant_id, created_at, updated_at)
SELECT 'E2E moisture', 'moisture_sensor', b.id, 1, 1, 1, 1.2, 3.1, p.id, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
FROM boards b CROSS JOIN plants p WHERE b.name = 'e2e:plant' AND p.name = 'E2E plant';

INSERT INTO devices (name, device_type, board_id, device_number, serial_bus, expander_board, port, sensor_model, assigned_zone_id, created_at, updated_at)
SELECT 'E2E climate', 'humidity_temperature_sensor', b.id, 1, 1, 1, 1, 'dht22', z.id, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
FROM boards b CROSS JOIN zones z WHERE b.name = 'e2e:environment' AND z.name = 'E2E zone';

INSERT INTO window_boards (board_id, zone_id, return_to_automatic, updated_at)
SELECT b.id, z.id, false, '2026-01-01T00:00:00Z'
FROM boards b CROSS JOIN zones z WHERE b.name = 'e2e:window' AND z.name = 'E2E zone';

INSERT INTO window_settings (board_id, position, automatic_open, automatic_close, open_temperature, close_temperature, updated_at)
SELECT b.id, p.position, true, true, 80, 70, '2026-01-01T00:00:00Z'
FROM boards b CROSS JOIN (VALUES ('front'), ('side'), ('top')) AS p(position)
WHERE b.name = 'e2e:window';

INSERT INTO app_users (display_name, enabled, temperature_unit, notifications_enabled, created_at, updated_at) VALUES
  ('E2E developer', true, 'F', false, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
  ('E2E regular user', true, 'F', false, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

INSERT INTO roles (code) VALUES ('developer'), ('regular');
INSERT INTO user_roles (user_id, role_id)
SELECT u.id, r.id FROM app_users u JOIN roles r
ON (u.display_name = 'E2E developer' AND r.code = 'developer')
OR (u.display_name = 'E2E regular user' AND r.code = 'regular');

INSERT INTO alarms (name, measurement, zone_id, low_value, high_value, enabled, created_at, updated_at)
SELECT 'E2E temperature', 'temperature', id, 50, 90, true, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
FROM zones WHERE name = 'E2E zone';

INSERT INTO temperature (device, zone, value, device_time, received_at)
VALUES ('e2e:environment', 1, 68, 1767225600, '2026-01-01T00:00:00Z');
