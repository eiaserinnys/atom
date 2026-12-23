ALTER TABLE users ADD COLUMN IF NOT EXISTS soulstream_user_id UUID;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS created_by_user_id UUID;
ALTER TABLE cards ADD COLUMN IF NOT EXISTS created_by_agent_profile_id TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS uidx_users_soulstream_user_id ON users(soulstream_user_id);

CREATE TABLE IF NOT EXISTS principals (
  kind TEXT NOT NULL CHECK (kind IN ('user', 'agent')),
  soulstream_id TEXT NOT NULL,
  display_name TEXT NOT NULL,
  refreshed_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (kind, soulstream_id)
);

CREATE TABLE IF NOT EXISTS move_requests (
  id UUID NOT NULL PRIMARY KEY,
  node_id UUID NOT NULL REFERENCES tree_nodes(id) ON DELETE CASCADE,
  destination_parent_node_id UUID REFERENCES tree_nodes(id) ON DELETE CASCADE,
  requested_by_user_id UUID NOT NULL,
  requested_by_agent_profile_id TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by_user_id UUID,
  created_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at TIMESTAMPTZ
);

CREATE UNIQUE INDEX IF NOT EXISTS uidx_move_requests_pending_node
  ON move_requests(node_id) WHERE status = 'pending';

CREATE TABLE IF NOT EXISTS audit_outbox (
  entry_id UUID NOT NULL PRIMARY KEY,
  occurred_at TIMESTAMPTZ NOT NULL,
  entry JSONB NOT NULL
);
