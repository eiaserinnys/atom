import { randomUUID } from "node:crypto";
import type { Queryable } from "../../db/queryable.js";
import type { BranchCaller } from "../access/branch-access.js";

async function ancestors(db: Queryable, parent: string | null): Promise<string> {
  if (!parent) return "[]";
  const { rows } = await db.query(
    `WITH RECURSIVE path AS (
       SELECT id, parent_node_id, 0 AS depth FROM tree_nodes WHERE id = $1
       UNION ALL
       SELECT n.id, n.parent_node_id, p.depth + 1 FROM tree_nodes n JOIN path p ON n.id = p.parent_node_id
     ) SELECT id FROM path ORDER BY depth`, [parent],
  );
  return JSON.stringify(rows.map(row => row.id));
}

type Change =
  | { kind: "create"; cardId: string }
  | { kind: "edit"; cardId: string; expectedVersion?: number }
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

  const fields = change.kind === "edit"
    ? ', card_type, title, content, "references", tags, content_timestamp, source_type, source_ref'
    : "";
  await db.query(
    `INSERT INTO card_revisions
       (id, card_id, version, kind, author_user_id, author_key_id, actor_user_id, actor_key_id,
        home_node_id, ancestor_ids, new_ancestor_ids, written_at, created_at${fields})
     SELECT $1, id, version, $2,
        CASE WHEN version = 1 THEN created_by_user_id ELSE updated_by_user_id END,
        CASE WHEN version = 1 THEN created_by_key_id ELSE updated_by_key_id END,
        $3, $4, $5, $6, $7, updated_at, $8${fields}
     FROM cards WHERE id = $9`,
    [randomUUID(), change.kind, caller?.subject === "user" ? caller.id : null,
      caller?.subject === "key" ? caller.id : null, home.node_id,
      await ancestors(db, home.parent_node_id), move ? await ancestors(db, change.parent) : null,
      new Date().toISOString(), home.id],
  );
}
