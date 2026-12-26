import { readDatabase } from "./access/read-database.js";
import type { BranchCaller } from "./access/branch-access.js";
import { getDb } from "../db/client.js";
import { searchByBm25 } from "../db/queries/search.js";
import { resolveWriteParentNodeId } from "./tree-parent.js";
import { assertUuid } from "./service-errors.js";
import { getNode } from "./tree.service.js";
import type { SearchResult, SearchFilters, SearchFallback } from "../shared/types.js";

const RELAXED_QUERY_MIN_TERMS = 4;
const RELAXED_QUERY_MAX_TERMS = 12;
const DOMAIN_FALLBACK_MAX_TERMS = 16;
const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "how",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "what",
  "when",
  "where",
  "which",
  "with",
]);

const DOMAIN_SYNONYMS: Array<[RegExp, string[]]> = [
  [/(^treeview$|^tree-view$|트리뷰|트리\s*뷰)/i, ["tree", "TreeView", "layout", "responsive", "mobile"]],
  [/(^sse$|event|이벤트)/i, ["SSE", "event", "events", "reconnect", "refetch"]],
  [/(miss|lost|drop|놓침|누락)/i, ["missing", "dropped", "reconnect", "retry"]],
  [/(symlink|심링크|바로가기)/i, ["symlink", "canonical", "shortcut", "children"]],
  [/(move|moved|root|이동|루트)/i, ["move", "moves", "root_node_id", "parent", "batch_op"]],
  [/(mobile|responsive|layout|모바일|반응형|레이아웃)/i, ["mobile", "responsive", "layout", "small", "screen"]],
];

export async function searchCards(
  filters: SearchFilters,
  caller?: BranchCaller,
  penalize = true,
): Promise<SearchResult[]> {
  const db = readDatabase(getDb(), caller);
  const rootNodeId = await normalizeSearchRootNodeId(filters.root_node_id, caller);
  const normalizedFilters = rootNodeId === filters.root_node_id ? filters : {
    ...filters,
    root_node_id: rootNodeId ?? undefined,
  };
  const strictResults = await searchByBm25(db, normalizedFilters, caller?.accessScope === "branches", penalize);
  const rootNode = rootNodeId ? await getNode(rootNodeId, db) : null;
  const scopedStrictResults = trimResultsToScope(strictResults, rootNode?.card.title);
  if (scopedStrictResults.length > 0 || normalizedFilters.strategy === "strict") {
    return scopedStrictResults;
  }

  for (const fallback of buildTaggedFallbackQueries(normalizedFilters.query)) {
    const fallbackResults = await searchByBm25(db, {
      ...normalizedFilters,
      query: fallback.query,
      strategy: "strict",
    }, caller?.accessScope === "branches", penalize);

    if (fallbackResults.length > 0) {
      return trimResultsToScope(fallbackResults, rootNode?.card.title)
        .map(result => ({ ...result, fallback }));
    }
  }

  return scopedStrictResults;
}

export async function normalizeSearchRootNodeId(
  rootNodeId: string | null | undefined,
  caller?: BranchCaller,
): Promise<string | null | undefined> {
  if (rootNodeId == null) return rootNodeId;
  assertUuid("root_node_id", rootNodeId);
  return resolveWriteParentNodeId(readDatabase(getDb(), caller), rootNodeId, "Node");
}

function trimResultsToScope(results: SearchResult[], rootTitle: string | undefined): SearchResult[] {
  if (!rootTitle) return results;
  return results.map(result => {
    const rootIndex = result.node_path.lastIndexOf(rootTitle);
    return { ...result, node_path: rootIndex < 0 ? [] : result.node_path.slice(rootIndex) };
  });
}

export function buildSearchFallbackQueries(query: string): string[] {
  return buildTaggedFallbackQueries(query).map(fallback => fallback.query);
}

function buildTaggedFallbackQueries(query: string): SearchFallback[] {
  if (hasExplicitWebsearchSyntax(query)) return [];

  const fallbacks: SearchFallback[] = [];
  const candidates: SearchFallback[] = [];
  const relaxedQuery = buildRelaxedPlainQuery(query);
  const synonymQuery = buildDomainSynonymQuery(query);
  if (relaxedQuery) candidates.push({ kind: "relaxed_or", query: relaxedQuery });
  if (synonymQuery) candidates.push({ kind: "synonym", query: synonymQuery });

  for (const candidate of candidates) {
    if (candidate.query === query || fallbacks.some(fallback => fallback.query === candidate.query)) continue;
    fallbacks.push(candidate);
  }

  return fallbacks;
}

export function buildRelaxedPlainQuery(query: string): string | null {
  if (hasExplicitWebsearchSyntax(query)) return null;

  const terms = extractPlainTerms(query, RELAXED_QUERY_MAX_TERMS);

  if (terms.length < RELAXED_QUERY_MIN_TERMS) return null;
  return terms.join(" OR ");
}

function buildDomainSynonymQuery(query: string): string | null {
  const terms = extractPlainTerms(query, DOMAIN_FALLBACK_MAX_TERMS);
  const expanded: string[] = [];

  for (const term of terms) {
    addSearchTerm(expanded, term);
  }

  for (const term of terms) {
    for (const synonym of getDomainSynonyms(term)) {
      addSearchTerm(expanded, synonym);
      if (expanded.length >= DOMAIN_FALLBACK_MAX_TERMS) break;
    }
    if (expanded.length >= DOMAIN_FALLBACK_MAX_TERMS) break;
  }

  if (expanded.length <= terms.length) return null;
  return expanded.join(" OR ");
}

function extractPlainTerms(query: string, maxTerms: number): string[] {
  const terms: string[] = [];
  const seen = new Set<string>();
  const matches = query.match(/[\p{L}\p{N}_-]+/gu) ?? [];

  for (const raw of matches) {
    const key = raw.toLowerCase();
    if (key.length < 2 || STOP_WORDS.has(key) || seen.has(key)) continue;
    seen.add(key);
    addSearchTerm(terms, raw);
    if (terms.length >= maxTerms) break;
  }

  return terms;
}

function addSearchTerm(terms: string[], term: string): void {
  if (!terms.includes(term)) terms.push(term);
}

function getDomainSynonyms(term: string): string[] {
  return DOMAIN_SYNONYMS.flatMap(([pattern, synonyms]) =>
    pattern.test(term) ? synonyms : []
  );
}

function hasExplicitWebsearchSyntax(query: string): boolean {
  return /["()]/.test(query)
    || /\b(?:OR|AND)\b/.test(query)
    || /(^|\s)-\S/.test(query);
}
