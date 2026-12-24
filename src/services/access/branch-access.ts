import type { Queryable } from "../../db/adapter.js";

export type BranchCaller = {
  subject: "user" | "key";
  id: string;
  accessScope: "all" | "branches";
  canWrite: boolean;
};

export type AccessLevel = "none" | "read" | "write";

/**
 * Descend from applicable grants, then pick the nearest grant independently
 * for each subject at each node. The resulting relations can be joined by
 * read queries before projecting cards, paths, or counts.
 */
export function branchAccessSql(caller: BranchCaller) {
  const subjectGrants = caller.subject === "user"
    ? `SELECT g.node_id, 'user' AS subject_kind, g.user_id AS subject_id, g.level
       FROM branch_grants g WHERE g.user_id = $1
       UNION ALL
       SELECT g.node_id, 'group', g.group_id, g.level
       FROM group_members m JOIN branch_grants g ON g.group_id = m.group_id
       WHERE m.user_id = $2`
    : `SELECT g.node_id, 'key' AS subject_kind, g.key_id AS subject_id, g.level
       FROM branch_grants g WHERE g.key_id = $1`;

  return {
    values: caller.subject === "user" ? [caller.id, caller.id] : [caller.id],
    ctes: `applicable_grants AS (
      ${subjectGrants}
      UNION ALL
      SELECT g.node_id, 'everyone', NULL, g.level
      FROM branch_grants g WHERE g.everyone
    ),
    inherited_grants(node_id, subject_kind, subject_id, level, distance, visited, grant_node_id) AS (
      SELECT node_id, subject_kind, subject_id,
             CASE level WHEN 'write' THEN ${caller.canWrite ? 2 : 1} WHEN 'read' THEN 1 ELSE 0 END,
             0, '|' || CAST(node_id AS TEXT) || '|', node_id
      FROM applicable_grants
      UNION ALL
      SELECT child.id, g.subject_kind, g.subject_id, g.level, g.distance + 1,
             g.visited || CAST(child.id AS TEXT) || '|', g.grant_node_id
      FROM inherited_grants g JOIN tree_nodes child ON child.parent_node_id = g.node_id
      WHERE g.visited NOT LIKE '%|' || CAST(child.id AS TEXT) || '|%'
    ),
    ranked_grants AS (
      SELECT node_id, level, subject_kind, subject_id, grant_node_id, ROW_NUMBER() OVER (
        PARTITION BY node_id, subject_kind, subject_id ORDER BY distance
      ) AS proximity
      FROM inherited_grants
    ),
    node_grants AS (
      SELECT node_id, MAX(level) AS level
      FROM ranked_grants WHERE proximity = 1
      GROUP BY node_id HAVING MAX(level) > 0
    ),
    readable_homes AS (
      SELECT n.id, n.card_id, g.level FROM tree_nodes n
      JOIN node_grants g ON g.node_id = n.id
      WHERE n.is_symlink = FALSE
    ),
    readable_card_grants AS (
      SELECT card_id, MAX(level) AS level FROM readable_homes GROUP BY card_id
    ),
    readable_placements AS (
      SELECT id, level FROM readable_homes
      UNION ALL
      SELECT link.id, home.level FROM tree_nodes link
      JOIN readable_card_grants home ON home.card_id = link.card_id
      WHERE link.is_symlink = TRUE AND (
        link.parent_node_id IS NULL OR EXISTS (
          SELECT 1 FROM readable_homes parent WHERE parent.id = link.parent_node_id
        )
      )
    )`,
  };
}

export async function nodeAccessLevel(
  db: Queryable,
  caller: BranchCaller,
  nodeId: string,
): Promise<AccessLevel> {
  if (caller.accessScope === "all") return caller.canWrite ? "write" : "read";

  const { ctes, values } = branchAccessSql(caller);
  const { rows } = await db.query<{ level: number }>(
    `WITH RECURSIVE ${ctes}
     SELECT level FROM readable_placements WHERE id = $${values.length + 1}`,
    [...values, nodeId],
  );
  return rows[0]?.level === 2 ? "write" : rows[0] ? "read" : "none";
}

export async function writableCardIds(db: Queryable, caller: BranchCaller, cardIds: string[]): Promise<Set<string>> {
  if (!caller.canWrite || cardIds.length === 0) return new Set();
  if (caller.accessScope === "all") return new Set(cardIds);
  const { ctes, values } = branchAccessSql(caller);
  const placeholders = cardIds.map((_, index) => "$" + (values.length + index + 1)).join(", ");
  const { rows } = await db.query<{ card_id: string }>(
    `WITH RECURSIVE ${ctes}
     SELECT card_id FROM readable_card_grants WHERE level = 2 AND card_id IN (${placeholders})`,
    [...values, ...cardIds],
  );
  return new Set(rows.map((row) => row.card_id));
}

export async function explainNodeAccess(db: Queryable, caller: BranchCaller, nodeId: string) {
  if (caller.accessScope === 'all') {
    return { level: caller.canWrite ? 'write' : 'read', wholeTree: true, grants: [] };
  }
  const { ctes, values } = branchAccessSql(caller);
  const { rows } = await db.query<{
    level: number; subject_kind: string; subject_id: string | null; grant_node_id: string;
  }>(
    `WITH RECURSIVE ${ctes}
     SELECT g.level, g.subject_kind, g.subject_id, g.grant_node_id
     FROM ranked_grants g LEFT JOIN readable_placements p ON p.id = g.node_id
     WHERE g.node_id = $${values.length + 1} AND g.proximity = 1 AND g.level = COALESCE(p.level, 0)`,
    [...values, nodeId],
  );
  return { level: rows[0]?.level === 2 ? 'write' : rows[0]?.level === 1 ? 'read' : 'none', wholeTree: false, grants: rows };
}
