import type { FastifyInstance, FastifyRequest } from "fastify";
import { decideMoveRequest, listMoveRequests, requestNodeMove } from "../../services/move-request.service.js";
import { InvalidInputError, ServiceError } from "../../services/service-errors.js";
import { isUuid } from "../../shared/uuid.js";
import { agentKeyPreHandler } from "../agent-key-auth.js";
import { registerServiceErrors } from "../service-errors-http.js";

function namedCaller(req: FastifyRequest) {
  if (!req.mutationCaller) throw new ServiceError(403, "WRITE_ACCESS_REQUIRED", "A named Atom person or API key is required");
  return req.mutationCaller;
}

export async function moveRequestRoutes(app: FastifyInstance) {
  registerServiceErrors(app);

  app.get("/move-requests", async (req) => {
    if (!req.mutationCaller) return { enabled: false, requests: [] };
    return listMoveRequests(namedCaller(req));
  });

  async function ask(req: FastifyRequest) {
    const { node_id, destination_node_id } = (req.body ?? {}) as Record<string, unknown>;
    if (typeof node_id !== "string" || typeof destination_node_id !== "string") {
      throw new InvalidInputError("node_id and destination_node_id are required");
    }
    return requestNodeMove(node_id, destination_node_id, namedCaller(req));
  }

  app.post("/move-requests", ask);
  app.post("/api/tree/move-requests", { preHandler: agentKeyPreHandler }, ask);
  app.post<{ Params: { id: string } }>("/api/tree/move-requests/:id/cancel", { preHandler: agentKeyPreHandler }, async (req) => {
    if (!isUuid(req.params.id)) throw new InvalidInputError("A move request ID is required");
    return decideMoveRequest(req.params.id, "cancelled", namedCaller(req));
  });

  app.post<{ Params: { id: string; action: string } }>("/move-requests/:id/:action", async (req) => {
    const { id, action } = req.params;
    if (!isUuid(id)) throw new InvalidInputError("A move request ID is required");
    const decisions = { approve: "approved", reject: "rejected", cancel: "cancelled" } as const;
    if (action !== "approve" && action !== "reject" && action !== "cancel") {
      throw new InvalidInputError("Choose approve, reject, or cancel");
    }
    return decideMoveRequest(id, decisions[action], namedCaller(req));
  });
}
