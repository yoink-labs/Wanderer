CREATE TABLE IF NOT EXISTS place_votes (
  place_id TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  value INTEGER NOT NULL CHECK (value IN (-1, 1)),
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  PRIMARY KEY (place_id, user_id)
);
CREATE INDEX IF NOT EXISTS place_votes_user_idx ON place_votes (user_id);
CREATE INDEX IF NOT EXISTS place_votes_trip_idx ON place_votes (trip_id, place_id);

CREATE TABLE IF NOT EXISTS place_comments (
  id TEXT PRIMARY KEY,
  place_id TEXT NOT NULL REFERENCES places(id) ON DELETE CASCADE,
  trip_id TEXT NOT NULL REFERENCES trips(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  body TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
  updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS place_comments_user_idx ON place_comments (user_id);
CREATE INDEX IF NOT EXISTS place_comments_trip_idx ON place_comments (trip_id, place_id, created_at);
