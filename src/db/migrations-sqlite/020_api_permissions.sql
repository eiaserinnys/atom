ALTER TABLE branch_grants ADD COLUMN source TEXT NOT NULL DEFAULT 'manual' CHECK (source IN ('manual', 'api'));
ALTER TABLE users ADD COLUMN api_managed BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE agents ADD COLUMN api_managed BOOLEAN NOT NULL DEFAULT FALSE;

DROP INDEX uidx_branch_grants_user;
DROP INDEX uidx_branch_grants_group;
DROP INDEX uidx_branch_grants_key;
DROP INDEX uidx_branch_grants_everyone;

CREATE UNIQUE INDEX uidx_branch_grants_user
  ON branch_grants(node_id, user_id, source) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX uidx_branch_grants_group
  ON branch_grants(node_id, group_id, source) WHERE group_id IS NOT NULL;
CREATE UNIQUE INDEX uidx_branch_grants_key
  ON branch_grants(node_id, key_id, source) WHERE key_id IS NOT NULL;
CREATE UNIQUE INDEX uidx_branch_grants_everyone
  ON branch_grants(node_id, source) WHERE everyone;

CREATE TABLE IF NOT EXISTS admin_keys (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL,
  secret_hash TEXT NOT NULL UNIQUE,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_used_at TEXT
);
