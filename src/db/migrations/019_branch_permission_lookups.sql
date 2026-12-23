CREATE INDEX IF NOT EXISTS idx_group_members_user ON group_members(user_id, group_id);
CREATE INDEX IF NOT EXISTS idx_branch_grants_user_lookup ON branch_grants(user_id) WHERE user_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_branch_grants_group_lookup ON branch_grants(group_id) WHERE group_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_branch_grants_key_lookup ON branch_grants(key_id) WHERE key_id IS NOT NULL;
