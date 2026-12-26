import { recordRevision } from "./history/card-revisions.js";
import type { BranchCaller } from "./access/branch-access.js";
import { requireMoveWrite, requireNodeWrite, requireVisibleParent } from "./access/write-access.js";
import { selectNodeById } from "../db/queries/tree.js";
import type { Queryable } from "../db/queryable.js";
import { rekeyEvenly } from "../shared/lexorank.js";
import type {
  AtomPatchEvent,
  BatchChildOrderItem,
  BatchOpResult,
  TreeNode,
} from "../shared/types.js";
import { selectChildrenWithCards, toTreeNodeWithCard } from "./tree-node-payload.js";
import { nodeNotFound } from "./service-errors.js";
import { resolveWriteParentNodeId } from "./tree-parent.js";

interface ProcessBatchChildOrdersContext {
  db: Queryable;
  childOrders: BatchChildOrderItem[];
  result: BatchOpResult;
  patches: AtomPatchEvent[];
  actor: string | null;
  caller?: BranchCaller;
}

export async function processBatchChildOrders({
  db,
  childOrders,
  result,
  patches,
  actor,
  caller,
}: ProcessBatchChildOrdersContext): Promise<void> {
  for (const childOrder of childOrders) {
    await applyChildOrder(db, childOrder, result, patches, actor, caller);
  }
}

async function applyChildOrder(
  db: Queryable,
  childOrder: BatchChildOrderItem,
  result: BatchOpResult,
  patches: AtomPatchEvent[],
  actor: string | null,
  caller?: BranchCaller,
): Promise<void> {
  await requireVisibleParent(db, caller, childOrder.parent_node_id);
  for (const id of childOrder.order) await requireNodeWrite(db, caller, id);
  const oldNodes = await selectOrderedNodes(db, childOrder);
  const parentNodeId = await resolveWriteParentNodeId(db, childOrder.parent_node_id);
  await requireNodeWrite(db, caller, parentNodeId);
  for (const oldNode of oldNodes.values()) {
    if (oldNode.parent_node_id !== parentNodeId) await requireMoveWrite(db, caller, oldNode, parentNodeId);
  }
  const keys = rekeyEvenly(childOrder.order.length);

  for (let i = 0; i < childOrder.order.length; i++) {
    const nodeId = childOrder.order[i];
    await recordRevision(db, { kind: "move", nodeId, parent: parentNodeId }, caller);
    await updateOrderedNode(db, parentNodeId, keys[i], nodeId);

    const movedNode = await selectNodeById(db, nodeId);
    if (!movedNode) {
      throw await nodeNotFound(nodeId, "child_orders: node", db);
    }

    patches.push({
      type: "node:moved",
      nodeId,
      oldParentNodeId: oldNodes.get(nodeId)?.parent_node_id ?? null,
      newParentNodeId: parentNodeId,
      node: await toTreeNodeWithCard(db, movedNode),
      affectedNodes: await selectChildrenWithCards(db, parentNodeId),
      actor,
    });
  }

  result.child_ordered.push(parentNodeId);
}

async function selectOrderedNodes(
  db: Queryable,
  childOrder: BatchChildOrderItem
): Promise<Map<string, TreeNode>> {
  const oldNodes = new Map<string, TreeNode>();
  for (const nodeId of childOrder.order) {
    const oldNode = await selectNodeById(db, nodeId);
    if (!oldNode) {
      throw await nodeNotFound(nodeId, "child_orders: node", db);
    }
    oldNodes.set(nodeId, oldNode);
  }
  return oldNodes;
}

async function updateOrderedNode(
  db: Queryable,
  parentNodeId: string | null,
  positionKey: string,
  nodeId: string
): Promise<void> {
  const updateResult = await db.query(
    `UPDATE tree_nodes SET parent_node_id = $1, position = $2
     WHERE id = $3 RETURNING *`,
    [parentNodeId, positionKey, nodeId]
  );
  if (updateResult.rows.length === 0) {
    throw await nodeNotFound(nodeId, "child_orders: node", db);
  }
}
