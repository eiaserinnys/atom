ALTER TABLE cards ADD COLUMN last_checked_at TEXT;
ALTER TABLE cards ADD COLUMN last_checked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE cards ADD COLUMN last_checked_by_key_id TEXT REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE cards ADD COLUMN dispute_state TEXT CHECK (dispute_state = 'disputed');

ALTER TABLE card_revisions ADD COLUMN last_checked_at TEXT CHECK (last_checked_at IS NULL OR kind = 'delete');
ALTER TABLE card_revisions ADD COLUMN last_checked_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL CHECK (last_checked_by_user_id IS NULL OR kind = 'delete');
ALTER TABLE card_revisions ADD COLUMN last_checked_by_key_id TEXT REFERENCES agents(id) ON DELETE SET NULL CHECK (last_checked_by_key_id IS NULL OR kind = 'delete');
ALTER TABLE card_revisions ADD COLUMN dispute_state TEXT CHECK (dispute_state = 'disputed') CHECK (dispute_state IS NULL OR kind = 'delete');

ALTER TABLE card_revisions ADD COLUMN edit_reason TEXT CHECK (edit_reason IS NULL OR kind = 'edit');
