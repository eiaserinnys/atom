CREATE INDEX IF NOT EXISTS idx_branch_grants_everyone_lookup ON branch_grants(everyone) WHERE everyone;
