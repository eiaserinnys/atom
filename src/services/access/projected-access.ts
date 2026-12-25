import type { DatabaseAdapter, Queryable } from "../../db/adapter.js";
import { branchAccessSql, type BranchCaller } from "./branch-access.js";

type GrantRow = {
  node_id: string;
  user_id: string | null;
  key_id: string | null;
  group_id: string | null;
  everyone: boolean;
  level: string;
  source: string;
};

export type PlacementAccess = { id: string; level: number; reason: string };

export async function projectedAccess(
  tx: Queryable,
  backend: DatabaseAdapter["dbType"],
  caller: BranchCaller,
  grants: GrantRow[],
) {
  const payload = JSON.stringify(grants);
  const { ctes, values } = branchAccessSql(caller, "projected_grants");
  const param = "$" + (values.length + 1);
  const projected = backend === "postgres"
    ? `SELECT * FROM jsonb_to_recordset(${param}::jsonb) AS g(
        node_id uuid, user_id uuid, key_id uuid, group_id uuid, everyone boolean, level text, source text)`
    : `SELECT json_extract(value, '$.node_id') AS node_id, json_extract(value, '$.user_id') AS user_id,
        json_extract(value, '$.key_id') AS key_id, json_extract(value, '$.group_id') AS group_id,
        json_extract(value, '$.everyone') AS everyone, json_extract(value, '$.level') AS level,
        json_extract(value, '$.source') AS source FROM json_each(${param})`;
  const { rows } = await tx.query<PlacementAccess>(
    `WITH RECURSIVE projected_grants AS (${projected}), ${ctes}
     SELECT DISTINCT p.id, p.level, r.subject_kind AS reason
     FROM readable_placements p
     JOIN tree_nodes n ON n.id = p.id
     JOIN readable_homes h ON (h.id = n.id OR (n.is_symlink AND h.card_id = n.card_id))
     JOIN ranked_grants r ON r.node_id = h.id AND r.proximity = 1 AND r.level = p.level
     ORDER BY p.id, r.subject_kind`,
    backend === "postgres" ? [...values, payload] : [payload, ...values],
  );
  return rows;
}
