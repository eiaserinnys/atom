import { randomUUID } from "node:crypto";
import { getDb } from "../../db/client.js";
import type { Queryable } from "../../db/queryable.js";
import { selectCardById } from "../../db/queries/cards.js";
import { recordChange } from "./writer.js";
import { selectCanonicalNodeByCardId, selectNodeById } from "../../db/queries/tree.js";
import { lockTreeStructure } from "../../db/queries/tree-lock.js";
import { findUserById } from "../../db/queries/users.js";
import { eventBus } from "../../events/eventBus.js";
import { isUuid } from "../../shared/uuid.js";
import { nodeAccessLevel, type BranchCaller } from "../access/branch-access.js";
import { canReadSavedPath } from "../access/saved-ancestors.js";
import { requireNodeWrite } from "../access/write-access.js";
import { InvalidInputError, NotFoundError, ServiceError } from "../service-errors.js";
import { toTreeNodeWithCard } from "../tree-node-payload.js";
import { resolveWriteParentNodeId } from "../tree-parent.js";
import { revisionCutoff } from "./card-revision-expiry.js";
import { recordRevision } from "./card-revisions.js";

const unavailable = () => new NotFoundError("CARD_NOT_FOUND", "Deleted card unavailable");
type Deletion = {
  id: string; card_id: string; home_node_id: string; deletion_id: string; ancestor_ids: string;
  title: string; created_at: string; person: string | null; key_name: string | null;
  parent_node_id: string | null; parent_title: string | null; former_title: string | null; seq: string;
};

// Page through candidates internally. Neither a hidden title nor the number of
// inaccessible matches should affect the visible page size or next-page flag.
async function* available(db: Queryable, caller: BranchCaller | undefined, title: string, cardId?: string) {
  if (caller && !caller.canWrite) throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Write access required");
  const cutoff = revisionCutoff(new Date());
  let before: string | undefined;
  for (;;) {
    const args = [cutoff, cutoff, cutoff];
    const { rows } = await db.query<Deletion>(
      `SELECT r.id, r.seq, r.card_id, r.home_node_id, r.deletion_id, r.ancestor_ids, r.title, r.created_at,
        COALESCE(u.display_name, u.email) AS person, COALESCE(a.display_name, a.agent_id) AS key_name,
        d.parent_node_id, p.title AS parent_title, old.title AS former_title
       FROM card_revisions r JOIN deleted_nodes d ON d.deletion_id = r.deletion_id AND d.node_id = r.home_node_id
       LEFT JOIN users u ON u.id = r.actor_user_id LEFT JOIN agents a ON a.id = r.actor_key_id
       LEFT JOIN tree_nodes n ON n.id = d.parent_node_id LEFT JOIN cards p ON p.id = n.card_id
       LEFT JOIN card_revisions old ON old.deletion_id = r.deletion_id AND old.kind = 'delete'
         AND old.home_node_id = d.parent_node_id AND old.created_at >= $1
       WHERE r.kind = 'delete' AND r.created_at >= $2 AND d.deleted_at >= $3
         AND NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = r.card_id)
         AND NOT EXISTS (SELECT 1 FROM card_revisions newer WHERE newer.card_id = r.card_id
           AND newer.seq > r.seq AND newer.kind IN ('delete','restore'))
         ${cardId ? "AND r.card_id = $" + args.push(cardId) : ""}
         ${before ? "AND r.seq < $" + args.push(before) : ""}
       ORDER BY r.seq DESC LIMIT 64`, args);
    for (const row of rows) {
      if (!row.title.toLowerCase().includes(title.toLowerCase())) continue;
      const saved: string[] = JSON.parse(row.ancestor_ids);
      const parent = row.parent_node_id;
      const missing = parent !== null && row.parent_title === null;
      if (caller?.accessScope === "branches" && (!parent || missing ||
          await nodeAccessLevel(db, caller, parent) !== "write" ||
          !await canReadSavedPath(db, caller, row.home_node_id, saved, true))) continue;
      const path = [row.home_node_id, ...saved];
      const rules = await db.query(
        `SELECT 1 FROM deleted_nodes WHERE deleted_at >= $1 AND had_own_grants
          AND node_id IN (${path.map((_, i) => "$" + (i + 2)).join(", ")}) LIMIT 1`,
        [cutoff, ...path]);
      const warning = rules.rows.length > 0;
      if (warning && caller?.accessScope === "branches") continue;
      yield { row, warning, missing };
    }
    if (rows.length < 64 || cardId) return;
    before = String(rows[rows.length - 1].seq);
  }
}

export async function deletedCards(caller?: BranchCaller, title = "", page = 1) {
  const items = [];
  let skip = (page - 1) * 20;
  for await (const { row, warning, missing } of available(getDb(), caller, title)) {
    if (skip-- > 0) continue;
    if (items.length === 20) return { items, more: true };
    items.push({ id: row.card_id, title: row.title, person: row.person, key_name: row.key_name,
      deleted_at: row.created_at, place: row.parent_title ?? row.former_title, missing, warning });
  }
  return { items, more: false };
}

export async function restoreCard(id: string, caller?: BranchCaller, destination?: string | null) {
  const db = getDb();
  const { card, node } = await db.transaction(async tx => {
    await lockTreeStructure(tx);
    const found = await available(tx, caller, "", id).next();
    if (found.done) throw unavailable();
    const { row, missing } = found.value;
    let parent = row.parent_node_id;
    if (missing) {
      if (destination !== null && !isUuid(destination)) throw new InvalidInputError("Choose a destination");
      parent = await resolveWriteParentNodeId(tx, destination ?? null);
    }
    await requireNodeWrite(tx, caller, parent);
    await tx.query(`INSERT INTO cards (id, card_type, title, content, "references", tags, content_timestamp,
        source_type, source_ref, version, card_timestamp, created_by_user_id, created_by_key_id, created_by,
        updated_by_user_id, updated_by_key_id, updated_by, updated_at)
      SELECT card_id, card_type, title, content, "references", tags, content_timestamp,
        source_type, source_ref, version, card_created_at, created_by_user_id, created_by_key_id, created_by,
        author_user_id, author_key_id, updated_by, written_at FROM card_revisions WHERE id = $1`, [row.id]);
    await tx.query(`INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at, journal_limit)
      SELECT node_id, card_id, $1, position, FALSE, node_created_at, journal_limit FROM deleted_nodes
      WHERE deletion_id = $2 AND node_id = $3`, [parent, row.deletion_id, row.home_node_id]);
    await recordRevision(tx, { kind: "restore", cardId: id, deletionId: row.deletion_id }, caller);
    await recordChange(tx, "restore_card", caller, row.home_node_id);
    const card = await selectCardById(tx, id);
    const node = await selectNodeById(tx, row.home_node_id);
    if (!card || !node) throw unavailable();
    return { card, node };
  });
  // Same post-commit notification as creation, including embedding sync.
  eventBus.emit("atom:event", { type: "card:created", cardId: id, nodeId: node.id,
    parentNodeId: node.parent_node_id, data: card, node: await toTreeNodeWithCard(db, node), actor: null });
  return { id, node_id: node.id };
}

export async function eraseVersions(id: string, deleted: boolean, caller?: BranchCaller) {
  const db = getDb();
  await db.transaction(async tx => {
    if (caller?.subject !== "user" || caller.keyId || (await findUserById(tx, caller.id))?.role !== "admin") {
      throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Admin access required");
    }
    await lockTreeStructure(tx);
    const live = await selectCardById(tx, id);
    if (deleted !== !live) {
      throw new ServiceError(409, "CARD_STATE_CHANGED", "Card was deleted or restored");
    }
    if (live) {
      const home = await selectCanonicalNodeByCardId(tx, id);
      await recordChange(tx, "erase_versions", caller, home?.id);
      await recordRevision(tx, { kind: "erase", cardId: id }, caller);
    } else {
      const found = await available(tx, caller, "", id).next();
      if (found.done) throw unavailable();
      await recordChange(tx, "erase_versions", caller, found.value.row.home_node_id);
      await tx.query(`INSERT INTO card_revisions (id, card_id, version, kind, actor_user_id, home_node_id,
        ancestor_ids, written_at, created_at)
        SELECT $1, card_id, version, 'erase', $2, home_node_id, ancestor_ids, written_at, $3
        FROM card_revisions WHERE id = $4`, [randomUUID(), caller.id, new Date().toISOString(), found.value.row.id]);
    }
    await tx.query("DELETE FROM card_revisions WHERE card_id = $1 AND kind IN ('edit','delete')", [id]);
  });
  return { erased: true };
}
