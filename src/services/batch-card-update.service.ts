import { recordRevision } from "./history/card-revisions.js";
import type { BranchCaller } from "./access/branch-access.js";
import { preserveHiddenReferences, requireCardHome } from "./access/write-access.js";
import { updateCardById } from "../db/queries/cards.js";
import type { Queryable } from "../db/queryable.js";
import {
  assertValidCardTitle,
  validateEditReason,
  cardNotFound,
  ConflictError,
  versionConflictMessage,
} from "./service-errors.js";
import type {
  AtomPatchEvent,
  BatchOpResult,
  BatchUpdateItem,
} from "../shared/types.js";

interface ProcessBatchCardUpdatesContext {
  db: Queryable;
  updates: BatchUpdateItem[];
  result: BatchOpResult;
  patches: AtomPatchEvent[];
  actor: string | null;
  caller?: BranchCaller;
}

export async function processBatchCardUpdates({
  db,
  updates,
  result,
  patches,
  actor,
  caller,
}: ProcessBatchCardUpdatesContext): Promise<void> {
  for (const item of updates) {
    await updateBatchCard(db, item, result, patches, actor, caller);
  }
}

async function updateBatchCard(
  db: Queryable,
  item: BatchUpdateItem,
  result: BatchOpResult,
  patches: AtomPatchEvent[],
  actor: string | null,
  caller?: BranchCaller,
): Promise<void> {
  const { card_id: cardId, expected_version: expectedVersion, ...fields } = item;
  validateEditReason(fields);
  if (fields.title !== undefined) assertValidCardTitle(fields.title);
  await requireCardHome(db, caller, cardId, true);
  fields.references = await preserveHiddenReferences(db, caller, cardId, fields.references);
  const contentChanged = fields.content !== undefined;
  await recordRevision(db, { kind: "edit", cardId, expectedVersion, reason: fields.edit_reason }, caller);
  const updateResult = await updateCardById(
    db,
    cardId,
    fields,
    contentChanged,
    actor ?? undefined,
    expectedVersion,
    caller,
  );
  if (updateResult === null) {
    throw await cardNotFound(cardId, db);
  }
  if (updateResult.conflict) {
    throw new ConflictError(versionConflictMessage(cardId, expectedVersion, updateResult.actualVersion));
  }

  result.updated.push(cardId);
  patches.push({
    type: "card:updated",
    cardId,
    data: updateResult.card,
    actor,
  });
}
