-- Flight cron budget and duplicate-free change events.

-- When Wanderer last asked AeroDataBox about this flight, whether or not the
-- answer was usable. The cron spaces its refreshes per flight from it.
-- A row whose payload is {"unavailable": CODE} records a failed lookup
-- (flight not found: kept 12 h) and reads as "no data".
ALTER TABLE flight_cache ADD COLUMN attempted_at TEXT;

-- Two refreshes of the same flight that see the same change record it once.
ALTER TABLE flight_events ADD COLUMN dedupe_key TEXT;
CREATE UNIQUE INDEX flight_events_dedupe_idx ON flight_events (dedupe_key);
