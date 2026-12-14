ALTER TABLE trips ADD COLUMN ledgerly_id TEXT;
ALTER TABLE trips ADD COLUMN travelers TEXT NOT NULL DEFAULT '[]';

-- A named sponsor has no profile, permissions or settlement balance.
ALTER TABLE expenses ADD COLUMN external_payer TEXT CHECK (external_payer IS NULL OR paid_by IS NULL);
ALTER TABLE expenses ADD COLUMN card_label TEXT;
ALTER TABLE expenses ADD COLUMN reimbursement TEXT NOT NULL DEFAULT 'none'
  CHECK (reimbursement IN ('none','pending','reimbursed'));
ALTER TABLE expenses ADD COLUMN reservation_id TEXT REFERENCES reservations(id) ON DELETE SET NULL;
CREATE INDEX expenses_reservation_idx ON expenses(reservation_id);
-- Keep the original category CHECK and older clients' closed transport enum intact.
ALTER TABLE expenses ADD COLUMN subcategory TEXT CHECK (subcategory IS NULL OR subcategory = 'flights');
ALTER TABLE expenses ADD COLUMN passenger TEXT;
ALTER TABLE expenses ADD COLUMN ticket_number TEXT;
ALTER TABLE expenses ADD COLUMN exchanged_ticket_number TEXT;
ALTER TABLE expenses ADD COLUMN credit_reference TEXT;
ALTER TABLE expenses ADD COLUMN credit_applied REAL CHECK (credit_applied >= 0);
ALTER TABLE expenses ADD COLUMN credit_issued REAL CHECK (credit_issued >= 0);
