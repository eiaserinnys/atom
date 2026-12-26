import { CHECK_COLUMNS, hasCheckColumns } from "../card-freshness.js";
import { randomUUID } from "node:crypto";
import type { Queryable } from "../../db/queryable.js";
import { cardActorIds, type BranchCaller } from "../access/branch-access.js";

async function ancestors(db: Queryable, parent: string | null, home: string): Promise<string> {
  if (!parent) return "[]";
  // A batch can temporarily form a cycle before its final child ordering.
  const { rows } = await db.query(
    `WITH RECURSIVE path AS (
       SELECT id, parent_node_id, 0 AS depth, '|' || CAST(id AS TEXT) || '|' AS visited
       FROM tree_nodes WHERE id = $1
       UNION ALL
       SELECT n.id, n.parent_node_id, p.depth + 1, p.visited || CAST(n.id AS TEXT) || '|'
       FROM tree_nodes n JOIN path p ON n.id = p.parent_node_id
       WHERE n.id <> $2 AND p.visited NOT LIKE '%|' || CAST(n.id AS TEXT) || '|%'
     ) SELECT id FROM path ORDER BY depth`, [parent, home],
  );
  return JSON.stringify(rows.map(row => row.id));
}

type Change =
  | { kind: "create"; cardId: string }
  | { kind: "restore"; cardId: string; deletionId: string }
  | { kind: "erase"; cardId: string }
  | { kind: "edit"; cardId: string; expectedVersion?: number; revertedToVersion?: number; reason?: string }
  | { kind: "delete"; cardId: string; deletionId: string; time: string }
  | { kind: "move"; nodeId: string; parent: string | null };

// The caller holds the tree lock throughout the transaction. Record edits and
// moves before mutation, creations after the home node exists.
export async function recordRevision(db: Queryable, change: Change, caller?: BranchCaller) {
  const move = change.kind === "move";
  const { rows: [home] } = await db.query(
    `SELECT c.id, c.version, n.id AS node_id, n.parent_node_id FROM cards c
     LEFT JOIN tree_nodes n ON n.card_id = c.id AND n.is_symlink = FALSE
     WHERE ${move ? "n.id" : "c.id"} = $1`, [move ? change.nodeId : change.cardId],
  );
  if (!home || (move && change.parent === home.parent_node_id)) return;
  if (change.kind === "edit" && change.expectedVersion !== undefined && change.expectedVersion !== home.version) return;

  const deleting = change.kind === "delete";
  const fields = deleting || change.kind === "edit"
    ? ', card_type, title, content, "references", tags, content_timestamp, source_type, source_ref'
    : "";
  const reason = change.kind === "edit" ? change.reason : undefined;
  const checks = deleting && await hasCheckColumns(db) ? CHECK_COLUMNS : "";
  const metadata = deleting ? ", created_by_user_id, created_by_key_id, created_by, updated_by" + checks : "";
  await db.query(
    `INSERT INTO card_revisions
       (id, card_id, version, kind, author_user_id, author_key_id, actor_user_id, actor_key_id,
        home_node_id, ancestor_ids, new_ancestor_ids, written_at, created_at, deletion_id, reverted_to_version, had_own_grants${fields}${metadata}${deleting ? ", card_created_at" : ""}${reason !== undefined ? ", edit_reason" : ""})
     SELECT $1, id, version, $2,
        CASE WHEN version = 1 THEN created_by_user_id ELSE updated_by_user_id END,
        CASE WHEN version = 1 THEN created_by_key_id ELSE updated_by_key_id END,
        $3, $4, $5, $6, $7, updated_at, $8, $9, $10, EXISTS (SELECT 1 FROM branch_grants WHERE node_id = $11)
        ${fields}${metadata}${deleting ? ", card_timestamp" : ""}
     ${reason !== undefined ? ", $12" : ""}
     FROM cards WHERE id = ${reason !== undefined ? "$13" : "$12"}`,
    [randomUUID(), change.kind, ...cardActorIds(caller), home.node_id,
      await ancestors(db, home.parent_node_id, home.node_id), move ? await ancestors(db, change.parent, home.node_id) : null,
      deleting ? change.time : new Date().toISOString(), deleting || change.kind === "restore" ? change.deletionId : null,
      change.kind === "edit" ? change.revertedToVersion ?? null : null, home.node_id, ...(reason !== undefined ? [reason] : []), home.id],
  );
}

export async function recordDeletion(
  db: Queryable,
  plan: { nodeIds: string[]; deletedCards: { cardId: string }[] },
  caller?: BranchCaller,
) {
  const deletionId = randomUUID();
  const time = new Date().toISOString();
  for (let start = 0; start < plan.nodeIds.length; start += 500) {
    const ids = plan.nodeIds.slice(start, start + 500);
    await db.query(
      `INSERT INTO deleted_nodes (deletion_id, deleted_at, node_id, card_id, parent_node_id,
         position, is_symlink, node_created_at, journal_limit, had_own_grants)
       SELECT $1, $2, n.id, n.card_id, n.parent_node_id, n.position, n.is_symlink, n.created_at,
         n.journal_limit, EXISTS (SELECT 1 FROM branch_grants g WHERE g.node_id = n.id)
       FROM tree_nodes n WHERE n.id IN (${ids.map((_, i) => "$" + (i + 3)).join(", ")})`,
      [deletionId, time, ...ids],
    );
  }
  for (const { cardId } of plan.deletedCards) {
    await recordRevision(db, { kind: "delete", cardId, deletionId, time }, caller);
  }
}
