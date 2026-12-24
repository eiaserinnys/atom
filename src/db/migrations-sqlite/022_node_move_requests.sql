CREATE TABLE move_requests_rebuilt (
  id TEXT NOT NULL PRIMARY KEY,
  node_id TEXT NOT NULL,
  destination_parent_node_id TEXT,
  requested_by_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
  requested_by_key_id TEXT REFERENCES agents(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
  decided_by_user_id TEXT REFERENCES users(id) ON DELETE SET NULL,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  decided_at TEXT,
  branch_snapshot TEXT,
  reason TEXT,
  CHECK ((requested_by_user_id IS NULL) <> (requested_by_key_id IS NULL))
);

INSERT INTO move_requests_rebuilt
  (id, node_id, destination_parent_node_id, requested_by_user_id, requested_by_key_id,
   status, decided_by_user_id, created_at, decided_at)
SELECT id, node_id, destination_parent_node_id, requested_by_user_id, requested_by_key_id,
       status, decided_by_user_id, created_at, decided_at
FROM move_requests;

DROP TABLE move_requests;
ALTER TABLE move_requests_rebuilt RENAME TO move_requests;
CREATE UNIQUE INDEX uidx_move_requests_pending_node
  ON move_requests(node_id) WHERE status = 'pending';
