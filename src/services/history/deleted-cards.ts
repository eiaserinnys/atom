import { CHECK_COLUMNS, hasCheckColumns } from "../card-freshness.js";
import { isDeepStrictEqual } from "node:util";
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
  live_home: string | null; live_parent: string | null; live_place: string | null;
  parent_node_id: string | null; parent_title: string | null; former_title: string | null; seq: string;
};

// Page through candidates internally. Neither a hidden title nor the number of
// inaccessible matches should affect the visible page size or next-page flag.
async function* available(db: Queryable, caller: BranchCaller | undefined, cardId?: string, includeLiveTop = false) {
  if (caller && !caller.canWrite) throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Write access required");
  const cutoff = revisionCutoff(new Date());
  let before: string | undefined;
  for (;;) {
    const args = [cutoff, cutoff, cutoff];
    const { rows } = await db.query<Deletion>(
      `SELECT r.id, r.seq, r.card_id, r.home_node_id, r.deletion_id, r.ancestor_ids, r.title, r.created_at,
        COALESCE(u.display_name, u.email) AS person, COALESCE(a.display_name, a.agent_id) AS key_name,
        h.id AS live_home, h.parent_node_id AS live_parent, hp.title AS live_place,
        d.parent_node_id, p.title AS parent_title, old.title AS former_title
       FROM card_revisions r JOIN deleted_nodes d ON d.deletion_id = r.deletion_id AND d.node_id = r.home_node_id
       LEFT JOIN tree_nodes h ON h.id = r.home_node_id AND h.card_id = r.card_id
       LEFT JOIN tree_nodes hn ON hn.id = h.parent_node_id LEFT JOIN cards hp ON hp.id = hn.card_id
       LEFT JOIN users u ON u.id = r.actor_user_id LEFT JOIN agents a ON a.id = r.actor_key_id
       LEFT JOIN tree_nodes n ON n.id = d.parent_node_id LEFT JOIN cards p ON p.id = n.card_id
       LEFT JOIN card_revisions old ON old.deletion_id = r.deletion_id AND old.kind = 'delete'
         AND old.home_node_id = d.parent_node_id AND old.created_at >= $1
       WHERE r.kind = 'delete' AND r.created_at >= $2 AND d.deleted_at >= $3
         AND (NOT EXISTS (SELECT 1 FROM cards c WHERE c.id = r.card_id)
           ${includeLiveTop ? "OR h.id IS NOT NULL" : ""})
         AND NOT EXISTS (SELECT 1 FROM card_revisions newer WHERE newer.card_id = r.card_id
           AND newer.seq > r.seq AND (newer.kind = 'delete' OR (newer.kind = 'restore' AND h.id IS NULL)))
         ${cardId ? "AND r.card_id = $" + args.push(cardId) : ""}
         ${before ? "AND r.seq < $" + args.push(before) : ""}
       ORDER BY r.seq DESC LIMIT 64`, args);
    for (const row of rows) {
      const saved: string[] = JSON.parse(row.ancestor_ids);
      const parent = row.parent_node_id;
      const missing = parent !== null && row.parent_title === null;
      if (caller?.accessScope === "branches" && (!parent || missing ||
          await nodeAccessLevel(db, caller, parent) !== "write" ||
          !await canReadSavedPath(db, caller, row.home_node_id, saved, true))) continue;
      const warning = (await lostRules(db, [row.home_node_id, ...saved], cutoff)).size > 0;
      if (warning && caller?.accessScope === "branches") continue;
      if (row.live_home) {
        // The former parent still governs saved-path access. The live home
        // is where the remaining children will actually be written.
        if (caller?.accessScope === "branches") {
          if (await nodeAccessLevel(db, caller, row.live_home) !== "write") continue;
          if (row.live_parent && await nodeAccessLevel(db, caller, row.live_parent) === "none") row.live_place = null;
        }
        yield { row, warning, missing: false };
      } else yield { row, warning, missing };
    }
    if (rows.length < 64 || cardId) return;
    before = String(rows[rows.length - 1].seq);
  }
}

type Saved = {
  node_id: string; card_id: string; parent_node_id: string | null; is_symlink: boolean;
  revision: string | null; title: string | null; ancestor_ids: string | null;
  live: string | null; newer: boolean; placed: string | null; parent_live: string | null;
};

async function lostRules(db: Queryable, path: string[], cutoff: string) {
  const lost = new Set<string>();
  for (let i = 0; i < path.length; i += 500) {
    const ids = path.slice(i, i + 500);
    const rules = await db.query<{ node_id: string }>(
      `SELECT DISTINCT node_id FROM deleted_nodes WHERE deleted_at >= $1 AND had_own_grants
        AND node_id IN (${ids.map((_, j) => "$" + (j + 2)).join(", ")})`,
      [cutoff, ...ids]);
    for (const rule of rules.rows) lost.add(rule.node_id);
  }
  return lost;
}

// The deletion writer records the requested card first. Keep node identities
// even for erased cards, which have lost their revision and all saved text.
async function planBranch(db: Queryable, top: Deletion, missing: boolean, caller?: BranchCaller) {
  const cutoff = revisionCutoff(new Date());
  const { rows } = await db.query<Saved>(
    `SELECT d.node_id, d.card_id, d.parent_node_id, d.is_symlink, r.id AS revision,
       COALESCE(r.title, c.title) AS title, r.ancestor_ids, c.id AS live, n.id AS placed, p.id AS parent_live,
       EXISTS (SELECT 1 FROM card_revisions later WHERE later.card_id = d.card_id
         AND later.seq > r.seq AND later.kind IN ('restore','delete')) AS newer
     FROM deleted_nodes d
     LEFT JOIN card_revisions r ON r.deletion_id = d.deletion_id AND r.kind = 'delete'
       AND r.home_node_id = d.node_id AND r.created_at >= $1
     LEFT JOIN cards c ON c.id = d.card_id
     LEFT JOIN tree_nodes n ON n.id = d.node_id
     LEFT JOIN tree_nodes p ON p.id = d.parent_node_id
     WHERE d.deletion_id = $2 AND d.deleted_at >= $3 ORDER BY d.position, d.node_id`,
    [cutoff, top.deletion_id, cutoff]);
  if (rows.length < 2) return;
  const byId = new Map(rows.map(n => [n.node_id, n]));
  // After erasure the first surviving revision may be a child. Never
  // promote it over an erased parent or reattach the parent's descendants.
  if (top.parent_node_id && byId.has(top.parent_node_id)) return;
  const paths = rows.map(n => [n.node_id, ...JSON.parse(n.ancestor_ids ?? "[]")] as string[]);
  const lost = await lostRules(db, [...new Set(paths.flat())], cutoff);
  if (lost.size && caller?.accessScope === "branches") return null;
  const warnings = new Set<string>();
  rows.forEach((n, i) => {
    if (paths[i].some(id => lost.has(id))) {
      const home = n.is_symlink ? rows.find(r => !r.is_symlink && r.card_id === n.card_id) : n;
      warnings.add(home?.node_id ?? top.home_node_id);
    }
  });

  const children = new Map<string, Saved[]>();
  for (const n of rows) {
    if (!n.parent_node_id || !byId.has(n.parent_node_id)) continue;
    const siblings = children.get(n.parent_node_id) ?? [];
    siblings.push(n);
    children.set(n.parent_node_id, siblings);
  }
  const nodes: Saved[] = [];
  const cards = [];
  const queue = [byId.get(top.home_node_id)!, ...rows.filter(n =>
    n.node_id !== top.home_node_id && (!n.parent_node_id || !byId.has(n.parent_node_id)))];
  const reachableLinks = new Set<string>();
  const attached = new Set<string>();
  for (const n of queue) {
    queue.push(...children.get(n.node_id) ?? []);
    const internal = n.parent_node_id && byId.has(n.parent_node_id);
    let reachable = n.node_id === top.home_node_id || (internal
      ? attached.has(n.parent_node_id!) : !n.parent_node_id || !!n.parent_live);
    if (caller?.accessScope === "branches" && reachable && !internal && n.node_id !== top.home_node_id) {
      reachable = !!n.parent_node_id && await nodeAccessLevel(db, caller, n.parent_node_id) === "write";
      if (!reachable && !n.is_symlink) return null;
    }
    if (n.is_symlink) {
      if (reachable) reachableLinks.add(n.node_id);
      continue;
    }
    if (caller?.accessScope === "branches" && n.placed &&
        await nodeAccessLevel(db, caller, n.placed) !== "write") return null;
    const restore = !!(reachable && n.revision && !n.live && !n.newer);
    if (restore) nodes.push(n);
    if (restore || n.placed) attached.add(n.node_id);
    cards.push({ id: n.card_id, title: n.title, parent: internal && !byId.get(n.parent_node_id!)!.is_symlink
      ? byId.get(n.parent_node_id!)!.card_id : null,
      restore, live: !!n.live, warning: warnings.has(n.node_id), missing: !!n.parent_node_id && !n.parent_live,
      single: !!n.revision && !n.live && !n.newer && (caller?.accessScope !== "branches" || n.node_id === top.home_node_id) });
  }
  const confirmation = {
    deletion: top.deletion_id, liveParent: top.live_home ? top.live_parent : null,
    parent: top.live_home ?? (missing ? "missing" : top.parent_node_id),
    cards: cards.map(({ id, restore, live, warning, single }) => ({ id, restore, live, warning, single })),
  };
  return { view: { cards, confirmation }, nodes, links: rows.filter(n => n.is_symlink && !n.placed), reachableLinks };
}

type Candidate = { row: Deletion; missing: boolean; warning: boolean };
async function group(db: Queryable, candidate: Candidate, caller?: BranchCaller) {
  const { row } = candidate;
  const { rows: [first] } = await db.query(
    `SELECT card_id FROM card_revisions WHERE deletion_id = $1 AND kind = 'delete'
       AND created_at >= $2 AND home_node_id IS NOT NULL ORDER BY seq LIMIT 1`,
    [row.deletion_id, revisionCutoff(new Date())]);
  if (!first) return;
  const top = first.card_id === row.card_id ? candidate :
    (await available(db, caller, first.card_id, true).next()).value;
  if (!top || top.row.deletion_id !== row.deletion_id) return;
  const plan = await planBranch(db, top.row, top.missing, caller);
  if (plan) return { ...top, plan };
}

export async function deletedCards(caller?: BranchCaller, title = "", page = 1) {
  const db = getDb();
  const items = [];
  const seen = new Set<string>();
  const groups = new Map<string, Awaited<ReturnType<typeof group>>>();
  let skip = (page - 1) * 20;
  const term = title.toLowerCase();
  for await (const candidate of available(db, caller)) {
    const key = candidate.row.deletion_id;
    if (seen.has(key)) continue;
    if (!groups.has(key)) groups.set(key, await group(db, candidate, caller));
    const branch = groups.get(key);
    // A withheld group must not suppress an independently eligible card.
    const show = branch && branch.plan.nodes.length > 0 && branch.row.title.toLowerCase().includes(term);
    if (!show && !candidate.row.title.toLowerCase().includes(term)) continue;
    if (show) seen.add(key);
    const { row, missing, warning } = show ? branch : candidate;
    if (skip-- > 0) continue;
    if (items.length === 20) return { items, more: true };
    items.push({ id: row.card_id, title: row.title, person: row.person, key_name: row.key_name,
      deleted_at: row.created_at, place: row.live_home ? row.live_place : row.parent_title ?? row.former_title, missing, warning,
      ...(show ? { branch: branch.plan.view } : {}) });
  }
  return { items, more: false };
}

async function insertNode(tx: Queryable, deletion: string, node: string, parent: string | null) {
  await tx.query(`INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at, journal_limit)
    SELECT node_id, card_id, $1, position, is_symlink, node_created_at, journal_limit FROM deleted_nodes
    WHERE deletion_id = $2 AND node_id = $3`, [parent, deletion, node]);
}

async function insertCard(tx: Queryable, revision: string) {
  const checks = await hasCheckColumns(tx) ? CHECK_COLUMNS : "";
  await tx.query(`INSERT INTO cards (id, card_type, title, content, "references", tags, content_timestamp,
      source_type, source_ref, version, card_timestamp, created_by_user_id, created_by_key_id, created_by,
      updated_by_user_id, updated_by_key_id, updated_by, updated_at${checks})
    SELECT card_id, card_type, title, content, "references", tags, content_timestamp,
      source_type, source_ref, version, card_created_at, created_by_user_id, created_by_key_id, created_by,
      author_user_id, author_key_id, updated_by, written_at${checks} FROM card_revisions WHERE id = $1`, [revision]);
}

const changed = () => new ServiceError(409, "CARD_STATE_CHANGED", "The deletion changed");

export async function restoreCard(id: string, caller?: BranchCaller, destination?: string | null, expected?: unknown) {
  const db = getDb();
  const { created, omitted, top } = await db.transaction(async tx => {
    await lockTreeStructure(tx);
    const found = await available(tx, caller, id, expected !== undefined).next();
    if (found.done) {
      // Whole-tree writers can distinguish a changed preview from expiry.
      // Never reveal a former deletion to a caller who lost access.
      if (expected && typeof expected === "object" && "deletion" in expected &&
          isUuid(expected.deletion) && caller?.accessScope !== "branches") {
        const prior = await tx.query(
          "SELECT 1 FROM deleted_nodes WHERE deletion_id=$1 AND card_id=$2 AND deleted_at >= $3 AND NOT is_symlink",
          [expected.deletion, id, revisionCutoff(new Date())]);
        if (prior.rows.length) throw changed();
      }
      throw unavailable();
    }
    const { row, missing } = found.value;
    const branch = expected === undefined ? undefined : await group(tx, found.value, caller);
    if (expected !== undefined) {
      if (!branch || branch.row.id !== row.id) throw unavailable();
      if (!isDeepStrictEqual(expected, branch.plan.view.confirmation)) throw changed();
    }
    let parent = row.live_home ?? row.parent_node_id;
    if (missing) {
      if (destination !== null && !isUuid(destination)) throw new InvalidInputError("Choose a destination");
      if (branch && destination && !await selectNodeById(tx, destination)) throw changed();
      parent = await resolveWriteParentNodeId(tx, destination ?? null);
    }
    await requireNodeWrite(tx, caller, parent);
    const nodes = branch?.plan.nodes ?? [{ revision: row.id, node_id: row.home_node_id,
      card_id: id, parent_node_id: parent }];
    if (!nodes.length || (!row.live_home && nodes[0].node_id !== row.home_node_id)) throw changed();
    const created = [];
    for (const n of nodes) {
      await insertCard(tx, n.revision!);
      await insertNode(tx, row.deletion_id, n.node_id, n.node_id === row.home_node_id ? parent : n.parent_node_id);
      await recordRevision(tx, { kind: "restore", cardId: n.card_id, deletionId: row.deletion_id }, caller);
      const card = await selectCardById(tx, n.card_id);
      const node = await selectNodeById(tx, n.node_id);
      if (!card || !node) throw unavailable();
      created.push({ card, node });
    }
    let omitted = false;
    if (branch) {
      for (const link of branch.plan.links) {
        const home = await selectCanonicalNodeByCardId(tx, link.card_id);
        if (!branch.plan.reachableLinks.has(link.node_id) || !home ||
            (caller && await nodeAccessLevel(tx, caller, home.id) === "none")) {
          omitted = true;
          continue;
        }
        await insertNode(tx, row.deletion_id, link.node_id, link.parent_node_id);
      }
    }
    await recordChange(tx, "restore_card", caller, row.home_node_id);
    return { created, omitted, top: row.home_node_id };
  });
  for (const { card, node } of created) {
    eventBus.emit("atom:event", { type: "card:created", cardId: card.id, nodeId: node.id,
      parentNodeId: node.parent_node_id, data: card, node: await toTreeNodeWithCard(db, node), actor: null });
  }
  return { id, node_id: top, restored: created.length, links_omitted: omitted };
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
      const found = await available(tx, caller, id).next();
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
