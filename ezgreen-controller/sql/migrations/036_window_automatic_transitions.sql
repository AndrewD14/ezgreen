CREATE TABLE window_automatic_transitions (
  board_id BIGINT NOT NULL,
  position TEXT NOT NULL,
  transition_at TIMESTAMPTZ NOT NULL,
  zone_id BIGINT NOT NULL REFERENCES zones (id),
  schedule_board_id BIGINT NOT NULL REFERENCES boards (id),
  schedule_generation UUID NOT NULL,
  previous_automatic_open BOOLEAN NOT NULL,
  previous_automatic_close BOOLEAN NOT NULL,
  previous_settings_updated_at TIMESTAMPTZ NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'retrying', 'confirmed', 'unconfirmed', 'guard_rejected', 'deferred', 'superseded')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (board_id, position, transition_at),
  FOREIGN KEY (board_id, position) REFERENCES window_settings (board_id, position)
);

ALTER TABLE alerts
  ADD COLUMN window_schedule_board_id BIGINT REFERENCES boards (id),
  ADD COLUMN window_transition_board_id BIGINT,
  ADD COLUMN window_transition_position TEXT,
  ADD COLUMN window_transition_at TIMESTAMPTZ,
  ADD CONSTRAINT alerts_window_transition_fk
    FOREIGN KEY (window_transition_board_id, window_transition_position, window_transition_at)
    REFERENCES window_automatic_transitions (board_id, position, transition_at),
  ADD CONSTRAINT alerts_window_transition_fields_check CHECK (
    (window_transition_board_id IS NULL AND window_transition_position IS NULL AND window_transition_at IS NULL) OR
    (window_transition_board_id IS NOT NULL AND window_transition_position IS NOT NULL AND window_transition_at IS NOT NULL)
  );

CREATE UNIQUE INDEX alerts_one_open_per_window_transition_idx
  ON alerts (window_transition_board_id, window_transition_position, window_transition_at)
  WHERE window_transition_board_id IS NOT NULL AND closed_at IS NULL;

CREATE UNIQUE INDEX alerts_one_open_per_window_schedule_idx
  ON alerts (window_schedule_board_id)
  WHERE window_schedule_board_id IS NOT NULL AND closed_at IS NULL;
