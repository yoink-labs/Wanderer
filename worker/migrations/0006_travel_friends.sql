CREATE TABLE travel_friend_invites (
    code TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL UNIQUE REFERENCES profiles(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL
);

CREATE TABLE travel_friends (
    left_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    right_id TEXT NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
    PRIMARY KEY (left_id, right_id),
    CHECK (left_id < right_id)
);
CREATE INDEX travel_friends_right_idx ON travel_friends(right_id, left_id);

CREATE TABLE travel_friend_shares (
    user_id TEXT PRIMARY KEY REFERENCES profiles(id) ON DELETE CASCADE,
    payload TEXT NOT NULL
);
