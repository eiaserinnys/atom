import { hasCheckColumns } from "../card-freshness.js";
import { diffLines } from "diff";
import { getDb } from "../../db/client.js";
import { deserializeArray } from "../../db/utils.js";
import { assertTreeParent, selectCanonicalNodeByCardId, selectNodeById, TreeCycleError } from "../../db/queries/tree.js";
import type { BranchCaller } from "../access/branch-access.js";
import { readDatabase } from "../access/read-database.js";
import { canReadSavedPath } from "../access/saved-ancestors.js";
import { requireCardHome, requireMoveWrite } from "../access/write-access.js";
import { getCard, updateCard } from "../card.service.js";
import { moveNode } from "../tree.service.js";
import { InvalidInputError, NotFoundError, ServiceError } from "../service-errors.js";
import { revisionCutoff } from "./card-revision-expiry.js";

const unavailable = () => new NotFoundError("CARD_NOT_FOUND", "Version unavailable");
const fields = ["title", "content", "tags", "references"] as const;

export function cardVersions(id: string, caller?: BranchCaller) {
  const db = getDb();
  const visible = readDatabase(db, caller);
  async function access() {
    if (caller && !caller.canWrite) throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Write access required");
    await requireCardHome(db, caller, id, true);
    const home = await selectCanonicalNodeByCardId(db, id);
    if (!home) throw unavailable();
    return home;
  }

  async function entries() {
    const home = await access();
    const { rows } = await db.query(
      `SELECT r.id, r.kind, r.version, r.created_at, r.ancestor_ids, r.new_ancestor_ids, r.reverted_to_version, ${await hasCheckColumns(db) ? "r.edit_reason," : ""}
        COALESCE(u.display_name, u.email) AS person, COALESCE(a.display_name, a.agent_id) AS key_name
       FROM card_revisions r LEFT JOIN users u ON u.id = r.actor_user_id
       LEFT JOIN agents a ON a.id = r.actor_key_id
       WHERE r.card_id = $1 AND r.created_at >= $2 ORDER BY r.seq DESC`,
      [id, revisionCutoff(new Date())]);
    const allowed = [];
    const paths = new Map<string, boolean>();
    for (const row of rows) {
      if (!paths.has(row.ancestor_ids)) paths.set(row.ancestor_ids,
        await canReadSavedPath(db, caller, home.id, JSON.parse(row.ancestor_ids)));
      if (paths.get(row.ancestor_ids)) allowed.push(row);
    }
    return { home, allowed, hidden: rows.length !== allowed.length };
  }

  async function place(parent: string | null) {
    if (!parent) return caller?.accessScope === "branches" ? null : "Top level";
    const node = await selectNodeById(visible, parent);
    return node ? (await getCard(node.card_id, visible))?.title ?? null : null;
  }

  async function canMove(home: NonNullable<Awaited<ReturnType<typeof selectCanonicalNodeByCardId>>>, parent: string | null) {
    if (parent === home.parent_node_id || (parent && !await selectNodeById(db, parent))) return false;
    try {
      await requireMoveWrite(db, caller, home, parent);
      await assertTreeParent(db, home.id, parent);
      return true;
    } catch (error) {
      if (error instanceof ServiceError || error instanceof TreeCycleError) return false;
      throw error;
    }
  }

  async function list() {
    const { home, allowed, hidden } = await entries();
    const versions = new Set(allowed.filter(r => r.kind === "edit").map(r => r.version));
    const items = [];
    for (const row of allowed) {
      const { id, kind, version, created_at, person, key_name, reverted_to_version } = row;
      const oldParent = JSON.parse(row.ancestor_ids)[0] ?? null;
      items.push({ id, kind, version, created_at, person, key_name,
        edit_reason: row.edit_reason,
        restored: reverted_to_version != null,
        reverted_to_version: versions.has(reverted_to_version) ? reverted_to_version : null,
        ...(kind === "move" && {
          from: await place(oldParent), to: await place(JSON.parse(row.new_ancestor_ids)[0] ?? null),
          canMoveBack: await canMove(home, oldParent),
        }),
      });
    }
    const { rows: [editor] } = await db.query(
      `SELECT COALESCE(u.display_name, u.email) AS person, COALESCE(a.display_name, a.agent_id) AS key_name
       FROM cards c LEFT JOIN users u ON u.id = CASE WHEN c.version = 1 THEN c.created_by_user_id ELSE c.updated_by_user_id END
       LEFT JOIN agents a ON a.id = CASE WHEN c.version = 1 THEN c.created_by_key_id ELSE c.updated_by_key_id END
       WHERE c.id = $1`, [id]);
    const checker = await hasCheckColumns(db) && (await db.query(
      `SELECT COALESCE(u.display_name, u.email) AS person, COALESCE(a.display_name, a.agent_id) AS key_name
       FROM cards c LEFT JOIN users u ON u.id = c.last_checked_by_user_id
       LEFT JOIN agents a ON a.id = c.last_checked_by_key_id
       WHERE c.id = $1 AND c.last_checked_at IS NOT NULL`, [id])).rows[0];
    return { items, hidden, editor, checker: checker || undefined };
  }

  async function open(version: number) {
    const home = await access();
    const current = await getCard(id, visible);
    if (!current) throw unavailable();
    if (version === current.version) {
      const { title, content, tags, references } = current;
      return { version, title, content, tags, references };
    }
    const { rows: [row] } = await db.query(
      `SELECT title, content, tags, "references", ancestor_ids FROM card_revisions
       WHERE card_id = $1 AND version = $2 AND kind = 'edit' AND created_at >= $3`,
      [id, version, revisionCutoff(new Date())]);
    if (!row || !await canReadSavedPath(db, caller, home.id, JSON.parse(row.ancestor_ids))) throw unavailable();
    const references: string[] = [];
    for (const ref of deserializeArray(row.references)) {
      if (caller?.accessScope !== "branches" || await getCard(ref, visible)) references.push(ref);
    }
    return { version, title: row.title as string, content: row.content as string | null,
      tags: deserializeArray(row.tags), references };
  }

  async function compare(left: number, right: number) {
    const before = await open(left);
    const after = await open(right);
    const changed = fields.filter(key => JSON.stringify(before[key]) !== JSON.stringify(after[key]));
    const a = before.content ?? "";
    const b = after.content ?? "";
    const lines = !changed.includes("content") ? [] : a.length + b.length > 200_000 ? null :
      diffLines(a, b, { maxEditLength: 1000, timeout: 100 }) ?? null;
    return { before, after, changed, lines, tooLarge: lines === null };
  }

  async function restore(version: number, expected: number) {
    if (!Number.isInteger(expected)) throw new InvalidInputError("expected_version must be an integer");
    const { title, content, tags, references } = await open(version);
    return updateCard(null, id, { title, content, tags, references }, expected, caller, version);
  }

  async function moveBack(entry: string) {
    const { home, allowed } = await entries();
    const row = allowed.find(r => r.kind === "move" && r.id === entry);
    if (!row) throw unavailable();
    const parent = JSON.parse(row.ancestor_ids)[0] ?? null;
    if (!await canMove(home, parent)) throw unavailable();
    return moveNode(home.id, { parent_node_id: parent }, caller);
  }
  return { list, open, compare, restore, moveBack };
}
