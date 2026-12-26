ALTER TABLE cards ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS last_checked_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS last_checked_by_key_id UUID REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS dispute_state TEXT CHECK (dispute_state = 'disputed');

ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS last_checked_at TIMESTAMPTZ CHECK (last_checked_at IS NULL OR kind = 'delete');
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS last_checked_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL CHECK (last_checked_by_user_id IS NULL OR kind = 'delete');
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS last_checked_by_key_id UUID REFERENCES agents(id) ON DELETE SET NULL CHECK (last_checked_by_key_id IS NULL OR kind = 'delete');
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS dispute_state TEXT CHECK (dispute_state = 'disputed') CHECK (dispute_state IS NULL OR kind = 'delete');

ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS edit_reason TEXT CHECK (edit_reason IS NULL OR kind = 'edit');
