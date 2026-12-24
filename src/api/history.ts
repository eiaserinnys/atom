import { isUuid } from "../shared/uuid.js";
import type { FastifyInstance } from "fastify";
import type { DatabaseAdapter } from "../db/adapter.js";
import { createHistoryQueue, historyDays } from "../services/history/writer.js";
import { isReadRoute } from "./route-access.js";

const loginRoutes = new Set([
  "/api/auth/password-login", "/api/auth/service-login",
  "/api/auth/google/callback", "/api/auth/slack/callback",
  "/api/auth/oidc/callback",
]);

export function registerHistory(app: FastifyInstance, db: DatabaseAdapter) {
  const days = historyDays();
  if (days === undefined) return undefined;
  const queue = createHistoryQueue(db, days, error => app.log.error(error, "History write failed"));
  app.addHook("onResponse", async (req, reply) => {
    const action = req.routeOptions.url;
    if (!action || action.includes("*")) return;
    const denied = [401, 403, 429].includes(reply.statusCode) ||
      (reply.statusCode === 404 && req.mutationCaller?.accessScope === "branches") ||
      (loginRoutes.has(action) && String(reply.getHeader("location") ?? "").includes("auth_error="));
    const kind = denied ? "refused" : loginRoutes.has(action) && req.mutationCaller ? "sign_in"
      : isReadRoute(req.method, action) && reply.statusCode < 400 ? "read" : undefined;
    if (!kind) return;
    const params = req.params as Record<string, unknown> | undefined;
    const query = req.query as Record<string, unknown> | undefined;
    const body = req.body as Record<string, unknown> | undefined;
    const node = params?.nodeId ?? query?.node_id ?? query?.parent_node_id ?? query?.rootNodeId ?? query?.root_node_id
      ?? body?.root_node_id ?? body?.parent_node_id;
    const card = params?.cardId ?? (action === "/cards/:id" ? params?.id : undefined);
    queue.enqueue({
      kind, action: req.method + " " + action, result: denied ? "denied" : "ok",
      caller: req.adminKey ? { subject: "admin_key", ...req.adminKey } : req.mutationCaller, nodeId: isUuid(node) ? node : undefined,
      cardId: isUuid(card) ? card : undefined,
    }, [params, query, body]);
  });
  app.addHook("onClose", async () => {
    await queue.close().catch(error => app.log.error(error, "History shutdown flush failed"));
  });
  return queue;
}
