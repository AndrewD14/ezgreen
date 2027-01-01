CREATE TABLE archive_runs (
  run_type TEXT NOT NULL CHECK (run_type IN ('archive', 'export')),
  run_key TEXT NOT NULL CHECK (btrim(run_key) <> ''),
  table_name TEXT NOT NULL,
  ran_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (run_type, run_key, table_name)
);

CREATE TABLE archive_plant_moisture (LIKE plant_moisture INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_temperature (LIKE temperature INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_humidity (LIKE humidity INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_luminosity (LIKE luminosity INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_equipment_state_readings (LIKE equipment_state_readings INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_water_level_readings (LIKE water_level_readings INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_device_information_replies (LIKE device_information_replies INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_window_automatic_readings (LIKE window_automatic_readings INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_window_position_readings (LIKE window_position_readings INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_connection_events (LIKE connection_events INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_unparsed_messages (LIKE unparsed_messages INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_device_errors (LIKE device_errors INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_alerts (LIKE alerts INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_board_configuration_events (LIKE board_configuration_events INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_parser_initialization_status (LIKE parser_initialization_status INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_parser_daily_schedule_status (LIKE parser_daily_schedule_status INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_parser_schedule_observations (LIKE parser_schedule_observations INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_parser_schedule_status_events (LIKE parser_schedule_status_events INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_window_automatic_transitions (LIKE window_automatic_transitions INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);
CREATE TABLE archive_parser_command_outcomes (LIKE parser_command_outcomes INCLUDING DEFAULTS INCLUDING STORAGE INCLUDING COMMENTS);

ALTER TABLE archive_plant_moisture ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_temperature ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_humidity ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_luminosity ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_equipment_state_readings ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_water_level_readings ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_device_information_replies ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_window_automatic_readings ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_window_position_readings ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_connection_events ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_unparsed_messages ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_device_errors ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_alerts ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_board_configuration_events ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_parser_initialization_status ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_parser_daily_schedule_status ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_parser_schedule_observations ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_parser_schedule_status_events ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_window_automatic_transitions ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
ALTER TABLE archive_parser_command_outcomes ADD COLUMN archived_at TIMESTAMPTZ NOT NULL DEFAULT now();
