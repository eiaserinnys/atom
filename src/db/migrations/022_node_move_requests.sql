-- Keep requests available for a decision after either tree placement is deleted.
ALTER TABLE move_requests DROP CONSTRAINT IF EXISTS move_requests_node_id_fkey;
ALTER TABLE move_requests DROP CONSTRAINT IF EXISTS move_requests_destination_parent_node_id_fkey;
ALTER TABLE move_requests ADD COLUMN IF NOT EXISTS branch_snapshot TEXT;
ALTER TABLE move_requests ADD COLUMN IF NOT EXISTS reason TEXT;
