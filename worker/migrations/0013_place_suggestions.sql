ALTER TABLE places ADD COLUMN status TEXT NOT NULL DEFAULT 'planned' CHECK (status IN ('planned','suggested','maybe','dismissed'));
CREATE INDEX IF NOT EXISTS places_status_idx ON places (trip_id, status);
CREATE TABLE IF NOT EXISTS place_tags (
  place_id TEXT NOT NULL REFERENCES places (id) ON DELETE CASCADE,
  trip_id TEXT NOT NULL REFERENCES trips (id) ON DELETE CASCADE,
  tag TEXT NOT NULL,
  PRIMARY KEY (place_id, tag)
);
CREATE INDEX IF NOT EXISTS place_tags_trip_idx ON place_tags (trip_id, tag);
ALTER TABLE places ADD COLUMN source TEXT;
ALTER TABLE places ADD COLUMN recommended_by TEXT;
