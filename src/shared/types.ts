export type CardType = "structure" | "knowledge";

export interface Card {
  last_checked_at?: string | null;
  dispute_state?: "disputed" | null;
  may_be_out_of_date?: boolean;
  id: string;
  card_type: CardType;
  title: string;
  content: string | null;
  references: string[];
  tags: string[];
  /** PostgreSQL (`pg`) returns TIMESTAMPTZ as Date; SQLite returns TEXT. */
  card_timestamp: string | Date | null;
  content_timestamp: string | null;
  source_type: string | null;
  source_ref: string | null;
  source_snapshot: string | null;
  version: number;
  updated_at: string;
  created_by: string | null;
  updated_by: string | null;
  updated_by_user_id?: string | null;
  updated_by_key_id?: string | null;
}

export interface TreeNode {
  access_level?: "read" | "write";
  placement_writable?: boolean;
  move_allowed?: boolean;
  id: string;
  card_id: string;
  parent_node_id: string | null;
  position: number;
  is_symlink: boolean;
  created_at: string;
  journal_limit: number | null;
}

export interface TreeNodeWithCard extends TreeNode {
  card: Card;
  canonical_path?: string;
}

/**
 * Body-free structural summary of one tree node (GET /api/tree/outline).
 *
 * `children` is filled only up to the requested depth; below that the
 * subtree is summarized by `child_count` (direct children) and
 * `descendant_count` (every tree_node below, unlimited depth). Symlink nodes
 * are leaves: counts are 0 and they are never expanded.
 *
 * `excerpt` is present only on level-1 nodes (direct children of the
 * requested node) and only when the request asked for one
 * (`excerpt_chars` > 0): a plain-text preview of the card body cut to that
 * many characters ("…" appended when cut), null when the card has no body.
 * Nodes inside `children` never carry it. Symlink nodes carry their target
 * card's excerpt. The full body is never part of the outline.
 */
export interface TreeOutlineNode {
  id: string;
  card_id: string;
  parent_node_id: string | null;
  position: number;
  is_symlink: boolean;
  title: string;
  card_type: CardType;
  child_count: number;
  descendant_count: number;
  excerpt?: string | null;
  children: TreeOutlineNode[];
}

export interface TreeOutline {
  /** Requested node id (null = virtual root). */
  node_id: string | null;
  /** Node whose children were listed: the canonical node when `node_id` is a symlink, null for the virtual root. */
  canonical_node_id: string | null;
  depth: number;
  nodes: TreeOutlineNode[];
}

export interface CreateCardInput {
  card_type: CardType;
  title: string;
  content?: string | null;
  parent_node_id?: string | null;
  position?: number;
  tags?: string[];
  references?: string[];
  content_timestamp?: string | null;
  source_type?: string | null;
  source_ref?: string | null;
}

export interface UpdateCardInput {
  edit_reason?: string;
  title?: string;
  content?: string | null;
  tags?: string[];
  references?: string[];
  content_timestamp?: string | null;
  source_type?: string | null;
  source_ref?: string | null;
  source_snapshot?: string | null;
}

export interface SearchFilters {
  query: string;
  limit?: number;
  root_node_id?: string;
  tags?: string[];           // @> containment: cards with ALL specified tags
  card_type?: CardType;      // exact match
  updated_after?: string;    // ISO 8601, updated_at >= this value
  updated_before?: string;   // ISO 8601, updated_at <= this value
  source_type?: string;      // exact match
  strategy?: "auto" | "strict"; // auto: relax long plain queries only after strict returns 0
}

export interface SearchResult {
  may_be_out_of_date?: boolean;
  card_id: string;
  node_id: string | null;
  title: string;
  card_type: CardType;
  is_symlink: boolean;
  snippet: string;
  node_path: string[];  // 조상 타이틀 배열 (루트 → 부모 순서). 고아 카드이면 []
  fallback?: SearchFallback;
}

export interface SearchFallback {
  kind: "relaxed_or" | "synonym";
  query: string;
}

// ---------------------------------------------------------------------------
// Batch operation types
// ---------------------------------------------------------------------------

export interface BatchCreateItem {
  /** Caller-assigned temporary ID for cross-referencing within the same batch. */
  temp_id: string;
  card_type: CardType;
  title: string;
  content?: string | null;
  tags?: string[];
  references?: string[];
  content_timestamp?: string | null;
  source_type?: string | null;
  source_ref?: string | null;
  /** Real node UUID — use this OR parent_temp_id, not both. */
  parent_node_id?: string | null;
  /** temp_id of another create in this batch to use as parent. */
  parent_temp_id?: string;
  position?: number;
}

export interface BatchUpdateItem {
  edit_reason?: string;
  card_id: string;
  title?: string;
  content?: string | null;
  tags?: string[];
  references?: string[];
  content_timestamp?: string | null;
  source_type?: string | null;
  source_ref?: string | null;
  /** Optimistic locking: if set, update will fail (409) when current version differs. */
  expected_version?: number;
}

export interface BatchMoveItem {
  node_id: string;
  /**
   * Destination parent node.
   * Cycle B semantics: undefined = keep current parent. null = move to root.
   * Use this OR parent_temp_id, not both.
   */
  new_parent_node_id?: string | null;
  /** temp_id of a create in this batch to use as the new parent. */
  parent_temp_id?: string;
  /** @deprecated Use before/after/to instead. Still works but emits a warning. */
  new_position?: number;
  /** Place before this sibling node_id. Mutually exclusive with after/to/new_position. */
  before?: string;
  /** Place after this sibling node_id. Mutually exclusive with before/to/new_position. */
  after?: string;
  /** Place at start or end of parent's children. Mutually exclusive with before/after/new_position. */
  to?: "start" | "end";
}

/**
 * Reorder all listed nodes under a parent. Nodes in `order` are assigned
 * evenly-spaced keys; nodes currently under the parent but NOT in `order`
 * keep their existing keys. If a node in `order` currently belongs to a
 * different parent, it is implicitly re-parented (cross-parent move).
 */
export interface BatchChildOrderItem {
  /** Target parent. null = root level. */
  parent_node_id: string | null;
  /** Node IDs in the desired order. Must contain at least one ID. */
  order: string[];
}

export interface BatchDeleteItem {
  card_id: string;
}

export interface BatchSymlinkItem {
  /** Card ID to create a symlink for. */
  card_id: string;
  /** Real node UUID — use this OR parent_temp_id, not both. */
  parent_node_id?: string | null;
  /** temp_id of a create in this batch to use as parent. */
  parent_temp_id?: string;
  /** Position among siblings. */
  position?: number;
}

/**
 * Tree node property update (batch_op.node_updates).
 * node_id must reference a pre-existing node — temp_id is not supported here.
 *
 * Duplicate semantics: if the same `node_id` appears more than once within a
 * single `batch_op.node_updates` array, items are applied in array order under
 * one transaction, so **the last entry wins** (later UPDATEs overwrite earlier
 * ones). The id is also pushed to `BatchOpResult.node_updated` once per
 * occurrence — callers that dedupe on the response should account for this.
 * Callers should normally deduplicate by `node_id` before calling.
 */
export interface BatchNodeUpdateItem {
  /** Real node UUID to update. */
  node_id: string;
  /**
   * Per-node children limit. null = no limit (explicit clear via DB write);
   * 0 = unlimited; N = latest N.
   *
   * P1-2: Required (not optional) — to skip a node, omit the entire item from
   * the array; do not include {node_id} alone with journal_limit absent. This
   * is asymmetric with the standalone `update_node` MCP tool and PATCH
   * /tree/:nodeId route, both of which keep journal_limit optional (no-op
   * read pattern is allowed there). The batch path treats noop items as
   * input bug signals because batch_op is a bulk-change operation. The Zod
   * schema `batchNodeUpdateItemSchema` mirrors this required-ness; both are
   * the canonical source of input shape (design-principles §3 정본 하나).
   */
  journal_limit: number | null;
}

export interface BatchOpInput {
  creates?: BatchCreateItem[];
  symlinks?: BatchSymlinkItem[];
  updates?: BatchUpdateItem[];
  node_updates?: BatchNodeUpdateItem[];
  moves?: BatchMoveItem[];
  /** Reorder children under specified parents. Processed after moves, before deletes. */
  child_orders?: BatchChildOrderItem[];
  deletes?: BatchDeleteItem[];
}

export interface BatchCreatedItem {
  temp_id: string;
  card_id: string;
  node_id: string;
}

export interface BatchOpResult {
  created: BatchCreatedItem[];
  symlinked: string[];
  updated: string[];
  /**
   * Note: named `node_updated` (not `updates` past tense) because `updated` above
   * already holds card-update results. This field records tree_node property updates
   * performed by the `node_updates` block. The name makes the card/node distinction
   * explicit rather than following the one-word past-tense pattern of siblings.
   *
   * Naming-asymmetry caveat: today only `node_updates` exists at the input layer,
   * so `node_updated` is the lone two-word field here while `moved`/`deleted` stay
   * one word (their card/node semantics happen to coincide). If future work adds
   * node-only counterparts such as `node_moves` / `node_deletes` (e.g. for
   * symlink-only relocation/removal), revisit the whole naming pattern at that
   * point — either rename `moved`/`deleted` to `card_moved`/`card_deleted` for
   * full card/node symmetry, or pick a different consistent convention. Don't
   * just append `node_moved` / `node_deleted` and leave `moved`/`deleted` as is.
   *
   * Duplicates: if `node_updates` contains the same `node_id` more than once,
   * this array contains that id once per occurrence (no dedup).
   */
  node_updated: string[];
  moved: string[];
  /** Parent node IDs (or null for root) whose children were reordered by child_orders. */
  child_ordered: (string | null)[];
  /** Requested card_ids this batch actually deleted. */
  deleted: string[];
  /** Cards the batch deleted that were not requested: cards left with no node outside the deleted range. */
  cascade_deleted_card_ids: string[];
  /** Deprecation warnings (cycle B). Present only when deprecated position input was used. */
  _warnings?: string[];
}

// ---------------------------------------------------------------------------
// Event types
// ---------------------------------------------------------------------------

export type AtomPatchEvent =
  | { type: 'card:created'; cardId: string; nodeId: string; parentNodeId: string | null; data: Card; node: TreeNodeWithCard; actor: string | null }
  | { type: 'card:updated'; cardId: string; data: Card; actor: string | null }
  | { type: 'card:deleted'; cardId: string; nodeIds: string[]; parentNodeIds: (string | null)[]; actor: string | null }
  | { type: 'node:created'; nodeId: string; cardId: string; parentNodeId: string | null; node: TreeNodeWithCard; actor: string | null }
  | { type: 'node:updated'; nodeId: string; node: TreeNodeWithCard; actor: string | null }
  | { type: 'node:deleted'; nodeId: string; cardId: string; parentNodeId: string | null; actor: string | null }
  | { type: 'node:moved'; nodeId: string; oldParentNodeId: string | null; newParentNodeId: string | null; node: TreeNodeWithCard; affectedNodes: TreeNodeWithCard[]; actor: string | null };

export type AtomEvent =
  | AtomPatchEvent
  | { type: 'batch:completed'; result: BatchOpResult; patches: AtomPatchEvent[] };

// ---------------------------------------------------------------------------
// Fastify request augmentation
// ---------------------------------------------------------------------------

export type UserRole = 'admin' | 'editor' | 'viewer';
export type AgentScope = 'read' | 'write';
/** Existing keys have no owner. Deleting an owner removes their keys. */
export interface AgentOwnership {
  owner_user_id: string | null;
}

declare module 'fastify' {
  interface FastifyRequest {
    mutationCaller?: import("../services/access/branch-access.js").BranchCaller;
    branchCaller?: import("../services/access/branch-access.js").BranchCaller;
    agentScope?: AgentScope;
    /** agent_id of the x-api-key that authenticated the request (unset for JWT and OAuth bearer requests). */
    agentId?: string;
    jwtUser?: {
      id: string;
      email: string;
      name: string;
      role: UserRole;
    };
  }
}
