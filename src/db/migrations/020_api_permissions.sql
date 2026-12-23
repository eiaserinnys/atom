ALTER TABLE branch_grants ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'api'));
ALTER TABLE users ADD COLUMN IF NOT EXISTS api_managed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE agents ADD COLUMN IF NOT EXISTS api_managed BOOLEAN NOT NULL DEFAULT FALSE;

-- Migration 018 runs on every startup. Keep its index names.
DO $$
DECLARE
  old_index RECORD;
BEGIN
  FOR old_index IN
    SELECT schemaname, indexname FROM pg_indexes
    WHERE tablename = 'branch_grants' AND schemaname = current_schema()
      AND indexname IN ('uidx_branch_grants_user', 'uidx_branch_grants_group',
                        'uidx_branch_grants_key', 'uidx_branch_grants_everyone')
      AND indexdef NOT LIKE '%, source)%'
  LOOP
    EXECUTE format('DROP INDEX %I.%I', old_index.schemaname, old_index.indexname);
  END LOOP;
END;
$$;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_user
  ON branch_grants(node_id, user_id, source) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_group
  ON branch_grants(node_id, group_id, source) WHERE group_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_key
  ON branch_grants(node_id, key_id, source) WHERE key_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_everyone
  ON branch_grants(node_id, source) WHERE everyone;

CREATE TABLE IF NOT EXISTS admin_keys (
  id UUID NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by UUID REFERENCES users(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TIMESTAMPTZ
);
