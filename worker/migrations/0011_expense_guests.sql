-- Money rows reference profiles. Guests have no identity or trip_members
-- row, so they can participate in balances without being able to sign in.
ALTER TABLE profiles ADD COLUMN guest_trip_id TEXT REFERENCES trips(id) ON DELETE CASCADE;
CREATE UNIQUE INDEX expense_guest_names ON profiles(guest_trip_id, display_name COLLATE NOCASE)
    WHERE guest_trip_id IS NOT NULL;
