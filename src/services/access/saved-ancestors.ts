import type { Queryable } from "../../db/queryable.js";
import { nearestSavedGrant, nodeAccessLevel, type BranchCaller } from "./branch-access.js";

// A former parent can itself have moved into a shared branch. Check the
// remaining saved path from that parent before trusting its current access.
export async function canReadSavedPath(db: Queryable, caller: BranchCaller | undefined,
  place: string, saved: string[], deleted = false): Promise<boolean> {
  if (caller?.accessScope !== "branches") return true;
  let checkedGrants = false;
  for (;;) {
    // A missing home has no grants. Start at its former parent and include
    // that parent at distance one, exactly as for a surviving home.
    const { rows } = await db.query<{ id: string }>(
      `WITH RECURSIVE path AS (
        SELECT id, parent_node_id, 0 AS depth FROM tree_nodes WHERE id = $1
        UNION ALL SELECT n.id, n.parent_node_id, p.depth + 1 FROM tree_nodes n
        JOIN path p ON n.id = p.parent_node_id
      ) SELECT id FROM path ORDER BY depth`, [deleted ? saved[0] : place]);
    if (!rows.length) return false;
    const today = rows.slice(deleted ? 0 : 1).map(row => row.id);
    deleted = false;
    if (today.length === saved.length && saved.every((id, i) => id === today[i])) return true;
    if (!checkedGrants) {
      const boundary = await nearestSavedGrant(db, caller, place, saved);
      if (boundary < 0) return false;
      // A direct grant travels with its folder. Its former ancestors no longer govern access.
      saved = saved.slice(0, boundary + 1);
      checkedGrants = true;
    }
    const index = saved.findIndex(id => !today.includes(id));
    if (index < 0) return saved.length > 0 && await nodeAccessLevel(db, caller, saved[0]) !== "none";
    if (await nodeAccessLevel(db, caller, saved[index]) === "none") return false;
    if (index === saved.length - 1) return true;
    place = saved[index];
    saved = saved.slice(index + 1);
  }
}
