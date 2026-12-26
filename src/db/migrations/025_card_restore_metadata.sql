-- What a deleted card and its tree places need to come back unchanged.
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS card_created_at TIMESTAMPTZ;
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS created_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS created_by_key_id UUID REFERENCES agents(id) ON DELETE SET NULL;
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS created_by TEXT;
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS updated_by TEXT;
ALTER TABLE card_revisions ADD COLUMN IF NOT EXISTS reverted_to_version INTEGER;
ALTER TABLE deleted_nodes ADD COLUMN IF NOT EXISTS node_created_at TIMESTAMPTZ;
ALTER TABLE deleted_nodes ADD COLUMN IF NOT EXISTS journal_limit INTEGER;
ALTER TABLE deleted_nodes ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- PostgreSQL runs every migration at each start, so replace the checks once.
DO $$ BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'card_revisions'::regclass AND conname = 'card_revisions_restore_metadata'
  ) THEN
    ALTER TABLE card_revisions
      DROP CONSTRAINT card_revisions_kind_check,
      DROP CONSTRAINT card_revisions_check,
      ADD CONSTRAINT card_revisions_kind_check
        CHECK (kind IN ('create', 'edit', 'move', 'delete', 'restore', 'erase')),
      ADD CONSTRAINT card_revisions_deletion_link
        CHECK ((kind IN ('delete', 'restore')) = (deletion_id IS NOT NULL)),
      ADD CONSTRAINT card_revisions_revert_source
        CHECK (reverted_to_version IS NULL OR kind = 'edit'),
      ADD CONSTRAINT card_revisions_restore_metadata
        CHECK (kind = 'delete' OR (card_created_at IS NULL AND created_by_user_id IS NULL
          AND created_by_key_id IS NULL AND created_by IS NULL AND updated_by IS NULL));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS card_revisions_card ON card_revisions (card_id, seq DESC);
CREATE INDEX IF NOT EXISTS deleted_nodes_expiry ON deleted_nodes (deleted_at);
