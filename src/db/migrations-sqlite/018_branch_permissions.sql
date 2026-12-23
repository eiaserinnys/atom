ALTER TABLE users ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'all' CHECK (access_scope IN ('all', 'branches'));
ALTER TABLE agents ADD COLUMN access_scope TEXT NOT NULL DEFAULT 'all' CHECK (access_scope IN ('all', 'branches'));
ALTER TABLE cards ADD COLUMN created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE cards ADD COLUMN created_by_key_id TEXT REFERENCES agents(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS groups (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS group_members (
  group_id TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  PRIMARY KEY (group_id, user_id)
);

CREATE TABLE IF NOT EXISTS branch_grants (
  id TEXT NOT NULL PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES tree_nodes(id) ON DELETE CASCADE,
  user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  group_id TEXT REFERENCES groups(id) ON DELETE CASCADE,
  key_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  everyone INTEGER NOT NULL DEFAULT FALSE CHECK (everyone IN (FALSE, TRUE)),
  level TEXT NOT NULL CHECK (level IN ('none', 'read', 'write')),
  CHECK (
    (CASE WHEN user_id IS NULL THEN 0 ELSE 1 END) +
    (CASE WHEN group_id IS NULL THEN 0 ELSE 1 END) +
    (CASE WHEN key_id IS NULL THEN 0 ELSE 1 END) +
    (CASE WHEN everyone THEN 1 ELSE 0 END) = 1
  )
);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_user ON branch_grants(node_id, user_id) WHERE user_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_group ON branch_grants(node_id, group_id) WHERE group_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_key ON branch_grants(node_id, key_id) WHERE key_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_branch_grants_everyone ON branch_grants(node_id) WHERE everyone;

CREATE TABLE IF NOT EXISTS user_identities (
  issuer TEXT NOT NULL,
  subject TEXT NOT NULL,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  confirmed INTEGER NOT NULL DEFAULT FALSE CHECK (confirmed IN (FALSE, TRUE)),
  PRIMARY KEY (issuer, subject)
);

CREATE TABLE IF NOT EXISTS move_requests (
  id TEXT NOT NULL PRIMARY KEY,
  node_id TEXT NOT NULL REFERENCES tree_nodes(id) ON DELETE CASCADE,
  destination_parent_node_id TEXT REFERENCES tree_nodes(id) ON DELETE CASCADE,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  requested_by_key_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at TEXT,
  CHECK ((requested_by_user_id IS NULL) <> (requested_by_key_id IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_move_requests_pending_node
  ON move_requests(node_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS history_entries (
  id TEXT NOT NULL PRIMARY KEY,
  occurred_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  kind TEXT NOT NULL CHECK (kind IN ('change', 'permission', 'sign_in', 'refused', 'read')),
  action TEXT NOT NULL,
  result TEXT NOT NULL,
  user_id TEXT,
  user_name TEXT,
  key_id TEXT,
  key_name TEXT,
  node_id TEXT,
  detail TEXT
);
