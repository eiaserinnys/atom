import { withNodeAccess } from "./node-access-payload.js";
import { withMoveRequestHint } from "../../services/move-request.service.js";
import { writableCardIds } from "../../services/access/branch-access.js";
import { getDb } from "../../db/client.js";
import { readDatabase } from "../../services/access/read-database.js";
import type { FastifyInstance, FastifyRequest } from "fastify";
import {
  getNode,
  listChildren,
  compileSubtree,
  compileSubtreeSections,
  findCompileSubtree,
  getCompileCardContents,
  createSymlink,
  deleteNode,
  previewNodeDeletion,
  moveNode,
  updateNodeProperties,
  getTreeOutline,
  type CompileSectionsResult,
} from "../../services/tree.service.js";
import { parseCompileLimit } from "./compile-limit.js";
import { createTreeOutlineHandler } from "./tree-outline.js";
import { nodeNotFound } from "../../services/service-errors.js";
import { registerServiceErrors } from "../service-errors-http.js";

function parseDepthQuery(depthStr: string | undefined): number {
  if (depthStr === "Infinity") return Infinity;
  const parsed = depthStr === undefined ? NaN : parseInt(depthStr, 10);
  return isNaN(parsed) ? 3 : parsed;
}

async function withSectionAccess(result: CompileSectionsResult, req: FastifyRequest): Promise<CompileSectionsResult> {
  if (!req.branchCaller && req.jwtUser?.role !== "viewer") return result;
  const ids = [...new Set(result.sections.map((section) => section.card_id))];
  const editable = req.branchCaller ? await writableCardIds(getDb(), req.branchCaller, ids) : new Set<string>();
  return { ...result, sections: result.sections.map((section) => ({ ...section, access_level: editable.has(section.card_id) ? "write" : "read" })) };
}

export async function treeRoutes(app: FastifyInstance): Promise<void> {
  registerServiceErrors(app);

  // GET /tree  — root nodes (parent_node_id = null)
  // depth query param is accepted for forward compatibility but currently returns
  // the flat root list (not a compiled tree). Depth-based tree compilation is
  // performed per-node via GET /tree/:nodeId/compile.
  app.get("/tree", async (req, reply) => {
    const roots = await listChildren(null, readDatabase(getDb(), req.branchCaller));
    return roots.map((node) => withNodeAccess(node, req));
  });

  // GET /tree/outline — body-free structural outline (same handler as
  // GET /api/tree/outline). Static segment, so it wins over /tree/:nodeId.
  app.get("/tree/outline", createTreeOutlineHandler({ getTreeOutline }));

  // POST /tree/compile/contents — fetch card bodies for a visible section batch.
  app.post("/tree/compile/contents", async (req, reply) => {
    const body = req.body as Record<string, unknown> | null ?? {};
    const cardIds = body["card_ids"];
    if (!Array.isArray(cardIds) || cardIds.length < 1 || cardIds.length > 200 ||
      !cardIds.every((cardId) => typeof cardId === "string")) {
      return reply.code(400).send({ error: "card_ids must be an array of 1–200 strings" });
    }
    return getCompileCardContents(cardIds, readDatabase(getDb(), req.branchCaller));
  });

  // GET /tree/:nodeId
  app.get<{ Params: { nodeId: string } }>(
    "/tree/:nodeId",
    async (req, reply) => {
      const node = await getNode(req.params.nodeId, readDatabase(getDb(), req.branchCaller));
      if (!node) throw await nodeNotFound(req.params.nodeId, "Node", readDatabase(getDb(), req.branchCaller));
      return withNodeAccess(node, req);
    }
  );

  // GET /tree/:nodeId/children
  app.get<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/children",
    async (req, reply) => {
      const children = await listChildren(req.params.nodeId, readDatabase(getDb(), req.branchCaller));
      return children.map((node) => withNodeAccess(node, req));
    }
  );

  // GET /tree/:nodeId/compile
  app.get<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/compile",
    async (req, reply) => {
      const qs = req.query as Record<string, string>;
      const depth = parseDepthQuery(qs["depth"]);
      // 트리스테이트 보존 (260508): include_ids 미전달 → undefined (디폴트 동작)
      const includeIds: boolean | undefined =
        qs["include_ids"] === undefined ? undefined : qs["include_ids"] === "true";
      const titlesOnly = qs["titles_only"] === "true";
      const numbering = qs["numbering"] === "true";
      const maxCharsRaw = qs["max_chars"] !== undefined ? parseInt(qs["max_chars"]) : undefined;
      const maxChars = maxCharsRaw !== undefined && !isNaN(maxCharsRaw) ? maxCharsRaw : undefined;
      const excludeNodesRaw = qs["exclude_nodes"];
      const excludeNodes = excludeNodesRaw
        ? new Set(excludeNodesRaw.split(",").map((s) => s.trim()))
        : undefined;
      const parsedLimit = parseCompileLimit(qs["limit"]);
      if (!parsedLimit.ok) {
        return reply.code(400).send({ error: parsedLimit.error });
      }
      const result = await compileSubtree(req.params.nodeId, depth, {
        includeIds,
        titlesOnly: titlesOnly || undefined,
        numbering: numbering || undefined,
        maxChars: maxChars,
        excludeNodes: excludeNodes,
        limit: parsedLimit.value,
      }, undefined, undefined, false, readDatabase(getDb(), req.branchCaller));
      return { markdown: result.markdown };
    }
  );

  // POST /tree/:nodeId/compile — compile with credentials (for unfurl)
  app.post<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/compile",
    async (req, reply) => {
      const body = req.body as Record<string, unknown> | null ?? {};
      const depth = body["depth"] === null
        ? Infinity
        : typeof body["depth"] === "number" ? body["depth"] : 3;
      const resolveRefs = (body["resolveRefs"] as "cached" | "fresh" | undefined) ?? undefined;
      const credentials = (body["credentials"] as Record<string, Record<string, string>> | undefined) ?? undefined;
      const result = await compileSubtree(
        req.params.nodeId,
        depth,
        {},
        resolveRefs,
        credentials,
        !req.branchCaller && (req.jwtUser?.role === "admin" || req.jwtUser?.role === "editor"),
        readDatabase(getDb(), req.branchCaller)
      );
      return result;
    }
  );

  // GET /tree/:nodeId/compile/sections — numbered compile sections for the dashboard.
  app.get<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/compile/sections",
    async (req, reply) => {
      const qs = req.query as Record<string, string | undefined>;
      const depth = parseDepthQuery(qs["depth"]);
      const headChars = parseHeadChars(qs["head_chars"]);
      if (headChars === null) {
        return reply.code(400).send({ error: "head_chars must be an integer between 0 and 200000" });
      }
      const result = await compileSubtreeSections(
        req.params.nodeId,
        depth,
        headChars,
        { numbering: true, includeIds: true },
        undefined, undefined, false, readDatabase(getDb(), req.branchCaller)
      );
      return withSectionAccess(result, req);
    }
  );

  // POST /tree/:nodeId/compile/sections — sections with the existing unfurl compile options.
  app.post<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/compile/sections",
    async (req, reply) => {
      const body = req.body as Record<string, unknown> | null ?? {};
      const headChars = parseHeadChars(body["head_chars"]);
      if (headChars === null) {
        return reply.code(400).send({ error: "head_chars must be an integer between 0 and 200000" });
      }
      const depth = body["depth"] === null
        ? Infinity
        : typeof body["depth"] === "number" ? body["depth"] : 3;
      const resolveRefs = (body["resolveRefs"] as "cached" | "fresh" | undefined) ?? undefined;
      const credentials = (body["credentials"] as Record<string, Record<string, string>> | undefined) ?? undefined;
      const result = await compileSubtreeSections(
        req.params.nodeId,
        depth,
        headChars,
        {},
        resolveRefs,
        credentials,
        !req.branchCaller && (req.jwtUser?.role === "admin" || req.jwtUser?.role === "editor"),
        readDatabase(getDb(), req.branchCaller)
      );
      return withSectionAccess(result, req);
    }
  );

  // GET /tree/:nodeId/compile/find — count non-overlapping, case-insensitive matches by section.
  app.get<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/compile/find",
    async (req, reply) => {
      const qs = req.query as Record<string, string | undefined>;
      const rawQuery = qs["q"];
      const query = typeof rawQuery === "string" ? rawQuery.trim() : "";
      if (query.length < 1 || query.length > 200) {
        return reply.code(400).send({ error: "q must contain 1–200 characters" });
      }
      const depth = parseDepthQuery(qs["depth"]);
      return findCompileSubtree(req.params.nodeId, depth, query, readDatabase(getDb(), req.branchCaller));
    }
  );

  // POST /tree/symlink
  app.post("/tree/symlink", async (req, reply) => {
    const body = req.body as Record<string, unknown>;
    const node = await createSymlink(
      body["card_id"] as string,
      (body["parent_node_id"] as string | null) ?? null,
      body["position"] as number | undefined,
      req.mutationCaller,
    );
    return reply.code(201).send(node);
  });

  // PUT /tree/:nodeId/move
  // Cycle B: parent_node_id omission = keep current parent (NOT root).
  // before/after/to for relative positioning.
  app.put<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/move",
    async (req, reply) => {
      const body = req.body as Record<string, unknown>;
      // Cycle B f995e015 fix: distinguish "key absent" (keep current) from "key = null" (root).
      const parentNodeId: string | null | undefined =
        "parent_node_id" in body
          ? (body["parent_node_id"] as string | null)
          : undefined;
      const { node: moved, warnings } = await moveNode(req.params.nodeId, {
        parent_node_id: parentNodeId,
        position: body["position"] as number | undefined,
        before: body["before"] as string | undefined,
        after: body["after"] as string | undefined,
        to: body["to"] as "start" | "end" | undefined,
      }, req.mutationCaller).catch(async (error) => {
        throw await withMoveRequestHint(error, req.params.nodeId, req.mutationCaller);
      });
      if (!moved) throw await nodeNotFound(req.params.nodeId);
      if (warnings.length > 0) return { ...moved, _warnings: warnings };
      return moved;
    }
  );

  // PATCH /tree/:nodeId — 노드 속성 업데이트 (journal_limit 등)
  app.patch<{ Params: { nodeId: string } }>(
    "/tree/:nodeId",
    async (req, reply) => {
      const body = req.body as Record<string, unknown>;
      const props: { journal_limit?: number | null } = {};
      if ("journal_limit" in body) {
        const jl = body["journal_limit"];
        if (jl === null || (typeof jl === "number" && Number.isInteger(jl) && jl >= 0)) {
          props.journal_limit = jl as number | null;
        } else {
          return reply.code(400).send({ error: "journal_limit must be a non-negative integer or null" });
        }
      }
      const node = await updateNodeProperties(req.params.nodeId, props, req.mutationCaller);
      if (!node) throw await nodeNotFound(req.params.nodeId);
      return node;
    }
  );

  // GET /tree/:nodeId/delete-preview — what DELETE /tree/:nodeId would remove
  app.get<{ Params: { nodeId: string } }>(
    "/tree/:nodeId/delete-preview",
    async (req) => {
      const preview = await previewNodeDeletion(req.params.nodeId, getDb(), req.branchCaller);
      if (!preview) throw await nodeNotFound(req.params.nodeId, "Node", readDatabase(getDb(), req.branchCaller));
      return {
        target: preview.target,
        deleted_node_count: preview.deletedNodeCount,
        deleted_card_count: preview.deletedCardIds.length,
        deleted_card_ids: preview.deletedCardIds,
        deleted_link_count: preview.deletedLinkCount,
        ...(preview.writeBlocked && { write_blocked: true }),
      };
    }
  );

  // DELETE /tree/:nodeId
  app.delete<{ Params: { nodeId: string } }>(
    "/tree/:nodeId",
    async (req, reply) => {
      if (!(await deleteNode(req.params.nodeId, req.mutationCaller))) throw await nodeNotFound(req.params.nodeId);
      return reply.code(204).send();
    }
  );
}

function parseHeadChars(value: unknown): number | null {
  if (value === undefined) return 0;
  if (typeof value !== "string" && typeof value !== "number") return null;
  if (typeof value === "string" && value.trim() === "") return null;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed >= 0 && parsed <= 200000 ? parsed : null;
}
