CREATE INDEX IF NOT EXISTS history_entries_time_idx ON history_entries (occurred_at DESC, id DESC);
CREATE INDEX IF NOT EXISTS history_entries_user_idx ON history_entries (user_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS history_entries_key_idx ON history_entries (key_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS history_entries_node_idx ON history_entries (node_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS history_entries_kind_idx ON history_entries (kind, occurred_at DESC);
