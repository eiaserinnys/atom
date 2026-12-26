import { withNodeAccess } from "./node-access-payload.js";
import { getDb } from "../../db/client.js";
import { readDatabase } from "../../services/access/read-database.js";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { createCard, updateCard, checkCard } from "../../services/card.service.js";
import { listChildren, compileSubtree, getTreeOutline } from "../../services/tree.service.js";
import { agentKeyPreHandler, requireAgentWriteScope } from "../agent-key-auth.js";
import { parseCompileLimit } from "./compile-limit.js";
import { createTreeOutlineHandler } from "./tree-outline.js";
import { parseCreateCardBody, parseUpdateCardBody } from "./card-body.js";
import { cardNotFound, versionConflictMessage } from "../../services/service-errors.js";
import { registerServiceErrors, validateRequestIds } from "../service-errors-http.js";

interface AgentCompileHandlerDeps {
  compileSubtree: typeof compileSubtree;
}

export function createAgentCompileHandler(deps: AgentCompileHandlerDeps) {
  return async (
    req: FastifyRequest<{ Params: { nodeId: string } }>,
    reply: FastifyReply
  ) => {
    const qs = req.query as Record<string, string>;
    const parsedLimit = parseCompileLimit(qs["limit"]);
    if (!parsedLimit.ok) {
      return reply.code(400).send({ error: parsedLimit.error });
    }

    const depth = qs["depth"] !== undefined ? parseInt(qs["depth"]) : 2;
    const titlesOnly = qs["titles_only"] === "true";
    const includeIds: boolean | undefined =
      qs["include_ids"] === undefined ? undefined : qs["include_ids"] === "true";
    const maxCharsRaw = qs["max_chars"] !== undefined ? parseInt(qs["max_chars"]) : undefined;
    const maxChars = maxCharsRaw !== undefined && !isNaN(maxCharsRaw) ? maxCharsRaw : undefined;
    const options = {
      titlesOnly,
      includeIds,
      maxChars,
      limit: parsedLimit.value,
    };
    const result = req.branchCaller
      ? await deps.compileSubtree(req.params.nodeId, depth, options, undefined, undefined, false, readDatabase(getDb(), req.branchCaller))
      : await deps.compileSubtree(req.params.nodeId, depth, options);
    return { markdown: result.markdown };
  };
}

export async function cardApiRoutes(app: FastifyInstance): Promise<void> {
  registerServiceErrors(app);

  // POST /api/cards — create a card (agent key auth)
  app.post(
    "/api/cards",
    { preHandler: [agentKeyPreHandler, requireAgentWriteScope, validateRequestIds] },
    async (req, reply) => {
      const { card, node_id } = await createCard(req.agentId ?? null, parseCreateCardBody(req.body), req.mutationCaller);
      return reply.code(201).send({ ...card, node_id });
    }
  );

  app.post<{ Params: { cardId: string } }>("/api/cards/:cardId/check",
    { preHandler: [agentKeyPreHandler, requireAgentWriteScope, validateRequestIds] },
    async req => checkCard(req.params.cardId, req.body, req.mutationCaller, req.agentId));

  // PATCH /api/cards/:cardId — update a card (agent key auth)
  app.patch<{ Params: { cardId: string } }>(
    "/api/cards/:cardId",
    { preHandler: [agentKeyPreHandler, requireAgentWriteScope, validateRequestIds] },
    async (req, reply) => {
      const { input, expectedVersion } = parseUpdateCardBody(req.body);
      const result = await updateCard(req.agentId ?? null, req.params.cardId, input, expectedVersion, req.mutationCaller);
      if (!result) throw await cardNotFound(req.params.cardId);
      if ("conflict" in result && result.conflict) {
        return reply.code(409).send({
          error: "VERSION_CONFLICT",
          code: "VERSION_CONFLICT",
          current_version: result.actualVersion,
          message: versionConflictMessage(req.params.cardId, expectedVersion, result.actualVersion),
        });
      }
      return result.card;
    }
  );

  // GET /api/tree — list root nodes (agent key auth)
  app.get(
    "/api/tree",
    { preHandler: [agentKeyPreHandler, validateRequestIds] },
    async (req, _reply) => {
      const roots = await listChildren(null, readDatabase(getDb(), req.branchCaller));
      return roots.map((node) => withNodeAccess(node, req));
    }
  );

  // GET /api/tree/outline — body-free structural outline (agent key auth)
  app.get(
    "/api/tree/outline",
    { preHandler: [agentKeyPreHandler, validateRequestIds] },
    createTreeOutlineHandler({ getTreeOutline })
  );

  // GET /api/tree/:nodeId/children — list children of a node (agent key auth)
  app.get<{ Params: { nodeId: string } }>(
    "/api/tree/:nodeId/children",
    { preHandler: [agentKeyPreHandler, validateRequestIds] },
    async (req, reply) => {
      const children = await listChildren(req.params.nodeId, readDatabase(getDb(), req.branchCaller));
      return children.map((node) => withNodeAccess(node, req));
    }
  );

  // GET /api/tree/:nodeId/compile — compile subtree (agent key auth, query params)
  app.get<{ Params: { nodeId: string } }>(
    "/api/tree/:nodeId/compile",
    { preHandler: [agentKeyPreHandler, validateRequestIds] },
    createAgentCompileHandler({ compileSubtree })
  );

}
