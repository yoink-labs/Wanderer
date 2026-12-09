-- CLI + MCP access, file links, trip budget and flight change events.

-- Device-code login requests. Only SHA-256 hashes of the device secret and
-- the user code are stored; rows expire after ten minutes.
CREATE TABLE cli_requests (
    device_hash TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL UNIQUE,
    source_hash TEXT NOT NULL,
    name TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    approved_by TEXT,
    scope TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read', 'write'))
);
CREATE INDEX cli_requests_expiry_idx ON cli_requests (expires_at);
CREATE INDEX cli_requests_source_idx ON cli_requests (source_hash);

-- wnd_ tokens for computers (device login) and named bots. Only the hash is kept.
CREATE TABLE cli_tokens (
    id TEXT PRIMARY KEY,
    token_hash TEXT NOT NULL UNIQUE,
    user_id TEXT NOT NULL REFERENCES profiles (id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'device' CHECK (kind IN ('device', 'bot')),
    scope TEXT NOT NULL DEFAULT 'write' CHECK (scope IN ('read', 'write')),
    created_at INTEGER NOT NULL,
    last_used INTEGER,
    revoked_at INTEGER
);
CREATE INDEX cli_tokens_user_idx ON cli_tokens (user_id, created_at);

-- Files link to a booking, a stop or an expense (receipts), and carry a kind.
ALTER TABLE attachments ADD COLUMN expense_id TEXT REFERENCES expenses (id) ON DELETE SET NULL;
-- receipt | confirmation | ticket | boarding_pass | insurance | id | document (validated in the Worker)
ALTER TABLE attachments ADD COLUMN kind TEXT NOT NULL DEFAULT 'document';
ALTER TABLE attachments ADD COLUMN note TEXT;
CREATE INDEX attachments_expense_idx ON attachments (expense_id);
CREATE INDEX attachments_reservation_idx ON attachments (reservation_id);

-- Optional spending target for the trip, in the trip currency.
ALTER TABLE trips ADD COLUMN budget REAL CHECK (budget IS NULL OR budget >= 0);

-- What changed on a tracked flight between two refreshes of the shared cache.
CREATE TABLE flight_events (
    id TEXT PRIMARY KEY,
    cache_key TEXT NOT NULL,
    flight_number TEXT NOT NULL,
    flight_date TEXT NOT NULL,
    kind TEXT NOT NULL,
    summary TEXT NOT NULL,
    changes TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX flight_events_key_idx ON flight_events (cache_key, created_at);
CREATE INDEX flight_events_created_idx ON flight_events (created_at);
