import { getDb } from "../../db/client.js";
import { selectCardById } from "../../db/queries/cards.js";
import { readDatabase } from "./read-database.js";
import type { Queryable } from "../../db/adapter.js";
import { selectCanonicalNodeByCardId, selectNodeById } from "../../db/queries/tree.js";
import { isUuid } from "../../shared/uuid.js";
import { NotFoundError, ServiceError } from "../service-errors.js";
import { branchAccessSql, nodeAccessLevel, type BranchCaller } from "./branch-access.js";

function writeRequired(message = "Write access is needed"): ServiceError {
  return new ServiceError(403, "WRITE_ACCESS_REQUIRED", message);
}

export async function requireNodeWrite(db: Queryable, caller: BranchCaller | undefined, id: string | null): Promise<void> {
  if (caller?.accessScope !== "branches") return;
  if (id === null) throw writeRequired("Write access to the whole tree is needed");
  const level = await requireVisibleNode(db, caller, id);
  const node = await selectNodeById(db, id);
  if (node?.is_symlink) {
    await requireNodeWrite(db, caller, node.parent_node_id);
  } else if (level !== "write") {
    throw writeRequired();
  }
}

export async function requireCardHome(db: Queryable, caller: BranchCaller | undefined, id: string, write: boolean): Promise<void> {
  if (caller?.accessScope !== "branches") return;
  const home = isUuid(id) ? await selectCanonicalNodeByCardId(db, id) : null;
  const level = home ? await nodeAccessLevel(db, caller, home.id) : "none";
  if (level === "none") throw new NotFoundError("CARD_NOT_FOUND", `Card not found: ${id}`);
  if (write && level !== "write") throw writeRequired();
}

export async function requireBranchWrite(db: Queryable, caller: BranchCaller | undefined, ids: string[]): Promise<void> {
  if (caller?.accessScope !== "branches" || ids.length === 0) return;
  const { ctes, values } = branchAccessSql(caller);
  const placeholders = ids.map((_, index) => `$${values.length + index + 1}`).join(", ");
  const { rows } = await db.query(
    `WITH RECURSIVE ${ctes}
     SELECT 1 FROM tree_nodes n
     LEFT JOIN readable_placements visible ON visible.id = n.id
     LEFT JOIN readable_homes parent ON parent.id = n.parent_node_id
     WHERE n.id IN (${placeholders})
       AND (visible.id IS NULL OR
            CASE WHEN n.is_symlink THEN COALESCE(parent.level, 0) ELSE visible.level END < 2)
     LIMIT 1`,
    [...values, ...ids],
  );
  if (rows.length > 0) throw writeRequired("Write access is needed throughout the branch");
}

export async function preserveHiddenReferences(
  db: Queryable,
  caller: BranchCaller | undefined,
  cardId: string,
  references: string[] | undefined,
): Promise<string[] | undefined> {
  if (caller?.accessScope !== "branches" || references === undefined) return references;
  const card = await selectCardById(db, cardId);
  const visibleCard = await selectCardById(readDatabase({ dbType: getDb().dbType, query: db.query.bind(db) }, caller), cardId);
  const visible = new Set(visibleCard?.references);
  return [...new Set([...references, ...(card?.references ?? []).filter((id) => !visible.has(id))])];
}

export async function requireNodeSettingsWrite(
  db: Queryable, caller: BranchCaller | undefined, id: string,
): Promise<void> {
  if (caller?.accessScope !== "branches") return;
  const level = await requireVisibleNode(db, caller, id);
  if (level !== "write") throw writeRequired();
}

export async function requireMoveWrite(
  db: Queryable,
  caller: BranchCaller | undefined,
  node: { id: string; parent_node_id: string | null },
  parent: string | null,
  before?: string,
  after?: string,
): Promise<void> {
  if (caller?.accessScope !== "branches") return;
  await requireNodeWrite(db, caller, parent);
  if (node.parent_node_id === null) await requireNodeWrite(db, caller, null);
  const { rows } = await db.query<{ id: string }>(
    `WITH RECURSIVE subtree(id) AS (
       SELECT id FROM tree_nodes WHERE id = $1
       UNION
       SELECT n.id FROM tree_nodes n JOIN subtree s ON n.parent_node_id = s.id
     ) SELECT id FROM subtree`,
    [node.id],
  );
  await requireBranchWrite(db, caller, rows.map((row) => row.id));
  for (const sibling of [before, after]) {
    if (sibling) await requireVisibleNode(db, caller, sibling);
  }
}

async function requireVisibleNode(db: Queryable, caller: BranchCaller, id: string) {
  const level = isUuid(id) ? await nodeAccessLevel(db, caller, id) : "none";
  if (level === "none") throw new NotFoundError("NODE_NOT_FOUND", "Node not found: " + id);
  return level;
}

export async function requireVisibleParent(
  db: Queryable, caller: BranchCaller | undefined, id: string | null, implicit = false,
): Promise<void> {
  if (caller?.accessScope !== "branches" || id === null) return;
  if (implicit) {
    if (await nodeAccessLevel(db, caller, id) === "none") throw writeRequired();
    return;
  }
  await requireVisibleNode(db, caller, id);
}
