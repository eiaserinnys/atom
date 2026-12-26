import type { BranchCaller } from "../../services/access/branch-access.js";
import { projectNodeAccess } from "./node-access-payload.js";
import type { FastifyInstance } from "fastify";
import { eventBus } from "../../events/eventBus.js";
import type { AtomEvent } from "../../events/eventBus.js";
import { resolveAllowedCorsOrigin } from "../page_access.js";
import { decodeJwt } from "jose";
import { getDb } from "../../db/client.js";
import { findUserById } from "../../db/queries/users.js";
import { selectCardById } from "../../db/queries/cards.js";
import type { Queryable } from "../../db/queryable.js";
import { readDatabase } from "../../services/access/read-database.js";
import { getNode } from "../../services/tree.service.js";
import { extractAuthToken } from "./auth_helpers.js";

// SSE comment lines keep idle connections alive through proxies and client read timeouts.
const KEEPALIVE_INTERVAL_MS = 30_000;

const userConnections = new Map<string, Set<() => void>>();

export function closeUserEventConnections(userId: string): void {
  for (const close of userConnections.get(userId) ?? []) close();
}

export function closePermissionEventConnections(userId?: string): void {
  if (userId) closeUserEventConnections(userId);
  else for (const id of userConnections.keys()) closeUserEventConnections(id);
}

async function visibleNodes(db: Queryable): Promise<Set<string>> {
  const { rows } = await db.query<{ id: string }>("SELECT id FROM tree_nodes");
  return new Set(rows.map(row => row.id));
}

async function scopedPatch(event: Exclude<AtomEvent, { type: "batch:completed" }>, db: Queryable, visible: ReadonlySet<string>) {
  switch (event.type) {
    case "card:deleted":
    case "node:deleted":
      return null; // Removals come from the difference between visibility sets.
    case "card:updated": {
      const data = await selectCardById(db, event.cardId);
      return data && { ...event, data };
    }
    default: {
      const node = await getNode(event.nodeId, db);
      if (!node) return null;
      if (event.type === "node:updated") return { ...event, node };
      if (event.type === "node:moved") {
        const affectedNodes = await Promise.all(event.affectedNodes.map(item => getNode(item.id, db)));
        return { ...event, node, newParentNodeId: node.parent_node_id,
          oldParentNodeId: event.oldParentNodeId && visible.has(event.oldParentNodeId) ? event.oldParentNodeId : null,
          affectedNodes: affectedNodes.filter(item => item !== null) };
      }
      if (event.type === "card:created") {
        return { ...event, node, parentNodeId: node.parent_node_id, data: node.card };
      }
      return { ...event, node, parentNodeId: node.parent_node_id };
    }
  }
}

function viewerPatch(patch: Exclude<AtomEvent, { type: "batch:completed" }>) {
  if (patch.type === "node:moved") {
    return {
      ...patch,
      node: projectNodeAccess(patch.node, false),
      affectedNodes: patch.affectedNodes.map((node) => projectNodeAccess(node, false)),
    };
  }
  return "node" in patch ? { ...patch, node: projectNodeAccess(patch.node, false) } : patch;
}

export async function projectEvent(event: AtomEvent, caller: BranchCaller, visible: Set<string> | undefined,
  write: (event: object) => void): Promise<Set<string> | undefined> {
  if (caller.accessScope === "branches") {
    const db = readDatabase(getDb(), caller);
    const next = await visibleNodes(db);
    const patches = event.type === "batch:completed" ? event.patches : [event];
    // A whole-tree stream needs a baseline only when its scope narrows.
    // Include placements deleted by the triggering event.
    if (!visible) {
      visible = await visibleNodes(getDb());
      for (const patch of patches) {
        if (patch.type === "node:deleted") visible.add(patch.nodeId);
        if (patch.type === "card:deleted") {
          for (const nodeId of patch.nodeIds) visible.add(nodeId);
        }
      }
    }
    for (const nodeId of visible) {
      if (!next.has(nodeId)) write({ type: "node:deleted", nodeId });
    }
    visible = next;
    for (const patch of patches) {
      const scoped = await scopedPatch(patch, db, next);
      if (scoped) write(scoped);
    }
    return visible;
  }
  if (!caller.canWrite) {
    write(event.type === "batch:completed"
      ? { ...event, patches: event.patches.map(viewerPatch) }
      : viewerPatch(event));
    return undefined;
  }
  write(event);
  return undefined;
}

export async function eventsRoutes(app: FastifyInstance): Promise<void> {
  // GET /events — SSE endpoint for real-time atom events
  app.get("/events", async (req, reply) => {
    // The global auth middleware has already verified this token and user.
    const userId = req.jwtUser?.id;
    const authenticatedUserId = userId && userId !== "bypass" ? userId : undefined;
    const token = authenticatedUserId ? extractAuthToken(req) : undefined;
    const expiresAt = token ? decodeJwt(token).exp : undefined;
    const frontendUrl = process.env["FRONTEND_URL"];
    const searchMotionPageUrl = process.env["SEARCH_MOTION_PAGE_URL"];
    const allowedOrigin = resolveAllowedCorsOrigin(req, frontendUrl, searchMotionPageUrl);
    reply.raw.setHeader("Content-Type", "text/event-stream");
    reply.raw.setHeader("Cache-Control", "no-cache");
    reply.raw.setHeader("Connection", "keep-alive");
    if (allowedOrigin) {
      reply.raw.setHeader("Access-Control-Allow-Origin", allowedOrigin);
      reply.raw.setHeader("Access-Control-Allow-Credentials", "true");
    }
    let visible = req.branchCaller ? await visibleNodes(readDatabase(getDb(), req.branchCaller)) : undefined;
    reply.raw.flushHeaders();

    // Keep connection open — Fastify will not auto-end the response
    await new Promise<void>((resolve) => {
      let closed = false;
      let pending = Promise.resolve();
      const keepalive = setInterval(() => {
        if (closed) return;
        reply.raw.write(": keepalive\n\n");
      }, KEEPALIVE_INTERVAL_MS);
      const close = () => {
        if (closed) return;
        closed = true;
        clearInterval(keepalive);
        eventBus.off("atom:event", listener);
        req.raw.off("close", close);
        if (authenticatedUserId) {
          const connections = userConnections.get(authenticatedUserId)!;
          connections.delete(close);
          if (connections.size === 0) userConnections.delete(authenticatedUserId);
        }
        reply.raw.end();
        resolve();
      };

      const write = (event: object) => {
        if (!closed) reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
      };
      const send = async (event: AtomEvent) => {
        if (closed) return;
        if (authenticatedUserId) {
          const user = await findUserById(getDb(), authenticatedUserId);
          if (closed) return;
          if (!user?.is_active || (expiresAt !== undefined && Date.now() >= expiresAt * 1000)) {
            close();
            return;
          }
          visible = await projectEvent(event, { subject: "user", id: user.id,
            accessScope: user.role === "admin" ? "all" : user.access_scope ?? "all", canWrite: user.role !== "viewer" }, visible, write);
          return;
        }
        write(event);
      };
      const listener = (event: AtomEvent) => {
        // Preserve event order while each authenticated delivery checks storage.
        pending = pending.then(() => send(event)).catch((err) => {
          req.log.error({ err }, "SSE authorization check failed");
          close();
        });
      };

      if (authenticatedUserId) {
        const connections = userConnections.get(authenticatedUserId) ?? new Set();
        connections.add(close);
        userConnections.set(authenticatedUserId, connections);
      }
      eventBus.on("atom:event", listener);
      req.raw.on("close", close);
    });
  });
}
