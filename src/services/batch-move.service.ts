import { recordRevision } from "./history/card-revisions.js";
import type { BranchCaller } from "./access/branch-access.js";
import { requireMoveWrite, requireNodeWrite, requireVisibleParent } from "./access/write-access.js";
import { moveNode, selectNodeById } from "../db/queries/tree.js";
import type { Queryable } from "../db/queryable.js";
import type {
  AtomPatchEvent,
  BatchCreatedItem,
  BatchMoveItem,
  BatchOpResult,
} from "../shared/types.js";
import { resolvePositionKey } from "./tree-position.service.js";
import { selectChildrenWithCards, toTreeNodeWithCard } from "./tree-node-payload.js";
import { nodeNotFound } from "./service-errors.js";
import { resolveWriteParentNodeId } from "./tree-parent.js";

interface ProcessBatchMovesContext {
  db: Queryable;
  moves: BatchMoveItem[];
  created: BatchCreatedItem[];
  result: BatchOpResult;
  patches: AtomPatchEvent[];
  warnings: string[];
  actor: string | null;
  caller?: BranchCaller;
}

export async function processBatchMoves({
  db,
  moves,
  created,
  result,
  patches,
  warnings,
  actor,
  caller,
}: ProcessBatchMovesContext): Promise<void> {
  const tempIdToNodeId = new Map<string, string>(
    created.map((item) => [item.temp_id, item.node_id])
  );

  for (const item of moves) {
    await requireNodeWrite(db, caller, item.node_id);
    const oldNode = await selectNodeById(db, item.node_id);
    if (!oldNode) {
      throw await nodeNotFound(item.node_id, "Node", db);
    }

    const requestedParent = resolveMoveParent(item, oldNode.parent_node_id, tempIdToNodeId);
    await requireVisibleParent(
      db, caller, requestedParent, item.new_parent_node_id === undefined && item.parent_temp_id === undefined,
    );
    const effectiveParent = item.parent_temp_id !== undefined
      ? requestedParent
      : await resolveWriteParentNodeId(db, requestedParent);
    await requireMoveWrite(db, caller, oldNode, effectiveParent, item.before, item.after);
    const { key, warnings: moveWarnings } = await resolvePositionKey(
      db,
      effectiveParent,
      item.node_id,
      {
        before: item.before,
        after: item.after,
        to: item.to,
        position: item.new_position,
      },
      caller,
    );
    warnings.push(...moveWarnings);

    await recordRevision(db, { kind: "move", nodeId: item.node_id, parent: effectiveParent }, caller);
    const movedNode = await moveNode(db, item.node_id, effectiveParent, key);
    if (!movedNode) {
      throw await nodeNotFound(item.node_id, "Node", db);
    }

    result.moved.push(item.node_id);
    patches.push({
      type: "node:moved",
      nodeId: item.node_id,
      oldParentNodeId: oldNode.parent_node_id,
      newParentNodeId: effectiveParent,
      node: await toTreeNodeWithCard(db, movedNode),
      affectedNodes: await selectChildrenWithCards(db, effectiveParent),
      actor,
    });
  }
}

function resolveMoveParent(
  item: BatchMoveItem,
  currentParentNodeId: string | null,
  tempIdToNodeId: Map<string, string>
): string | null {
  if (item.parent_temp_id !== undefined) {
    const resolved = tempIdToNodeId.get(item.parent_temp_id);
    if (resolved === undefined) {
      throw new Error(
        `Move: parent_temp_id "${item.parent_temp_id}" not found among batch creates`
      );
    }
    return resolved;
  }

  // Cycle B contract: omitted parent keeps the current parent; null means root.
  return item.new_parent_node_id === undefined
    ? currentParentNodeId
    : item.new_parent_node_id;
}
