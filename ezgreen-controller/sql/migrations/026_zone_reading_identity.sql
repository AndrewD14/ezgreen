ALTER TABLE temperature ADD COLUMN zone_id BIGINT REFERENCES zones (id);
ALTER TABLE humidity ADD COLUMN zone_id BIGINT REFERENCES zones (id);
ALTER TABLE luminosity ADD COLUMN zone_id BIGINT REFERENCES zones (id);

ALTER TABLE temperature ADD CHECK (zone_id IS NULL OR zone IS NOT NULL);
ALTER TABLE humidity ADD CHECK (zone_id IS NULL OR zone IS NOT NULL);
ALTER TABLE luminosity ADD CHECK (zone_id IS NULL OR zone IS NOT NULL);

CREATE INDEX temperature_zone_id_received_at_idx ON temperature (zone_id, received_at DESC, id DESC) WHERE zone_id IS NOT NULL;
CREATE INDEX humidity_zone_id_received_at_idx ON humidity (zone_id, received_at DESC, id DESC) WHERE zone_id IS NOT NULL;
CREATE INDEX luminosity_zone_id_received_at_idx ON luminosity (zone_id, received_at DESC, id DESC) WHERE zone_id IS NOT NULL;
