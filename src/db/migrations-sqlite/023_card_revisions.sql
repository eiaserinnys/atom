ALTER TABLE cards ADD COLUMN updated_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE cards ADD COLUMN updated_by_key_id TEXT REFERENCES agents(id) ON DELETE SET NULL;

-- Card and node identifiers survive removal of the original branch.
CREATE TABLE IF NOT EXISTS card_revisions (
  id TEXT NOT NULL UNIQUE,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'edit', 'move', 'delete')),
  card_type TEXT,
  title TEXT,
  content TEXT,
  "references" TEXT,
  tags TEXT,
  content_timestamp TEXT,
  source_type TEXT,
  source_ref TEXT,
  author_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  author_key_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  actor_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  actor_key_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  home_node_id TEXT,
  ancestor_ids TEXT NOT NULL DEFAULT '[]',
  new_ancestor_ids TEXT,
  had_own_grants INTEGER NOT NULL DEFAULT 0,
  deletion_id TEXT,
  written_at TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  CHECK ((kind = 'delete') = (deletion_id IS NOT NULL)),
  CHECK (kind = 'move' OR new_ancestor_ids IS NULL),
  CHECK (kind IN ('edit', 'delete') OR
    (card_type IS NULL AND title IS NULL AND content IS NULL AND "references" IS NULL
     AND tags IS NULL AND content_timestamp IS NULL AND source_type IS NULL AND source_ref IS NULL))
);

CREATE UNIQUE INDEX IF NOT EXISTS card_revisions_edit_version
  ON card_revisions (card_id, version) WHERE kind = 'edit';
CREATE INDEX IF NOT EXISTS card_revisions_expiry ON card_revisions (created_at);
CREATE INDEX IF NOT EXISTS card_revisions_deletion_time
  ON card_revisions (created_at DESC, seq DESC) WHERE kind = 'delete';
CREATE INDEX IF NOT EXISTS card_revisions_deletion_group
  ON card_revisions (deletion_id, created_at) WHERE kind = 'delete';

CREATE TABLE IF NOT EXISTS deleted_nodes (
  deletion_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  parent_node_id TEXT,
  position TEXT NOT NULL,
  is_symlink INTEGER NOT NULL DEFAULT 0,
  had_own_grants INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (deletion_id, node_id)
);
