ALTER TABLE cards ADD COLUMN IF NOT EXISTS updated_by_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS updated_by_key_id UUID REFERENCES agents(id) ON DELETE SET NULL;

-- Card and node identifiers survive removal of the original branch.
CREATE TABLE IF NOT EXISTS card_revisions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  seq BIGSERIAL NOT NULL UNIQUE,
  card_id UUID NOT NULL,
  version INTEGER NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'edit', 'move', 'delete')),
  card_type TEXT,
  title TEXT,
  content TEXT,
  "references" UUID[],
  tags TEXT[],
  content_timestamp TIMESTAMPTZ,
  source_type TEXT,
  source_ref TEXT,
  author_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  author_key_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
  actor_key_id UUID REFERENCES agents(id) ON DELETE SET NULL,
  home_node_id UUID,
  ancestor_ids TEXT NOT NULL DEFAULT '[]',
  new_ancestor_ids TEXT,
  had_own_grants BOOLEAN NOT NULL DEFAULT FALSE,
  deletion_id UUID,
  written_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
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
  deletion_id UUID NOT NULL,
  node_id UUID NOT NULL,
  card_id UUID NOT NULL,
  parent_node_id UUID,
  position TEXT COLLATE "C" NOT NULL,
  is_symlink BOOLEAN NOT NULL DEFAULT FALSE,
  had_own_grants BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (deletion_id, node_id)
);
