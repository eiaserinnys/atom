-- SQLite can't change a CHECK in place, so both tables are rebuilt with their rows.
CREATE TABLE card_revisions_new (
  id TEXT NOT NULL UNIQUE,
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  card_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'edit', 'move', 'delete', 'restore', 'erase')),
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
  card_created_at TEXT,
  created_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_by_key_id TEXT REFERENCES agents(id) ON DELETE SET NULL,
  created_by TEXT,
  updated_by TEXT,
  reverted_to_version INTEGER,
  CHECK ((kind IN ('delete', 'restore')) = (deletion_id IS NOT NULL)),
  CHECK (kind = 'move' OR new_ancestor_ids IS NULL),
  CHECK (kind IN ('edit', 'delete') OR
    (card_type IS NULL AND title IS NULL AND content IS NULL AND "references" IS NULL
     AND tags IS NULL AND content_timestamp IS NULL AND source_type IS NULL AND source_ref IS NULL)),
  CHECK (reverted_to_version IS NULL OR kind = 'edit'),
  CHECK (kind = 'delete' OR (card_created_at IS NULL AND created_by_user_id IS NULL
    AND created_by_key_id IS NULL AND created_by IS NULL AND updated_by IS NULL))
);
INSERT INTO card_revisions_new (id, seq, card_id, version, kind, card_type, title, content, "references", tags,
  content_timestamp, source_type, source_ref, author_user_id, author_key_id, actor_user_id, actor_key_id,
  home_node_id, ancestor_ids, new_ancestor_ids, had_own_grants, deletion_id, written_at, created_at)
SELECT id, seq, card_id, version, kind, card_type, title, content, "references", tags,
  content_timestamp, source_type, source_ref, author_user_id, author_key_id, actor_user_id, actor_key_id,
  home_node_id, ancestor_ids, new_ancestor_ids, had_own_grants, deletion_id, written_at, created_at
FROM card_revisions;
DROP TABLE card_revisions;
ALTER TABLE card_revisions_new RENAME TO card_revisions;

CREATE UNIQUE INDEX card_revisions_edit_version ON card_revisions (card_id, version) WHERE kind = 'edit';
CREATE INDEX card_revisions_expiry ON card_revisions (created_at);
CREATE INDEX card_revisions_deletion_time ON card_revisions (created_at DESC, seq DESC) WHERE kind = 'delete';
CREATE INDEX card_revisions_deletion_group ON card_revisions (deletion_id, created_at) WHERE kind = 'delete';
CREATE INDEX card_revisions_card ON card_revisions (card_id, seq DESC);

CREATE TABLE deleted_nodes_new (
  deletion_id TEXT NOT NULL,
  node_id TEXT NOT NULL,
  card_id TEXT NOT NULL,
  parent_node_id TEXT,
  position TEXT NOT NULL,
  is_symlink INTEGER NOT NULL DEFAULT 0,
  had_own_grants INTEGER NOT NULL DEFAULT 0,
  node_created_at TEXT,
  journal_limit INTEGER,
  deleted_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (deletion_id, node_id)
);
INSERT INTO deleted_nodes_new (deletion_id, node_id, card_id, parent_node_id, position, is_symlink, had_own_grants)
SELECT deletion_id, node_id, card_id, parent_node_id, position, is_symlink, had_own_grants FROM deleted_nodes;
DROP TABLE deleted_nodes;
ALTER TABLE deleted_nodes_new RENAME TO deleted_nodes;
CREATE INDEX deleted_nodes_expiry ON deleted_nodes (deleted_at);
