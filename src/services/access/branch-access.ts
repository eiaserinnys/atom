import type { Queryable } from "../../db/adapter.js";

export type BranchCaller = {
  subject: "user" | "key";
  id: string;
  keyId?: string;
  accessScope: "all" | "branches";
  canWrite: boolean;
};

export type CardActor = Pick<BranchCaller, "subject" | "id" | "keyId">;

export function cardActorIds(caller?: CardActor): [string | null, string | null] {
  return [caller?.subject === "user" ? caller.id : null,
    caller?.subject === "key" ? caller.id : caller?.keyId ?? null];
}

export type AccessLevel = "none" | "read" | "write";

function applicableGrantsSql(caller: BranchCaller, grants: "branch_grants" | "projected_grants" = "branch_grants") {
  const subjectGrants = caller.subject === "user"
    ? `SELECT g.node_id, 'user' AS subject_kind, g.user_id AS subject_id, g.level, g.source
       FROM ${grants} g WHERE g.user_id = $1
       UNION ALL
       SELECT g.node_id, 'group', g.group_id, g.level, g.source
       FROM group_members m JOIN ${grants} g ON g.group_id = m.group_id
       WHERE m.user_id = $2`
    : `SELECT g.node_id, 'key' AS subject_kind, g.key_id AS subject_id, g.level, g.source
       FROM ${grants} g WHERE g.key_id = $1`;

  return {
    values: caller.subject === "user" ? [caller.id, caller.id] : [caller.id],
    sql: `applicable_grants AS (
      ${subjectGrants}
      UNION ALL
      SELECT g.node_id, 'everyone', NULL, g.level, g.source
      FROM ${grants} g WHERE g.everyone
    )`,
  };
}

/**
 * Descend from applicable grants to compute access for tree-wide read queries.
 */
export function branchAccessSql(caller: BranchCaller, grants?: "projected_grants") {
  const { sql, values } = applicableGrantsSql(caller, grants);
  return {
    values,
    ctes: `${sql},
    inherited_grants(node_id, subject_kind, subject_id, level, distance, visited, grant_node_id, source) AS (
      SELECT node_id, subject_kind, subject_id,
             CASE level WHEN 'write' THEN ${caller.canWrite ? 2 : 1} WHEN 'read' THEN 1 ELSE 0 END,
             0, '|' || CAST(node_id AS TEXT) || '|', node_id, source
      FROM applicable_grants
      UNION ALL
      SELECT child.id, g.subject_kind, g.subject_id, g.level, g.distance + 1,
             g.visited || CAST(child.id AS TEXT) || '|', g.grant_node_id, g.source
      FROM inherited_grants g JOIN tree_nodes child ON child.parent_node_id = g.node_id
      WHERE g.visited NOT LIKE '%|' || CAST(child.id AS TEXT) || '|%'
    ),
    ranked_grants AS (
      SELECT node_id, level, subject_kind, subject_id, grant_node_id, ROW_NUMBER() OVER (
        PARTITION BY node_id, subject_kind, subject_id
        ORDER BY distance, CASE source WHEN 'manual' THEN 0 ELSE 1 END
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
  const { sql, values } = applicableGrantsSql(caller);
  const { rows } = await db.query<{
    level: number; subject_kind: string; subject_id: string | null; grant_node_id: string;
  }>(
    `WITH RECURSIVE ${sql},
     ancestors(id, parent_node_id, distance, visited) AS (
       SELECT id, parent_node_id, 0, '|' || CAST(id AS TEXT) || '|'
       FROM tree_nodes WHERE id = $${values.length + 1}
       UNION ALL
       SELECT n.id, n.parent_node_id, a.distance + 1, a.visited || CAST(n.id AS TEXT) || '|'
       FROM ancestors a JOIN tree_nodes n ON n.id = a.parent_node_id
       WHERE a.visited NOT LIKE '%|' || CAST(n.id AS TEXT) || '|%'
     ),
     ${nearestGrantsSql(caller)}`,
    [...values, nodeId],
  );
  return { level: rows[0]?.level === 2 ? 'write' : rows[0]?.level === 1 ? 'read' : 'none', wholeTree: false, grants: rows };
}

// Both present and saved paths rank the nearest rule independently per subject.
function nearestGrantsSql(caller: BranchCaller, saved = false) {
  return `ranked AS (
       SELECT CASE g.level WHEN 'write' THEN ${caller.canWrite ? 2 : 1} WHEN 'read' THEN 1 ELSE 0 END AS level,
              g.subject_kind, g.subject_id, g.node_id AS grant_node_id,
              ROW_NUMBER() OVER (PARTITION BY g.subject_kind, g.subject_id
                ORDER BY a.distance, CASE g.source WHEN 'manual' THEN 0 ELSE 1 END) AS proximity
       FROM ancestors a JOIN applicable_grants g ON g.node_id = a.id
       ${saved ? "WHERE a.distance > 0 OR g.level = 'none'" : ""}
     ),
     nearest AS (
       SELECT level, subject_kind, subject_id, grant_node_id FROM ranked WHERE proximity = 1
     )
     SELECT level, subject_kind, subject_id, grant_node_id FROM nearest
     WHERE ${saved ? "level > 0" : "level = (SELECT MAX(level) FROM nearest)"}`;
}

// Positive grants on the card itself only govern current access. A denial
// there still overrides inheritance for the same subject on the saved path.
export async function nearestSavedGrant(db: Queryable, caller: BranchCaller, place: string, saved: string[]) {
  const { sql, values } = applicableGrantsSql(caller);
  const path = [place, ...saved];
  const tuples = path.map((_, i) => `(CAST($${values.length + i + 1} AS TEXT), ${i})`);
  const { rows } = await db.query<{ grant_node_id: string }>(
    `WITH ${sql},
     path(node_id, distance) AS (VALUES ${tuples.join(", ")}),
     ancestors AS (
       SELECT n.id, p.distance FROM path p JOIN tree_nodes n ON CAST(n.id AS TEXT) = p.node_id
     ),
     ${nearestGrantsSql(caller, true)}`,
    [...values, ...path],
  );
  const readable = new Set(rows.map(row => row.grant_node_id));
  return saved.findIndex(id => readable.has(id));
}
