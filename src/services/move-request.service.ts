import { recordRevision } from "./history/card-revisions.js";
import { recordChange } from "./history/writer.js";
import { randomUUID } from "node:crypto";
import { selectCardById } from "../db/queries/cards.js";
import { getDb } from "../db/client.js";
import { insertMoveRequest, resolveMoveRequest, selectMoveRequest, selectMoveRequests } from "../db/queries/move-requests.js";
import { assertTreeParent, getNodeBreadcrumbs, moveNode, selectNodeById, TreeCycleError } from "../db/queries/tree.js";
import { lockTreeStructure } from "../db/queries/tree-lock.js";
import type { Queryable } from "../db/queryable.js";
import { nodeAccessLevel, type BranchCaller } from "./access/branch-access.js";
import { readDatabase } from "./access/read-database.js";
import { requireVisibleParent } from "./access/write-access.js";
import { ConflictError, InvalidInputError, NotFoundError, ServiceError } from "./service-errors.js";
import { isUuid } from "../shared/uuid.js";
import { emitNodeMoved } from "./tree.service.js";
import { resolvePositionKey } from "./tree-position.service.js";

async function snapshotOwnedBranch(db: Queryable, nodeId: string, caller: BranchCaller) {
  const creatorColumn = caller.subject === "user" ? "created_by_user_id" : "created_by_key_id";
  const { rows } = await db.query<{
    id: string;
    card_id: string;
    parent_node_id: string | null;
    creator_id: string | null;
  }>(
    `WITH RECURSIVE branch AS (
       SELECT id, card_id, parent_node_id FROM tree_nodes WHERE id = $1
       UNION ALL
       SELECT n.id, n.card_id, n.parent_node_id FROM tree_nodes n
       JOIN branch b ON n.parent_node_id = b.id
     )
     SELECT b.id, b.card_id, b.parent_node_id, c.${creatorColumn} AS creator_id
     FROM branch b JOIN cards c ON c.id = b.card_id
     ORDER BY b.id`,
    [nodeId],
  );
  if (rows.length === 0 || rows.some((row) => row.creator_id !== caller.id)) {
    throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Only the creator of every card in the branch can request a move");
  }
  return JSON.stringify(rows.map(({ id, card_id, parent_node_id }) => [id, card_id, parent_node_id]));
}

export async function requestNodeMove(nodeId: string, destinationNodeId: string, caller: BranchCaller) {
  if (!isUuid(nodeId) || !isUuid(destinationNodeId)) {
    throw new InvalidInputError("The source and destination must be node IDs", "INVALID_ID");
  }
  return getDb().transaction(async (db) => {
    await lockTreeStructure(db);
    await requireVisibleParent(db, caller, nodeId);
    await requireVisibleParent(db, caller, destinationNodeId);
    const source = await selectNodeById(db, nodeId);
    const destination = await selectNodeById(db, destinationNodeId);
    if (!source || source.is_symlink) throw new NotFoundError("NODE_NOT_FOUND", "Card home not found");
    if (!destination || destination.is_symlink) {
      throw new NotFoundError("PARENT_NOT_FOUND", "Destination card home not found");
    }
    if (source.parent_node_id === destinationNodeId) {
      throw new InvalidInputError("The card is already under that destination");
    }
    await assertTreeParent(db, nodeId, destinationNodeId);
    const branchSnapshot = await snapshotOwnedBranch(db, nodeId, caller);
    const inserted = await insertMoveRequest(db, {
      id: randomUUID(),
      node_id: nodeId,
      destination_node_id: destinationNodeId,
      requester_kind: caller.subject,
      requester_id: caller.id,
      branch_snapshot: branchSnapshot,
      created_at: new Date().toISOString(),
    });
    if (!inserted) throw new ConflictError("This card already has a pending move request");
    const { branch_snapshot, ...request } = inserted;
    return request;
  });
}

export async function decideMoveRequest(
  id: string,
  decision: "approved" | "rejected" | "cancelled",
  caller: BranchCaller,
) {
  if (decision !== "cancelled" && (caller.subject !== "user" || caller.keyId)) {
    throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Only signed-in people can decide move requests");
  }
  const database = getDb();
  const { result, moved, previousParent } = await database.transaction(async (db) => {
    await lockTreeStructure(db);
    const request = await selectMoveRequest(db, id);
    if (!request) throw new NotFoundError("NODE_NOT_FOUND", "Move request not found");
    const isRequester = request.requester_kind === caller.subject && request.requester_id === caller.id;
    if (decision === "cancelled" && !isRequester) {
      throw new NotFoundError("NODE_NOT_FOUND", "Move request not found");
    }
    if (decision === "approved" && isRequester) {
      throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Another person must approve this move request");
    }
    let reason: string | null = null;
    if (decision !== "cancelled") {
      // Hold permission changes until the destination check and move commit together.
      if (database.dbType === "postgres") {
        await db.query("LOCK TABLE users, group_members, branch_grants IN SHARE MODE");
      }
      const { rows } = await db.query<{ access_scope: BranchCaller["accessScope"]; role: string }>(
        "SELECT access_scope, role FROM users WHERE id = $1 AND is_active",
        [caller.id],
      );
      if (!rows[0] || rows[0].role === "viewer") throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "An active user is required");
      const currentCaller = { ...caller, accessScope: rows[0].role === "admin" ? "all" as const : rows[0].access_scope };
      const destination = await selectNodeById(db, request.destination_node_id);
      if (destination && await nodeAccessLevel(db, currentCaller, destination.id) !== "write") {
        throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "Write access is needed at the destination");
      }
      if (!destination && !isRequester && currentCaller.accessScope !== "all") {
        throw new NotFoundError("NODE_NOT_FOUND", "Move request not found");
      }
      if (decision === "approved") {
        if (!destination || destination.is_symlink) reason = "The destination no longer exists";
        else reason = await approvalFailure(db, request, destination.id);
      }
    }
    if (decision === "approved" && request.status === "closed") {
      const { branch_snapshot, ...result } = request;
      return { result, moved: null, previousParent: null };
    }
    if (request.status !== "pending") throw new ConflictError("The move request is already resolved");
    let moved = null;
    let previousParent = null;
    if (decision === "approved" && !reason) {
      const { key } = await resolvePositionKey(db, request.destination_node_id, request.node_id, {});
      previousParent = (await selectNodeById(db, request.node_id))?.parent_node_id ?? null;
      await recordRevision(db, { kind: "move", nodeId: request.node_id, parent: request.destination_node_id }, caller);
      moved = await moveNode(db, request.node_id, request.destination_node_id, key);
    }
    const resolved = await resolveMoveRequest(db, id, reason ? "closed" : decision, caller.subject === "user" ? caller.id : null, reason);
    if (!resolved) throw new ConflictError("The move request is already resolved");
    if (moved) await recordChange(db, "approve_move_request", caller, moved.id);
    const { branch_snapshot, ...result } = resolved;
    return { result, moved, previousParent };
  });
  if (moved) await emitNodeMoved(moved, previousParent);
  return result;
}

async function approvalFailure(
  db: Queryable,
  request: NonNullable<Awaited<ReturnType<typeof selectMoveRequest>>>,
  destinationId: string,
): Promise<string | null> {
  const source = await selectNodeById(db, request.node_id);
  if (!source || source.is_symlink) return "The card home no longer exists";
  try {
    const snapshot = await snapshotOwnedBranch(db, request.node_id, {
      subject: request.requester_kind,
      id: request.requester_id,
      accessScope: "branches",
      canWrite: false,
    });
    if (snapshot !== request.branch_snapshot) return "The requested branch changed";
    await assertTreeParent(db, source.id, destinationId);
    return null;
  } catch (error) {
    if (error instanceof TreeCycleError) return "The destination is now inside the requested branch";
    if (error instanceof ServiceError && error.statusCode === 403) return "The branch creator rule no longer holds";
    throw error;
  }
}

export async function listMoveRequests(caller: BranchCaller) {
  const db = getDb();
  const { rows } = await db.query(
    `SELECT 1 FROM users WHERE access_scope = 'branches'
     UNION ALL SELECT 1 FROM agents WHERE owner_user_id IS NULL AND access_scope = 'branches' LIMIT 1`,
  );
  const visibleDb = readDatabase(db, caller);
  const requests = [];
  for (const { branch_snapshot, ...request } of await selectMoveRequests(db, caller.subject, caller.id)) {
    const canCancel = request.requester_kind === caller.subject && request.requester_id === caller.id;
    const destination = await selectNodeById(db, request.destination_node_id);
    const canDecide = !caller.keyId && caller.subject === "user" && caller.canWrite && destination !== null
      && await nodeAccessLevel(db, caller, destination.id) === "write";
    if (!canCancel && !canDecide) continue;
    const canDecidePending = canDecide && !canCancel && request.status === "pending";
    const paths = await getNodeBreadcrumbs(visibleDb, [request.node_id, request.destination_node_id]);
    const sourcePath = paths.get(request.node_id) ?? [];
    const destinationPath = paths.get(request.destination_node_id) ?? [];
    let sourceTitle = sourcePath.at(-1) ?? null;
    if (sourceTitle === null && canDecidePending) {
      // Approvers may identify the request by title without access to its source.
      const source = await selectNodeById(db, request.node_id);
      if (source) sourceTitle = (await selectCardById(db, source.card_id))?.title ?? null;
    }
    const identityQuery = request.requester_kind === "user"
      ? "SELECT email AS label FROM users WHERE id = $1"
      : "SELECT agent_id AS label FROM agents WHERE id = $1";
    const { rows: identities } = await db.query<{ label: string }>(identityQuery, [request.requester_id]);
    requests.push({
      ...request,
      node_id: sourcePath.length ? request.node_id : null,
      destination_node_id: destinationPath.length ? request.destination_node_id : null,
      requester_label: identities[0]?.label ?? null,
      source_path: sourcePath,
      source_title: sourceTitle,
      source_parent_title: sourcePath.at(-2) ?? null,
      destination_title: destinationPath.at(-1) ?? null,
      can_cancel: canCancel && request.status === "pending",
      can_decide: canDecidePending,
    });
  }
  return { enabled: rows.length > 0, requests };
}

export async function withMoveRequestHint(error: unknown, nodeId: string, caller?: BranchCaller) {
  if (!caller || !(error instanceof ServiceError) || error.code !== "WRITE_ACCESS_REQUIRED") return error;
  const db = getDb();
  if (await nodeAccessLevel(db, caller, nodeId) === "none") return error;
  const source = await selectNodeById(db, nodeId);
  if (!source || source.is_symlink) return error;
  try {
    await snapshotOwnedBranch(db, nodeId, caller);
  } catch (ownershipError) {
    if (ownershipError instanceof ServiceError) return error;
    throw ownershipError;
  }
  return new ServiceError(403, error.code, `${error.message}. You can ask to move this branch using request_node_move.`);
}
