import { historyDays, insertHistory } from "./history/writer.js";
import type { BranchCaller } from "./access/branch-access.js";
import { getDb } from "../db/client.js";
import { assertTreeParent, selectNodeById } from "../db/queries/tree.js";
import type {
  AtomPatchEvent,
  BatchOpInput,
  BatchOpResult,
} from "../shared/types.js";
import { eventBus } from "../events/eventBus.js";
import {
  processBatchCreates,
  processBatchSymlinks,
} from "./batch-create-symlink.service.js";
import { processBatchMoves } from "./batch-move.service.js";
import { processBatchChildOrders } from "./batch-child-order.service.js";
import { processBatchNodeUpdates } from "./batch-node-update.service.js";
import { processBatchDeletes } from "./batch-delete.service.js";
import { processBatchCardUpdates } from "./batch-card-update.service.js";
import { lockTreeStructure } from "../db/queries/tree-lock.js";
import { assertBatchIdsWellFormed } from "./batch-ids.js";

export { topologicalSortCreates } from "./batch-create-symlink.service.js";

// ---------------------------------------------------------------------------
// executeBatchOp
// ---------------------------------------------------------------------------

export async function executeBatchOp(
  agentIdOrInput: string | null | BatchOpInput,
  inputOrUndefined?: BatchOpInput,
  caller?: BranchCaller
): Promise<BatchOpResult> {
  // Overload resolution: support both executeBatchOp(input) and executeBatchOp(agentId, input)
  let agentId: string | null;
  let input: BatchOpInput;
  if (typeof agentIdOrInput === 'string' || agentIdOrInput === null) {
    agentId = agentIdOrInput;
    input = inputOrUndefined!;
  } else {
    agentId = null;
    input = agentIdOrInput;
  }

  assertBatchIdsWellFormed(input);

  const batchWarnings: string[] = [];
  const { result, patches } = await getDb().transaction(async (client) => {
    await lockTreeStructure(client);

    const result: BatchOpResult = {
      created: [],
      symlinked: [],
      updated: [],
      node_updated: [],
      moved: [],
      child_ordered: [],
      deleted: [],
      cascade_deleted_card_ids: [],
    };
    const patches: AtomPatchEvent[] = [];

    // ── Creates ──────────────────────────────────────────────────────────────
    if (input.creates && input.creates.length > 0) {
      await processBatchCreates({
        db: client,
        creates: input.creates,
        result,
        patches,
        actor: agentId,
        caller,
      });
    }

    // ── Symlinks ─────────────────────────────────────────────────────────────
    if (input.symlinks && input.symlinks.length > 0) {
      await processBatchSymlinks({
        db: client,
        symlinks: input.symlinks,
        created: result.created,
        result,
        patches,
        actor: agentId,
        caller,
      });
    }

    // ── Updates ──────────────────────────────────────────────────────────────
    if (input.updates && input.updates.length > 0) {
      await processBatchCardUpdates({
        db: client,
        updates: input.updates,
        result,
        patches,
        actor: agentId,
        caller,
      });
    }

    // ── Node updates ─────────────────────────────────────────────────────────
    // Tree-node property updates (journal_limit). The helper owns the batch
    // no-op policy: a DB-layer no-op is neither a success result nor a patch.
    if (input.node_updates && input.node_updates.length > 0) {
      await processBatchNodeUpdates({
        db: client,
        nodeUpdates: input.node_updates,
        result,
        patches,
        actor: agentId,
        caller,
      });
    }

    // ── Moves ─────────────────────────────────────────────────────────────────
    //
    // Relative positioning lives in tree-position.service; moveNode (DB query)
    // is a simple UPDATE with pre-resolved parent/key.
    if (input.moves && input.moves.length > 0) {
      await processBatchMoves({
        db: client,
        moves: input.moves,
        created: result.created,
        result,
        patches,
        warnings: batchWarnings,
        actor: agentId,
        caller,
      });
    }

    // ── Child orders ─────────────────────────────────────────────────────────
    //
    // Reorder listed nodes under a parent with evenly-spaced keys.
    // Nodes in `order` are re-parented if they come from a different parent
    // (implicit cross-parent move). Nodes under the parent but NOT in `order`
    // keep their existing keys (may interleave with new keys via tie-break).
    if (input.child_orders && input.child_orders.length > 0) {
      await processBatchChildOrders({
        db: client,
        childOrders: input.child_orders,
        result,
        patches,
        actor: agentId,
        caller,
      });
    }

    // ── Deletes ───────────────────────────────────────────────────────────────
    if (input.deletes && input.deletes.length > 0) {
      await processBatchDeletes({
        db: client,
        deletes: input.deletes,
        result,
        patches,
        actor: agentId,
        caller,
      });
    }

    // Validate the final topology once: later operations can undo a temporary
    // cycle created by an earlier move in the same transaction.
    const changedNodeIds = new Set([
      ...result.moved,
      ...(input.child_orders ?? []).flatMap((item) => item.order),
    ]);
    for (const nodeId of changedNodeIds) {
      const node = await selectNodeById(client, nodeId);
      if (node) await assertTreeParent(client, node.id, node.parent_node_id);
    }

    if (historyDays() !== undefined && patches.length) {
      const historyNodes = new Set<string>();
      const updatedCards = new Set<string>();
      for (const patch of patches) {
        if ("nodeId" in patch) historyNodes.add(patch.nodeId);
        else if (patch.type === "card:deleted") {
          for (const nodeId of patch.nodeIds) historyNodes.add(nodeId);
        } else updatedCards.add(patch.cardId);
      }
      for (const cardId of updatedCards) {
        const { rows } = await client.query<{ id: string }>(
          "SELECT id FROM tree_nodes WHERE card_id = $1", [cardId],
        );
        for (const node of rows) historyNodes.add(node.id);
      }
      for (const nodeId of historyNodes) {
        await insertHistory(client, [{ kind: "change", action: "batch_op", caller, nodeId, result: "ok" }]);
      }
    }
    return { result, patches };
  });

  // Emit a single batch event after the transaction commits
  eventBus.emit("atom:event", { type: "batch:completed", result, patches });

  // Attach deprecation warnings if deprecated position input was used.
  if (batchWarnings.length > 0) {
    return { ...result, _warnings: batchWarnings };
  }
  return result;
}
