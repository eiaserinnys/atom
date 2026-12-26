import { hasCheckColumns } from "../card-freshness.js";
import type { QueryResultRow } from "pg";
import { CARD_COLUMNS } from "../../db/queries/cards.js";
import type { DatabaseAdapter, Queryable } from "../../db/adapter.js";
import { branchAccessSql, type BranchCaller } from "./branch-access.js";

/** A read-only view of cards and tree placements for the requested principal. */
export function readDatabase(db: Queryable & Pick<DatabaseAdapter, "dbType">, caller?: BranchCaller) {
  if (caller?.accessScope !== "branches") return db;
  const { ctes, values } = branchAccessSql(caller);
  const references = db.dbType === "sqlite"
    ? `(SELECT json_group_array(ref.value) FROM json_each(c."references") ref
        WHERE EXISTS (SELECT 1 FROM readable_card_grants h WHERE h.card_id = ref.value))`
    : `ARRAY(SELECT ref.card_id FROM unnest(c."references") WITH ORDINALITY ref(card_id, position)
        WHERE EXISTS (SELECT 1 FROM readable_card_grants h WHERE h.card_id = ref.card_id)
        ORDER BY ref.position)`;
  const columns = CARD_COLUMNS.map(column =>
    column === '"references"' ? `${references} AS "references"` : `c.${column}`
  ).join(", ");

  return {
    dbType: db.dbType,
    async query<T extends QueryResultRow>(statement: string, params: unknown[] = []) {
      const checks = await hasCheckColumns(db, db.dbType) ? ", c.last_checked_at, c.dispute_state" : "";
      // The inner CTE names mask the physical tables only within the read.
      const query = statement.trimStart().replace(/\$([0-9]+)/g,
        (_, index: string) => `$${Number(index) + values.length}`);
      if (!/^(SELECT|WITH)\b/i.test(query)) throw new Error("Expected a read query");
      const withClause = /^WITH(?:\s+RECURSIVE)?\s+/i;
      const tail = withClause.test(query) ? `, ${query.replace(withClause, "")}` : query;
      return db.query<T>(
        `WITH RECURSIVE ${ctes},
         scoped_nodes AS MATERIALIZED (
           SELECT n.id, n.card_id, parent.id AS parent_node_id, n.position,
                  n.is_symlink, n.created_at, n.journal_limit,
                  CASE WHEN p.level = 2 THEN 'write' ELSE 'read' END AS access_level,
                  CASE WHEN n.is_symlink THEN COALESCE(parent.level, 0) = 2 ELSE p.level = 2 END AS placement_writable,
                  n.parent_node_id IS NOT NULL AS move_allowed
           FROM tree_nodes n JOIN readable_placements p ON p.id = n.id
           LEFT JOIN readable_placements parent ON parent.id = n.parent_node_id
         ),
         scoped_cards AS ${db.dbType === "sqlite" ? "MATERIALIZED " : ""}(
           SELECT ${columns}${checks}, ${db.dbType === "sqlite" ? "c.rowid AS search_rowid" : "c.fts_vector"}
           FROM readable_card_grants g JOIN cards c ON c.id = g.card_id
         )
         SELECT * FROM (
           WITH RECURSIVE tree_nodes AS (SELECT * FROM scoped_nodes),
                          cards AS (SELECT * FROM scoped_cards)
           ${tail}
         ) scoped_result`,
        [...values, ...params],
      );
    },
  };
}
