import { hasCheckColumns } from "../../services/card-freshness.js";
import type { Card, TreeNode } from "../../shared/types.js";
import { CARD_COLUMNS, rowToCard } from "./cards.js";
import type { Queryable } from "../queryable.js";
import { deserializeBoolean } from "../utils.js";
import {
  keyBetween,
  keyToPos,
  NORMAL_DIGIT_COUNT,
  posToKey,
  rekeyEvenly,
} from "../../shared/lexorank.js";

/**
 * Map a DB row to the public TreeNode shape.
 *
 * Migration 010 stores `position` as TEXT (zero-padded 10-digit key); the
 * external response keeps it as `number` via `keyToPos` for backward
 * compatibility. Both pg and better-sqlite3 return TEXT columns as strings,
 * so an unexpected `number` here would mean a real bug upstream and we let
 * `keyToPos` throw rather than coerce.
 */
function rowToNode(row: Record<string, unknown>): TreeNode {
  return {
    id: row["id"] as string,
    card_id: row["card_id"] as string,
    parent_node_id: (row["parent_node_id"] as string | null) ?? null,
    position: keyToPos(row["position"] as string),
    is_symlink: deserializeBoolean(row["is_symlink"]),
    created_at: row["created_at"] as string,
    journal_limit: (row["journal_limit"] as number | null) ?? null,
    ...(row["access_level"] === "read" || row["access_level"] === "write" ? {
      access_level: row["access_level"],
      placement_writable: deserializeBoolean(row["placement_writable"]),
      move_allowed: deserializeBoolean(row["move_allowed"]),
    } : {}),
  };
}

export async function insertNode(
  db: Queryable,
  card_id: string,
  parent_node_id: string | null,
  position: number | undefined,
  is_symlink: boolean = false,
  authorizeRekey?: (ids: string[]) => Promise<void>,
): Promise<TreeNode> {
  // Negative position is rejected at posToKey (cycle A2 boundary
  // tightening — park territory removed). The explicit guard here
  // gives a clearer error message than the lower-level throw.
  if (position !== undefined && position < 0) {
    throw new Error(`insertNode: position must be non-negative, got ${position}`);
  }

  let resolvedKey: string;
  if (position !== undefined) {
    resolvedKey = posToKey(position);
  } else {
    resolvedKey = await resolveAppendKey(db, parent_node_id, authorizeRekey);
  }

  const id = crypto.randomUUID();
  const result = await db.query(
    `INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink)
     VALUES ($1, $2, $3, $4, $5) RETURNING *`,
    [id, card_id, parent_node_id, resolvedKey, is_symlink]
  );
  return rowToNode(result.rows[0]);
}

async function resolveAppendKey(
  db: Queryable,
  parent_node_id: string | null,
  authorizeRekey?: (ids: string[]) => Promise<void>,
): Promise<string> {
  const maxResult = await db.query(
    `SELECT MAX(position) AS max_pos
     FROM tree_nodes
     WHERE parent_node_id IS NOT DISTINCT FROM $1`,
    [parent_node_id]
  );
  const maxKey = (maxResult.rows[0]["max_pos"] as string | null) ?? null;
  if (!maxKey) {
    return posToKey(100);
  }

  try {
    const key = keyBetween(maxKey, null);
    if (key.length === NORMAL_DIGIT_COUNT && key > maxKey) {
      return key;
    }
  } catch {
    // Non-normal leaked keys are repaired by rekeying the whole sibling set.
  }

  return rekeySiblingsForAppend(db, parent_node_id, authorizeRekey);
}

async function rekeySiblingsForAppend(
  db: Queryable,
  parent_node_id: string | null,
  authorizeRekey?: (ids: string[]) => Promise<void>,
): Promise<string> {
  const siblings = await db.query(
    `SELECT id FROM tree_nodes
     WHERE parent_node_id IS NOT DISTINCT FROM $1
     ORDER BY position ASC, id ASC`,
    [parent_node_id]
  );
  await authorizeRekey?.(siblings.rows.map((row) => row["id"] as string));
  const keys = rekeyEvenly(siblings.rows.length + 1);

  for (let i = 0; i < siblings.rows.length; i++) {
    await db.query(`UPDATE tree_nodes SET position = $1 WHERE id = $2`, [
      keys[i],
      siblings.rows[i]["id"],
    ]);
  }

  return keys[siblings.rows.length];
}

export async function selectNodeById(
  db: Queryable,
  id: string
): Promise<TreeNode | null> {
  const result = await db.query(`SELECT * FROM tree_nodes WHERE id = $1`, [id]);
  if (result.rows.length === 0) return null;
  return rowToNode(result.rows[0]);
}

export async function selectChildren(
  db: Queryable,
  parent_node_id: string | null
): Promise<TreeNode[]> {
  // Tie-break by id when two siblings share the same position key (cycle A1
  // allows this after UNIQUE removal). The (parent, position, id) BTREE index
  // introduced by migration 010 supports this ORDER BY without a sort step.
  const result = await db.query(
    `SELECT * FROM tree_nodes
     WHERE parent_node_id IS NOT DISTINCT FROM $1
     ORDER BY position ASC, id ASC`,
    [parent_node_id]
  );
  return result.rows.map(rowToNode);
}

const CARD_ALIAS_PREFIX = "card__";
const CARD_ALIASED_COLUMNS = CARD_COLUMNS.map(
  (column) => `c.${column} AS ${CARD_ALIAS_PREFIX}${column.replaceAll('"', "")}`
).join(", ");

/** Children of a parent joined with their cards; children without a card are skipped. */
export async function selectChildrenWithCardRows(
  db: Queryable,
  parent_node_id: string | null
): Promise<Array<{ node: TreeNode; card: Card }>> {
  const result = await db.query(
    `SELECT tn.*, ${CARD_ALIASED_COLUMNS}${await hasCheckColumns(db) ? ", c.last_checked_at, c.dispute_state" : ""}
     FROM tree_nodes tn
     JOIN cards c ON c.id = tn.card_id
     WHERE tn.parent_node_id IS NOT DISTINCT FROM $1
     ORDER BY tn.position ASC, tn.id ASC`,
    [parent_node_id]
  );
  return result.rows.map((row) => {
    const cardRow: Record<string, unknown> = {};
    for (const column of CARD_COLUMNS) {
      const name = column.replaceAll('"', "");
      cardRow[name] = row[`${CARD_ALIAS_PREFIX}${name}`];
    }
    return { node: rowToNode(row), card: rowToCard({ ...cardRow, last_checked_at: row.last_checked_at, dispute_state: row.dispute_state }) };
  });
}

export async function selectChildrenByParentIds(
  db: Queryable,
  parentNodeIds: string[]
): Promise<TreeNode[]> {
  const nodes: TreeNode[] = [];
  for (let offset = 0; offset < parentNodeIds.length; offset += 500) {
    const batch = parentNodeIds.slice(offset, offset + 500);
    const placeholders = batch.map((_, index) => `$${index + 1}`).join(", ");
    const result = await db.query(
      `SELECT * FROM tree_nodes
       WHERE parent_node_id IN (${placeholders})
       ORDER BY parent_node_id ASC, position ASC, id ASC`,
      batch
    );
    nodes.push(...result.rows.map(rowToNode));
  }
  return nodes;
}

export async function selectCanonicalNodeByCardId(
  db: Queryable,
  card_id: string
): Promise<TreeNode | null> {
  const result = await db.query(
    `SELECT * FROM tree_nodes WHERE card_id = $1 AND is_symlink = FALSE LIMIT 1`,
    [card_id]
  );
  if (result.rows.length === 0) return null;
  return rowToNode(result.rows[0]);
}

export async function selectCanonicalNodesByCardIds(
  db: Queryable,
  cardIds: string[]
): Promise<TreeNode[]> {
  const nodes: TreeNode[] = [];
  for (let offset = 0; offset < cardIds.length; offset += 500) {
    const batch = cardIds.slice(offset, offset + 500);
    const placeholders = batch.map((_, index) => `$${index + 1}`).join(", ");
    const result = await db.query(
      `SELECT * FROM tree_nodes
       WHERE is_symlink = FALSE AND card_id IN (${placeholders})`,
      batch
    );
    nodes.push(...result.rows.map(rowToNode));
  }
  return nodes;
}

export async function getNodeBreadcrumb(
  db: Queryable,
  nodeId: string
): Promise<string[]> {
  // UUID-delimited paths work on both PostgreSQL and SQLite without imposing
  // a depth limit on valid trees. A repeated physical node ends recursion.
  const result = await db.query(
    `WITH RECURSIVE ancestors AS (
       SELECT tn.id, tn.parent_node_id, c.title, 0 AS depth,
              '|' || CAST(tn.id AS TEXT) || '|' AS visited
       FROM tree_nodes tn
       JOIN cards c ON c.id = tn.card_id
       WHERE tn.id = $1
       UNION ALL
       SELECT tn.id, tn.parent_node_id, c.title, a.depth + 1,
              a.visited || CAST(tn.id AS TEXT) || '|'
       FROM tree_nodes tn
       JOIN cards c ON c.id = tn.card_id
       JOIN ancestors a ON tn.id = a.parent_node_id
       WHERE a.visited NOT LIKE '%|' || CAST(tn.id AS TEXT) || '|%'
     )
     SELECT title FROM ancestors ORDER BY depth DESC`,
    [nodeId]
  );
  return result.rows.map((r: any) => r.title as string);
}

/** Same result as getNodeBreadcrumb for many nodes at once, keyed by node id. */
export async function getNodeBreadcrumbs(
  db: Queryable,
  nodeIds: string[]
): Promise<Map<string, string[]>> {
  const breadcrumbs = new Map<string, string[]>();
  const uniqueIds = [...new Set(nodeIds)];
  for (let offset = 0; offset < uniqueIds.length; offset += 500) {
    const batch = uniqueIds.slice(offset, offset + 500);
    const placeholders = batch.map((_, index) => `$${index + 1}`).join(", ");
    const result = await db.query(
      `WITH RECURSIVE ancestors AS (
         SELECT tn.id AS root_id, tn.id, tn.parent_node_id, c.title, 0 AS depth,
                '|' || CAST(tn.id AS TEXT) || '|' AS visited
         FROM tree_nodes tn
         JOIN cards c ON c.id = tn.card_id
         WHERE tn.id IN (${placeholders})
         UNION ALL
         SELECT a.root_id, tn.id, tn.parent_node_id, c.title, a.depth + 1,
                a.visited || CAST(tn.id AS TEXT) || '|'
         FROM tree_nodes tn
         JOIN cards c ON c.id = tn.card_id
         JOIN ancestors a ON tn.id = a.parent_node_id
         WHERE a.visited NOT LIKE '%|' || CAST(tn.id AS TEXT) || '|%'
       )
       SELECT root_id, title FROM ancestors ORDER BY root_id, depth DESC`,
      batch
    );
    for (const row of result.rows) {
      const rootId = row.root_id as string;
      const titles = breadcrumbs.get(rootId);
      if (titles) titles.push(row.title as string);
      else breadcrumbs.set(rootId, [row.title as string]);
    }
  }
  return breadcrumbs;
}

export class TreeCycleError extends Error {
  readonly code = "TREE_CYCLE";
  readonly statusCode = 400;

  constructor(nodeId: string) {
    super(`TREE_CYCLE: parent chain for node ${nodeId} contains a cycle`);
  }
}

/** Validate physical parent links only; symlink card references are unrelated. */
export async function assertTreeParent(
  db: Queryable,
  nodeId: string,
  parentNodeId: string | null
): Promise<void> {
  const visited = new Set([nodeId]);
  let current = parentNodeId;
  while (current !== null) {
    if (visited.has(current)) throw new TreeCycleError(nodeId);
    visited.add(current);
    const parent = await selectNodeById(db, current);
    current = parent?.parent_node_id ?? null;
  }
}

export async function selectNodesByCardId(
  db: Queryable,
  card_id: string
): Promise<TreeNode[]> {
  const result = await db.query(
    `SELECT * FROM tree_nodes WHERE card_id = $1 ORDER BY created_at ASC`,
    [card_id]
  );
  return result.rows.map(rowToNode);
}

/**
 * Move a node to a new parent and position. This function only executes the
 * UPDATE with pre-resolved values. All position
 * resolution (before/after/to/deprecated-absolute/default-append) happens in
 * tree-position.service; parent resolution (undefined=keep-current) happens in
 * the orchestrating service layer.
 */
export async function moveNode(
  db: Queryable,
  nodeId: string,
  new_parent_node_id: string | null,
  resolvedKey: string
): Promise<TreeNode | null> {
  const result = await db.query(
    `UPDATE tree_nodes
     SET parent_node_id = $1, position = $2
     WHERE id = $3
     RETURNING *`,
    [new_parent_node_id, resolvedKey, nodeId]
  );
  if (result.rows.length === 0) return null;
  return rowToNode(result.rows[0]);
}

/**
 * Update tree-node properties.
 *
 * Partial-update semantics: a field is considered "provided" only when its
 * value is not `undefined`. Both "absent key" and "key present with value
 * `undefined`" mean "leave the column untouched" — this distinction is lost
 * once a payload passes through Zod/JSON boundaries, so we normalize here.
 * Explicit `null` still reaches the UPDATE and clears the column.
 *
 * Returns `{ node, updated }` so callers can distinguish a no-op (no
 * provided fields → no UPDATE issued) from a real update without re-checking
 * the input shape themselves. This is the single canonical guard for the
 * partial-update rule (design-principles §3); both `tree.service.ts` and
 * `batch.service.ts` consume the `updated` flag rather than re-deriving it.
 *
 * - `node`: the current row (always returned when the node exists), or `null`
 *   if the node was not found.
 * - `updated`: `true` iff at least one column was actually written to.
 *
 * Avoids the silent-overwrite bug where `{ }` or `{ journal_limit: undefined }`
 * would have blanked a previously-set `journal_limit`, and the asymmetric-
 * success bug where a no-op was reported as a successful update.
 */
export async function updateNodeProperties(
  db: Queryable,
  nodeId: string,
  props: { journal_limit?: number | null }
): Promise<{ node: TreeNode | null; updated: boolean }> {
  if (props.journal_limit === undefined) {
    const node = await selectNodeById(db, nodeId);
    return { node, updated: false };
  }
  const result = await db.query(
    `UPDATE tree_nodes SET journal_limit = $1 WHERE id = $2 RETURNING *`,
    [props.journal_limit, nodeId]
  );
  if (result.rows.length === 0) return { node: null, updated: false };
  return { node: rowToNode(result.rows[0]), updated: true };
}
