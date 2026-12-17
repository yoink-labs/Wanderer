ALTER TABLE trip_invites ADD COLUMN traveler TEXT;

-- A later traveler with the same name must never inherit an old invitation.
CREATE TRIGGER detach_removed_travelers AFTER UPDATE OF travelers ON trips
WHEN NEW.travelers <> OLD.travelers
BEGIN
  UPDATE trip_invites SET traveler = NULL
  WHERE trip_id = NEW.id AND traveler IS NOT NULL
    AND traveler NOT IN (SELECT value FROM json_each(NEW.travelers));
END;

ALTER TABLE expenses ADD COLUMN passenger_id TEXT REFERENCES profiles(id) ON DELETE SET NULL;

CREATE TRIGGER detach_renamed_passenger AFTER UPDATE OF passenger ON expenses
WHEN NEW.passenger IS NOT OLD.passenger AND NEW.passenger_id IS OLD.passenger_id AND NEW.passenger_id IS NOT NULL
BEGIN
  UPDATE expenses SET passenger_id = NULL WHERE id = NEW.id;
END;

-- Anonymous balances have no login. Delete them with their trip.
ALTER TABLE profiles ADD COLUMN anonymous_trip TEXT REFERENCES trips(id) ON DELETE CASCADE;
CREATE INDEX anonymous_trip_idx ON profiles(anonymous_trip) WHERE anonymous_trip IS NOT NULL;
