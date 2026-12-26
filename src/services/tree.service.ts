import { recordRevision } from "./history/card-revisions.js";
import { recordChange } from "./history/writer.js";
import { readDatabase } from "./access/read-database.js";
import type { BranchCaller } from "./access/branch-access.js";
import { requireBranchWrite, requireCardHome, requireMoveWrite, requireNodeSettingsWrite, requireNodeWrite, requireVisibleParent } from "./access/write-access.js";
import type { Queryable } from "../db/adapter.js";
import { getDb } from "../db/client.js";
import {
  selectNodeById,
  insertNode,
  moveNode as moveNodeQuery,
  assertTreeParent,
  updateNodeProperties as updateNodePropertiesQuery,
} from "../db/queries/tree.js";
import { selectCardById, selectCardsByIds } from "../db/queries/cards.js";
import {
  compileNode,
  compileSections as compileBfsSections,
  type CompileOptions,
  type CompileSection,
  type ResolvedRef,
} from "../shared/bfs.js";
import type { TreeNode, TreeNodeWithCard, TreeOutline, TreeOutlineNode } from "../shared/types.js";
import { selectTreeOutlineRows } from "../db/queries/tree-outline.js";
import { EXCERPT_SOURCE_CHARS, toOutlineExcerpt } from "./outline-excerpt.js";
import type { UnfurlCredentials } from "../unfurl/interface.js";
import { eventBus } from "../events/eventBus.js";
import { selectChildrenWithCards, toTreeNodeWithCard } from "./tree-node-payload.js";
import { resolvePositionKey, type MoveNodeOptions } from "./tree-position.service.js";
import {
  buildCompileUnfurls,
  createCompileUnfurlDeps,
  resolveCompileRefs,
  type CompileUnfurls,
} from "./compile-unfurl.service.js";
import { loadTreeCompileContext } from "./tree-compile-context.service.js";
import {
  deleteTreeAndOrphanCards,
  previewTreeDeletion,
  summarizeDeletedTree,
  type DeletionSummary,
} from "./node-deletion.service.js";
import { resolveParentNodeId, resolveWriteParentNodeId } from "./tree-parent.js";
import { lockTreeStructure } from "../db/queries/tree-lock.js";
import { assertCardExists, assertUuidArray } from "./service-errors.js";

export async function getNode(nodeId: string, db: Queryable = getDb()): Promise<TreeNodeWithCard | null> {
  const node = await selectNodeById(db, nodeId);
  if (!node) return null;
  const card = await selectCardById(db, node.card_id);
  if (!card) return null;
  return { ...node, card };
}

export async function listChildren(
  parentNodeId: string | null,
  db: Queryable = getDb(),
): Promise<TreeNodeWithCard[]> {

  // symlink 해석: 부모가 symlink이면 canonical node의 자식을 반환
  const effectiveParentId =
    parentNodeId === null
      ? null
      : await resolveWriteParentNodeId(db, parentNodeId, "Node");

  return selectChildrenWithCards(db, effectiveParentId);
}

export interface CompileResult {
  markdown: string;
  unfurls?: CompileUnfurls;
}

export interface CompileSectionsResult {
  sections: CompileSection[];
  total_chars: number;
  unfurls?: CompileUnfurls;
}

export interface CompileFindResult {
  matches: Array<{ index: number; count: number }>;
  total: number;
}

export async function compileSubtree(
  nodeId: string,
  depth: number = 3,
  options: CompileOptions = {},
  resolveRefsMode?: false | "cached" | "fresh",
  credentials?: Record<string, UnfurlCredentials>,
  canWriteRefs: boolean = false,
  db: Queryable = getDb(),
): Promise<CompileResult> {
  const compileContext = await loadTreeCompileContext(db, nodeId, depth);

  let resolvedRefsMap: Map<string, ResolvedRef> | undefined;
  if (resolveRefsMode !== undefined && resolveRefsMode !== false && !options.titlesOnly) {
    const emittedCardIds = new Set<string>();
    compileNode(
      nodeId,
      compileContext.getNodeCard,
      compileContext.getChildren,
      compileContext.getCard,
      depth,
      new Set(),
      1,
      {
        ...options,
        resolvedRefs: undefined,
        onCardEmitted: (cardId) => emittedCardIds.add(cardId),
      }
    );
    const emittedCards = new Map(
      Array.from(compileContext.cardCache.entries())
        .filter(([cardId]) => emittedCardIds.has(cardId))
    );
    resolvedRefsMap = await resolveCompileRefs(
      emittedCards,
      resolveRefsMode,
      credentials ?? {},
      createCompileUnfurlDeps(db),
      canWriteRefs
    );
    options = { ...options, resolvedRefs: resolvedRefsMap };
  }

  let markdown = compileNode(
    nodeId,
    compileContext.getNodeCard,
    compileContext.getChildren,
    compileContext.getCard,
    depth,
    new Set(),
    1,
    { ...options, getJournalOmission: compileContext.getJournalOmission }
  );

  markdown = truncateMarkdown(markdown, options.maxChars);

  const unfurls = buildCompileUnfurls(resolvedRefsMap);

  return { markdown, ...(unfurls ? { unfurls } : {}) };
}

/**
 * Cut at most `maxChars` characters on a line boundary and say how much was left out.
 * The first line is always kept whole, so a small limit never leaves a heading comment open.
 */
function truncateMarkdown(markdown: string, maxChars: number | undefined): string {
  if (!maxChars || maxChars <= 0 || markdown.length <= maxChars) return markdown;
  const lastNewline = markdown.lastIndexOf("\n", maxChars - 1);
  const cutAt = lastNewline > 0 ? lastNewline : markdown.indexOf("\n");
  if (cutAt < 0) return markdown;
  return `${markdown.slice(0, cutAt)}\n<!-- truncated: ${markdown.length - cutAt} chars omitted -->`;
}

export async function compileSubtreeSections(
  nodeId: string,
  depth: number = 3,
  headChars: number = 0,
  options: CompileOptions = {},
  resolveRefsMode?: false | "cached" | "fresh",
  credentials?: Record<string, UnfurlCredentials>,
  canWriteRefs: boolean = false,
  db: Queryable = getDb(),
): Promise<CompileSectionsResult> {
  const compileContext = await loadTreeCompileContext(db, nodeId, depth);
  const emittedCardIds = new Set<string>();
  const shouldResolveRefs = resolveRefsMode !== undefined && resolveRefsMode !== false;
  const baseOptions: CompileOptions = {
    ...options,
    resolvedRefs: shouldResolveRefs ? undefined : options.resolvedRefs,
    onCardEmitted: (cardId) => {
      emittedCardIds.add(cardId);
      if (!shouldResolveRefs) options.onCardEmitted?.(cardId);
    },
  };

  let sections = compileBfsSections(
    nodeId,
    compileContext.getNodeCard,
    compileContext.getChildren,
    compileContext.getCard,
    depth,
    baseOptions
  );

  let resolvedRefsMap: Map<string, ResolvedRef> | undefined;
  if (shouldResolveRefs) {
    const emittedCards = new Map(
      Array.from(compileContext.cardCache.entries())
        .filter(([cardId]) => emittedCardIds.has(cardId))
    );
    resolvedRefsMap = await resolveCompileRefs(
      emittedCards,
      resolveRefsMode,
      credentials ?? {},
      createCompileUnfurlDeps(db),
      canWriteRefs
    );
    sections = sections.map((section) => {
      if (section.cycle) return section;
      options.onCardEmitted?.(section.card_id);
      const resolved = resolvedRefsMap?.get(section.card_id);
      if (!resolved) return section;
      return {
        ...section,
        unfurl_text: resolved.ok
          ? resolved.result.text
          : `<!-- unfurl failed: ${resolved.sourceType} -->`,
      };
    });
  }

  const totalChars = sections.reduce((total, section) => total + section.chars, 0);
  const unfurls = buildCompileUnfurls(resolvedRefsMap);
  return {
    sections: selectSectionHead(sections, headChars),
    total_chars: totalChars,
    ...(unfurls ? { unfurls } : {}),
  };
}

export async function findCompileSubtree(
  nodeId: string,
  depth: number,
  query: string,
  db: Queryable = getDb(),
): Promise<CompileFindResult> {
  const compileContext = await loadTreeCompileContext(db, nodeId, depth);
  const sections = compileBfsSections(
    nodeId,
    compileContext.getNodeCard,
    compileContext.getChildren,
    compileContext.getCard,
    depth,
    { numbering: true, includeIds: true }
  );
  const normalizedQuery = query.trim().toLowerCase();
  const matches: Array<{ index: number; count: number }> = [];
  for (const section of sections) {
    const text = `${section.title}\n${section.content ?? ""}`.toLowerCase();
    let count = 0;
    let offset = 0;
    while (true) {
      const foundAt = text.indexOf(normalizedQuery, offset);
      if (foundAt < 0) break;
      count += 1;
      offset = foundAt + normalizedQuery.length;
    }
    if (count > 0) matches.push({ index: section.index, count });
  }
  return { matches, total: matches.reduce((total, match) => total + match.count, 0) };
}

export async function getCompileCardContents(cardIds: string[], db: Queryable = getDb()): Promise<{
  contents: Record<string, { version: number; content: string | null }>;
}> {
  assertUuidArray("card_ids", cardIds);
  const cards = await selectCardsByIds(db, Array.from(new Set(cardIds)));
  return {
    contents: Object.fromEntries(cards.map((card) => [card.id, {
      version: card.version,
      content: card.content,
    }])),
  };
}

function selectSectionHead(sections: CompileSection[], headChars: number): CompileSection[] {
  let includedChars = 0;
  let includedBody = false;
  let pastHead = false;

  return sections.map((section) => {
    if (section.chars === 0) return { ...section, content: null };
    if (!pastHead && includedChars + section.chars <= headChars) {
      includedChars += section.chars;
      includedBody = true;
      return section;
    }
    if (!includedBody && headChars > 0) {
      includedChars += section.chars;
      includedBody = true;
      pastHead = true;
      return section;
    }
    pastHead = true;
    const { content: _content, ...withoutContent } = section;
    return withoutContent;
  });
}

export async function createSymlink(
  card_id: string,
  parent_node_id: string | null,
  position?: number,
  caller?: BranchCaller,
): Promise<TreeNode> {
  const db = getDb();
  const node = await db.transaction(async (client) => {
    await lockTreeStructure(client);
    await requireCardHome(client, caller, card_id, false);
    await requireVisibleParent(client, caller, parent_node_id);
    await assertCardExists(client, card_id);
    const parent = await resolveWriteParentNodeId(client, parent_node_id);
    await requireNodeWrite(client, caller, parent);
    const link = await insertNode(client, card_id, parent, position, true, (ids) => requireBranchWrite(client, caller, ids));
    await recordChange(client, "create_symlink", caller, link.id);
    return link;
  });
  eventBus.emit("atom:event", {
    type: "node:created",
    nodeId: node.id,
    cardId: card_id,
    parentNodeId: node.parent_node_id,
    node: await toTreeNodeWithCard(db, node),
    actor: null,
  });
  return node;
}

export async function deleteNode(nodeId: string, caller?: BranchCaller): Promise<DeletionSummary | null> {
  const db = getDb();
  const result = await db.transaction(async (client) => {
    const deleted = await deleteTreeAndOrphanCards(client, { nodeId }, caller);
    if (deleted.deleted) await recordChange(client, "delete_node", caller, nodeId);
    return deleted;
  });
  if (!result.deleted) return null;
  eventBus.emit("atom:event", {
    type: "node:deleted",
    nodeId,
    cardId: result.rootNode?.card_id ?? "",
    parentNodeId: result.rootNode?.parent_node_id ?? null,
    actor: null,
  });
  for (const card of result.deletedCards) {
    eventBus.emit("atom:event", {
      type: "card:deleted",
      cardId: card.cardId,
      nodeIds: card.nodeIds,
      parentNodeIds: card.parentNodeIds,
      actor: null,
    });
  }
  return summarizeDeletedTree(result);
}

export interface NodeDeletionPreview extends DeletionSummary {
  target: "node" | "symlink";
}

export async function previewNodeDeletion(nodeId: string, db: Queryable = getDb(), caller?: BranchCaller): Promise<NodeDeletionPreview | null> {
  const plan = await previewTreeDeletion(db, { nodeId }, caller);
  if (!plan) return null;
  return {
    target: plan.isCanonicalTarget ? "node" : "symlink",
    ...plan.summary,
  };
}

export async function moveNode(
  nodeId: string,
  opts: MoveNodeOptions,
  caller?: BranchCaller,
): Promise<{ node: TreeNode | null; warnings: string[] }> {
  const db = getDb();
  const moved = await db.transaction(async (client) => {
    await lockTreeStructure(client);
    await requireNodeWrite(client, caller, nodeId);
    const oldNode = await selectNodeById(client, nodeId);
    if (!oldNode) return null;
    const requestedParent = opts.parent_node_id === undefined
      ? oldNode.parent_node_id
      : opts.parent_node_id;
    await requireVisibleParent(client, caller, requestedParent, opts.parent_node_id === undefined);
    const effectiveParent = await resolveWriteParentNodeId(client, requestedParent);
    await requireMoveWrite(client, caller, oldNode, effectiveParent, opts.before, opts.after);
    // Validate before position resolution, which may rekey siblings.
    await assertTreeParent(client, nodeId, effectiveParent);
    const { key, warnings } = await resolvePositionKey(client, effectiveParent, nodeId, {
      before: opts.before,
      after: opts.after,
      to: opts.to,
      position: opts.position,
    }, caller);
    await recordRevision(client, { kind: "move", nodeId, parent: effectiveParent }, caller);
    const node = await moveNodeQuery(client, nodeId, effectiveParent, key);
    if (node) await recordChange(client, "move_node", caller, nodeId);
    return { oldNode, effectiveParent, node, warnings };
  });
  if (!moved) return { node: null, warnings: [] };
  const { oldNode, node, warnings } = moved;
  if (node) await emitNodeMoved(node, oldNode.parent_node_id);

  return { node, warnings };
}

export async function emitNodeMoved(node: TreeNode, oldParentNodeId: string | null): Promise<void> {
  const db = getDb();
  eventBus.emit("atom:event", {
    type: "node:moved",
    nodeId: node.id,
    oldParentNodeId,
    newParentNodeId: node.parent_node_id,
    node: await toTreeNodeWithCard(db, node),
    affectedNodes: await selectChildrenWithCards(db, node.parent_node_id),
    actor: null,
  });
}

/**
 * Update tree-node properties (journal_limit, etc.).
 *
 * Symlink policy: symlink nodes are NOT redirected to their canonical node.
 * A symlink stores its own journal_limit which is referenced by
 * getChildrenSync (see tree.service.ts:222 equivalent in compile path)
 * when compile_subtree descends into that node. This lets the same card
 * appear under multiple parents with different per-parent limits.
 *
 * Emits `node:updated` on success. The batch_op.node_updates path calls the
 * underlying DB query directly and does NOT emit this per-node event —
 * the aggregate `batch:completed` event covers batch consumers. This is
 * consistent with other batch operations (updates/moves/deletes/symlinks).
 */
export async function updateNodeProperties(
  nodeId: string,
  props: { journal_limit?: number | null },
  caller?: BranchCaller,
): Promise<TreeNode | null> {
  // The DB layer is the canonical guard for partial-update semantics
  // (see `updateNodeProperties` in `db/queries/tree.ts`): it returns
  // `updated=false` when no provided field triggered an UPDATE. We trust
  // that flag rather than re-deriving it from `props` here, so adding a
  // new updatable column requires changes in exactly one place.
  const db = getDb();
  const { node, updated, response } = await db.transaction(async (client) => {
    await lockTreeStructure(client);
    await requireNodeSettingsWrite(client, caller, nodeId);
    const result = await updateNodePropertiesQuery(client, nodeId, props);
    const response = caller?.accessScope === "branches" && result.node
      ? await selectNodeById(readDatabase({ dbType: db.dbType, query: client.query.bind(client) }, caller), nodeId)
      : result.node;
    if (result.updated) await recordChange(client, "update_node", caller, nodeId);
    return { ...result, response };
  });
  if (node && updated) {
    eventBus.emit("atom:event", {
      type: "node:updated",
      nodeId,
      node: await toTreeNodeWithCard(db, node),
      actor: null,
    });
  }
  return response;
}

/**
 * Body-free structural outline under `nodeId` (null = virtual root), expanded
 * `depth` levels. One outline query regardless of subtree size (plus the
 * node / canonical lookup when `nodeId` is given). Returns null when `nodeId`
 * does not exist.
 *
 * `excerptChars` > 0 adds a plain-text `excerpt` of the card body, cut to
 * that many characters, to each level-1 node (direct children of `nodeId`);
 * nodes inside `children` never get one. 0 leaves card bodies unread and the
 * field absent everywhere.
 */
export async function getTreeOutline(
  nodeId: string | null,
  depth: number,
  excerptChars: number,
  db: Queryable = getDb(),
): Promise<TreeOutline | null> {
  let canonicalNodeId: string | null = null;
  if (nodeId !== null) {
    canonicalNodeId = await resolveParentNodeId(db, nodeId);
    if (canonicalNodeId === null) return null;
  }

  const rows = await selectTreeOutlineRows(
    db,
    canonicalNodeId,
    depth,
    excerptChars > 0 ? EXCERPT_SOURCE_CHARS : 0
  );
  const byId = new Map<string, TreeOutlineNode>();
  const nodes: TreeOutlineNode[] = [];
  for (const { level, node, content } of rows) {
    // The query decides which rows carry a body prefix (level 1 only).
    if (content !== undefined) {
      node.excerpt = toOutlineExcerpt(content, excerptChars);
    }
    byId.set(node.id, node);
    if (level === 1) {
      nodes.push(node);
      continue;
    }
    // Rows come ordered by level, so the parent is already mapped.
    const parent = node.parent_node_id === null ? undefined : byId.get(node.parent_node_id);
    if (!parent) {
      throw new Error(`tree outline: parent ${node.parent_node_id} of node ${node.id} missing from outline`);
    }
    parent.children.push(node);
  }

  return { node_id: nodeId, canonical_node_id: canonicalNodeId, depth, nodes };
}
