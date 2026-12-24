import type { Queryable } from "../queryable.js";

export interface MoveRequest {
  id: string;
  node_id: string;
  destination_node_id: string;
  requester_kind: "user" | "key";
  requester_id: string;
  branch_snapshot: string | null;
  status: "pending" | "approved" | "rejected" | "cancelled" | "closed";
  reason: string | null;
  created_at: string;
}

const projection = `id, node_id, destination_parent_node_id AS destination_node_id,
  CASE WHEN requested_by_user_id IS NULL THEN 'key' ELSE 'user' END AS requester_kind,
  COALESCE(requested_by_user_id, requested_by_key_id) AS requester_id,
  branch_snapshot,
  CASE WHEN status = 'cancelled' AND reason IS NOT NULL THEN 'closed' ELSE status END AS status,
  reason, created_at`;

export async function insertMoveRequest(
  db: Queryable,
  request: Omit<MoveRequest, "status" | "reason">,
): Promise<MoveRequest | null> {
  const { rows } = await db.query<MoveRequest>(
    `INSERT INTO move_requests
       (id, node_id, destination_parent_node_id, requested_by_user_id, requested_by_key_id,
        branch_snapshot, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (node_id) WHERE status = 'pending' DO NOTHING
     RETURNING ${projection}`,
    [
      request.id, request.node_id, request.destination_node_id,
      request.requester_kind === "user" ? request.requester_id : null,
      request.requester_kind === "key" ? request.requester_id : null,
      request.branch_snapshot, request.created_at,
    ],
  );
  return rows[0] ?? null;
}

export async function selectMoveRequest(db: Queryable, id: string): Promise<MoveRequest | null> {
  const { rows } = await db.query<MoveRequest>(
    `SELECT ${projection} FROM move_requests WHERE id = $1 AND destination_parent_node_id IS NOT NULL`,
    [id],
  );
  return rows[0] ?? null;
}

export async function resolveMoveRequest(
  db: Queryable,
  id: string,
  status: Exclude<MoveRequest["status"], "pending">,
  decider: string | null,
  reason: string | null,
): Promise<MoveRequest | null> {
  const { rows } = await db.query<MoveRequest>(
    `UPDATE move_requests
     SET status = $1, reason = $2, decided_by_user_id = $3, decided_at = CURRENT_TIMESTAMP
     WHERE id = $4 AND status = 'pending'
     RETURNING ${projection}`,
    [status === "closed" ? "cancelled" : status, reason, decider, id],
  );
  return rows[0] ?? null;
}

export async function selectMoveRequests(db: Queryable, kind: MoveRequest["requester_kind"], requesterId: string) {
  const requesterColumn = kind === "user" ? "requested_by_user_id" : "requested_by_key_id";
  const { rows } = await db.query<MoveRequest>(
    `SELECT ${projection} FROM move_requests
     WHERE destination_parent_node_id IS NOT NULL AND (status = 'pending' OR ${requesterColumn} = $1)
     ORDER BY created_at DESC, id`,
    [requesterId],
  );
  return rows;
}

export async function closeMoveRequestsForDeletedNodes(db: Queryable, nodeIds: string[]): Promise<void> {
  for (let start = 0; start < nodeIds.length; start += 500) {
    const chunk = nodeIds.slice(start, start + 500);
    const placeholders = (offset: number) => chunk.map((_, index) => `$${offset + index + 1}`).join(", ");
    await db.query(
      `UPDATE move_requests
       SET status = 'cancelled', decided_at = CURRENT_TIMESTAMP,
           reason = CASE WHEN node_id IN (${placeholders(0)}) THEN 'The card home no longer exists'
                         ELSE 'The destination no longer exists' END
       WHERE status = 'pending' AND (node_id IN (${placeholders(chunk.length)})
                                    OR destination_parent_node_id IN (${placeholders(2 * chunk.length)}))`,
      [...chunk, ...chunk, ...chunk],
    );
  }
}
