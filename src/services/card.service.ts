import { cardActorIds } from "./access/branch-access.js";
import { recordRevision } from "./history/card-revisions.js";
import { recordChange, historyDays } from "./history/writer.js";
import { readDatabase } from "./access/read-database.js";
import { lockTreeStructure } from "../db/queries/tree-lock.js";
import type { BranchCaller } from "./access/branch-access.js";
import { preserveHiddenReferences, requireBranchWrite, requireCardHome, requireNodeWrite, requireVisibleParent } from "./access/write-access.js";
import type { Queryable } from "../db/adapter.js";
import { getDb } from "../db/client.js";
import {
  hasRevisionColumns,
  insertCard,
  rowToCard,
  selectCardById,
  updateCardById,
} from "../db/queries/cards.js";
import { insertNode, selectNodesByCardId } from "../db/queries/tree.js";
import type {
  Card,
  CreateCardInput,
  UpdateCardInput,
} from "../shared/types.js";
import { eventBus } from "../events/eventBus.js";
import { deserializeArray, deserializeBoolean } from "../db/utils.js";
import { toTreeNodeWithCard } from "./tree-node-payload.js";
import {
  deleteTreeAndOrphanCards,
  previewTreeDeletion,
  summarizeDeletedTree,
  type DeletionSummary,
} from "./node-deletion.service.js";
import { resolveWriteParentNodeId } from "./tree-parent.js";
import { assertUuidArray, assertValidCardTitle, cardNotFound, CardVersionConflictError, InvalidInputError, ServiceError, validateEditReason, versionConflictMessage } from "./service-errors.js";

export async function createCard(
  agentIdOrInput: string | null | CreateCardInput,
  inputOrUndefined?: CreateCardInput,
  caller?: BranchCaller
): Promise<{ card: Card; node_id: string }> {
  // Overload resolution: support both createCard(input) and createCard(agentId, input)
  let agentId: string | null;
  let input: CreateCardInput;
  if (typeof agentIdOrInput === 'string' || agentIdOrInput === null) {
    agentId = agentIdOrInput;
    input = inputOrUndefined!;
  } else {
    agentId = null;
    input = agentIdOrInput;
  }

  assertValidCardTitle(input.title);
  assertUuidArray("references", input.references);
  const { card, visibleCard, node } = await getDb().transaction(async (client) => {
    await lockTreeStructure(client);
    await requireVisibleParent(client, caller, input.parent_node_id ?? null);
    const parentNodeId = await resolveWriteParentNodeId(
      client,
      input.parent_node_id ?? null
    );
    await requireNodeWrite(client, caller, parentNodeId);
    const card = await insertCard(client, input, agentId ?? undefined, caller);
    const node = await insertNode(
      client,
      card.id,
      parentNodeId,
      input.position,
      false,
      (ids) => requireBranchWrite(client, caller, ids),
    );
    await recordRevision(client, { kind: "create", cardId: card.id }, caller);
    const scoped = readDatabase({ dbType: getDb().dbType, query: client.query.bind(client) }, caller);
    const visibleCard = caller?.accessScope === "branches" ? await selectCardById(scoped, card.id) : card;
    await recordChange(client, "create_card", caller, node.id);
    return { card, visibleCard, node };
  });

  eventBus.emit("atom:event", {
    type: "card:created",
    cardId: card.id,
    nodeId: node.id,
    parentNodeId: node.parent_node_id,
    data: card,
    node: await toTreeNodeWithCard(getDb(), node),
    actor: agentId,
  });

  return { card: visibleCard ?? { ...card, references: [] }, node_id: node.id };
}

export async function getCard(id: string, db: Queryable = getDb()): Promise<Card | null> {
  return selectCardById(db, id);
}

export type UpdateCardServiceResult =
  | { card: Card; conflict: false }
  | { conflict: true; actualVersion: number }
  | null;

export async function updateCard(
  agentIdOrId: string | null,
  idOrInput: string | UpdateCardInput,
  inputOrExpected?: UpdateCardInput | number,
  expectedVersionOrUndefined?: number,
  caller?: BranchCaller,
  revertedToVersion?: number
): Promise<UpdateCardServiceResult> {
  // Support updateCard(id, input, expectedVersion?) and updateCard(agentId, id, input, expectedVersion?).
  let agentId: string | null;
  let id: string;
  let input: UpdateCardInput;
  let expectedVersion: number | undefined;

  if (typeof idOrInput === 'string') {
    // updateCard(agentId, id, input, expectedVersion?)
    agentId = agentIdOrId;
    id = idOrInput;
    input = inputOrExpected as UpdateCardInput;
    expectedVersion = expectedVersionOrUndefined;
  } else {
    // Legacy call: agentIdOrId is the card id.
    agentId = null;
    id = agentIdOrId as string;
    input = idOrInput;
    expectedVersion = inputOrExpected as number | undefined;
  }

  validateEditReason(input);
  if (input.title !== undefined) assertValidCardTitle(input.title);
  assertUuidArray("references", input.references);
  const contentChanged = input.content !== undefined;
  const scoped = caller?.accessScope === "branches";
  const result = await getDb().transaction(async (client) => {
    await lockTreeStructure(client);
    let references = input.references;
    if (scoped) {
      await requireCardHome(client, caller, id, true);
      references = await preserveHiddenReferences(client, caller, id, input.references);
    }
    const revisions = await hasRevisionColumns(client, getDb().dbType);
    if (revisions) await recordRevision(client, { kind: "edit", cardId: id, expectedVersion, revertedToVersion, reason: input.edit_reason }, caller);
    const updated = await updateCardById(
      client, id, { ...input, references }, contentChanged, agentId ?? undefined, expectedVersion, revisions ? caller : null,
    );
    if (updated && !updated.conflict && historyDays() !== undefined) {
      const home = (await selectNodesByCardId(client, id)).find(node => !node.is_symlink);
      await recordChange(client, "update_card", caller, home?.id);
    }
    return updated;
  });

  if (!result) return null;
  if (result.conflict) return result;

  eventBus.emit("atom:event", {
    type: "card:updated",
    cardId: id,
    data: result.card,
    actor: agentId,
  });
  if (caller?.accessScope !== "branches") return result;
  const visible = await selectCardById(readDatabase(getDb(), caller), id);
  return { ...result, card: { ...result.card, references: visible?.references ?? [] } };
}

export async function deleteCard(id: string, caller?: BranchCaller): Promise<DeletionSummary | null> {
  const result = await getDb().transaction(async (client) => {
    const home = historyDays() === undefined ? undefined
      : (await selectNodesByCardId(client, id)).find(node => !node.is_symlink);
    const deleted = await deleteTreeAndOrphanCards(client, { cardId: id }, caller);
    if (deleted.deleted) await recordChange(client, "delete_card", caller, home?.id);
    return deleted;
  });
  if (!result.deleted) return null;
  for (const card of result.deletedCards) {
    eventBus.emit("atom:event", {
      type: "card:deleted",
      cardId: card.cardId,
      nodeIds: card.nodeIds,
      parentNodeIds: card.parentNodeIds,
      actor: null,
    });
  }
  return summarizeDeletedTree(result);
}

export async function previewCardDeletion(id: string, db: Queryable = getDb(), caller?: BranchCaller): Promise<DeletionSummary | null> {
  return (await previewTreeDeletion(db, { cardId: id }, caller))?.summary ?? null;
}

export async function getBacklinks(cardId: string, db: Queryable & { dbType: 'sqlite' | 'postgres' } = getDb()): Promise<Card[]> {
  if (!(await selectCardById(db, cardId))) throw await cardNotFound(cardId, db);
  let result;
  if (db.dbType === 'sqlite') {
    result = await db.query(
      `SELECT c.* FROM cards c, json_each(c."references") je
       WHERE je.value = $1`,
      [cardId]
    );
  } else {
    result = await db.query(
      `SELECT * FROM cards WHERE $1 = ANY("references")`,
      [cardId]
    );
  }
  return result.rows.map(rowToCard);
}

export async function getCardNodes(cardId: string) {
  return selectNodesByCardId(getDb(), cardId);
}

export async function checkCard(id: string, body: unknown, caller?: BranchCaller, actor: string | null = null) {
  const { state, expected_version } = (body ?? {}) as { state?: string; expected_version?: number };
  if ((state !== "checked" && state !== "disputed") || !Number.isInteger(expected_version))
    throw new InvalidInputError("Provide checked or disputed and an integer expected_version");
  if (caller && !caller.canWrite) throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Write access required");
  const db = getDb();
  const card = await db.transaction(async tx => {
    await lockTreeStructure(tx);
    await requireCardHome(tx, caller, id, true);
    const current = await selectCardById(tx, id);
    if (!current) throw await cardNotFound(id, tx);
    if (current.version !== expected_version)
      throw new CardVersionConflictError(versionConflictMessage(id, expected_version, current.version), current.version);
    if (state === "checked") {
      await tx.query(`UPDATE cards SET last_checked_at = $1, last_checked_by_user_id = $2,
        last_checked_by_key_id = $3, dispute_state = NULL WHERE id = $4`,
        [new Date().toISOString(), ...cardActorIds(caller), id]);
    } else {
      await tx.query("UPDATE cards SET dispute_state = 'disputed' WHERE id = $1", [id]);
    }
    const home = (await selectNodesByCardId(tx, id)).find(n => !n.is_symlink);
    await recordChange(tx, state === "checked" ? "check_card" : "dispute_card", caller, home?.id);
    return (await selectCardById(tx, id))!;
  });
  eventBus.emit("atom:event", { type: "card:updated", cardId: id, data: card, actor });
  return caller?.accessScope === "branches" ? selectCardById(readDatabase(db, caller), id) : card;
}
