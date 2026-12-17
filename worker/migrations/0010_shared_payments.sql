-- One payer keeps the legacy columns. Multiple contributions are a single
-- atomic list, just like split_with. Each amount is in the expense currency.
ALTER TABLE expenses ADD COLUMN payers TEXT CHECK (
    payers IS NULL OR (paid_by IS NULL AND external_payer IS NULL AND json_type(payers) = 'array')
);

-- Keep the original foreign keys as the first link. Existing rows and writes
-- during rollout need no backfill. Additional links disappear with either end.
CREATE TABLE expense_reservations (
    expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    reservation_id TEXT NOT NULL REFERENCES reservations(id) ON DELETE CASCADE,
    PRIMARY KEY (expense_id, reservation_id)
);
CREATE INDEX expense_reservations_booking_idx ON expense_reservations(reservation_id);

CREATE TABLE attachment_expenses (
    attachment_id TEXT NOT NULL REFERENCES attachments(id) ON DELETE CASCADE,
    expense_id TEXT NOT NULL REFERENCES expenses(id) ON DELETE CASCADE,
    PRIMARY KEY (attachment_id, expense_id)
);
CREATE INDEX attachment_expenses_expense_idx ON attachment_expenses(expense_id);
