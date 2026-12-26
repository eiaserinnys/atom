ALTER TABLE agents ADD COLUMN owner_user_id TEXT REFERENCES users(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_agents_owner_user_id ON agents(owner_user_id);
