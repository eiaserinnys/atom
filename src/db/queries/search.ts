import { CHECK_INTERVAL_DAYS, hasCheckColumns } from "../../services/card-freshness.js";
import type { Queryable } from "../queryable.js";
import type { SearchResult, SearchFilters } from "../../shared/types.js";
import { getDb } from "../client.js";
import { deserializeBoolean } from "../utils.js";
import { getNodeBreadcrumbs } from "./tree.js";
import {
  SearchQueryInputError,
  buildPostgresTsqueryTexts,
  buildSqliteFtsQueries,
  type SearchMatchQueries,
} from "./search-query.js";

export { SearchQueryInputError };

export async function searchByBm25(
  db: Queryable,
  filters: SearchFilters,
  scoped = false,
  penalize = true,
): Promise<SearchResult[]> {
  const dbType = getDb().dbType;
  const overdue = dbType === "postgres"
    ? "c.last_checked_at < NOW() - INTERVAL '" + CHECK_INTERVAL_DAYS + " days'"
    : "julianday(c.last_checked_at) < julianday('now') - " + CHECK_INTERVAL_DAYS;
  const flag = await hasCheckColumns(getDb())
    ? "(c.dispute_state IS NOT NULL OR (c.last_checked_at IS NOT NULL AND " + overdue + "))" : "FALSE";
  const weight = penalize && flag !== "FALSE" ? " * (CASE WHEN " + flag + " THEN 0.5 ELSE 1 END)" : "";
  let result;

  if (dbType === "sqlite") {
    result = await searchSqlite(db, filters, scoped, flag, weight);
  } else {
    result = await searchPostgres(db, filters, scoped, flag, weight);
  }

  return result.rows.map((row: Record<string, unknown>) => ({
    may_be_out_of_date: deserializeBoolean(row.may_be_out_of_date),
    card_id: row["card_id"] as string,
    node_id: (row["node_id"] as string | null) ?? null,
    title: row["title"] as string,
    card_type: row["card_type"] as SearchResult["card_type"],
    is_symlink: deserializeBoolean(row["is_symlink"]),
    snippet: row["snippet"] as string,
    node_path: (row["node_path"] as string[] | null) ?? [],
  }));
}

// ---------------------------------------------------------------------------
// PostgreSQL dynamic query builder
// ---------------------------------------------------------------------------

const postgresRankExpression = `CASE
        WHEN c.fts_vector @@ tsq.whole_q THEN ts_rank(c.fts_vector, tsq.whole_q)
        ELSE ts_rank(c.fts_vector, tsq.q)
      END`;

function buildPostgresQuery(filters: SearchFilters, scoped: boolean, flag: string, weight: string): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let idx = 1;

  // $1: tsquery text with prefix words, $2: same query with whole words (ranking)
  const tsqueryTexts = buildPostgresTsqueryTexts(filters.query);
  params.push(tsqueryTexts.prefix, tsqueryTexts.whole);
  const queryIdx = idx++;
  const wholeQueryIdx = idx++;

  // Dynamic WHERE conditions — fts_vector match is always included
  const conditions: string[] = ["c.fts_vector @@ tsq.q"];

  if (filters.tags && filters.tags.length > 0) {
    conditions.push(`c.tags @> $${idx}::text[]`);
    params.push(filters.tags);
    idx++;
  }

  if (filters.card_type) {
    conditions.push(`c.card_type = $${idx}`);
    params.push(filters.card_type);
    idx++;
  }

  if (filters.updated_after) {
    conditions.push(`c.updated_at >= $${idx}::timestamptz`);
    params.push(filters.updated_after);
    idx++;
  }

  if (filters.updated_before) {
    conditions.push(`c.updated_at <= $${idx}::timestamptz`);
    params.push(filters.updated_before);
    idx++;
  }

  if (filters.source_type) {
    conditions.push(`c.source_type = $${idx}`);
    params.push(filters.source_type);
    idx++;
  }

  // Optional subtree CTE
  let subtreeCte = "";
  if (filters.root_node_id) {
    subtreeCte = `subtree AS (
      SELECT id FROM tree_nodes WHERE id = $${idx}
      UNION
      SELECT tn.id FROM tree_nodes tn
      INNER JOIN subtree s ON tn.parent_node_id = s.id
    ), `;
    params.push(filters.root_node_id);
    idx++;
    conditions.push(`EXISTS (
      SELECT 1 FROM tree_nodes tn2
      WHERE tn2.card_id = c.id AND tn2.id IN (SELECT id FROM subtree)
    )`);
  }

  const subtreeOccurrence = (cardIdRef: string) => `LEFT JOIN LATERAL (
      SELECT tn.id AS node_id, tn.is_symlink
      FROM tree_nodes tn
      WHERE tn.card_id = ${cardIdRef} ${filters.root_node_id ? "AND tn.id IN (SELECT id FROM subtree)" : ""}
      ORDER BY tn.is_symlink ASC, tn.id ASC
      LIMIT 1
    ) selected_node ON TRUE`;

  const breadcrumbSelection = `LEFT JOIN LATERAL (
    WITH RECURSIVE anc AS (
      SELECT tn.parent_node_id, ac.title, 1 AS depth, ARRAY[tn.id] AS visited
      FROM tree_nodes tn
      JOIN cards ac ON ac.id = tn.card_id
      WHERE tn.id = selected_node.node_id
      UNION ALL
      SELECT tn.parent_node_id, ac.title, a.depth + 1, a.visited || tn.id
      FROM tree_nodes tn
      JOIN cards ac ON ac.id = tn.card_id
      INNER JOIN anc a ON tn.id = a.parent_node_id
      WHERE NOT tn.id = ANY(a.visited)
    )
    SELECT array_agg(title ORDER BY depth DESC) AS path
    FROM anc
    WHERE depth > 1
  ) breadcrumb ON selected_node.node_id IS NOT NULL`;

  // LIMIT is always the last parameter
  const limitIdx = idx;
  params.push(filters.limit ?? 20);

  // Scoped search ranks and cuts to the top cards first so the per-card
  // occurrence, breadcrumb and headline work runs for `limit` cards only.
  if (filters.root_node_id || scoped) {
    const sql = `WITH RECURSIVE ${subtreeCte}tsq AS (
    SELECT to_tsquery('simple', $${queryIdx}) AS q, to_tsquery('simple', $${wholeQueryIdx}) AS whole_q
  ), top AS (
    SELECT c.id, c.title, c.card_type, c.content, ${flag} AS may_be_out_of_date,
      (c.fts_vector @@ tsq.whole_q) AS whole_match,
      ${postgresRankExpression}${weight} AS rank
    FROM cards c, tsq
    WHERE ${conditions.join("\n      AND ")}
    ORDER BY whole_match DESC, rank DESC, c.id ASC
    LIMIT $${limitIdx}
  )
  SELECT
    top.id AS card_id, top.may_be_out_of_date,
    selected_node.node_id,
    top.title,
    top.card_type,
    COALESCE(selected_node.is_symlink, FALSE) AS is_symlink,
    ts_headline('simple',
      coalesce(top.content, top.title),
      tsq.q,
      'MaxWords=20, MinWords=10'
    ) AS snippet,
    COALESCE(breadcrumb.path, '{}') AS node_path
  FROM top, tsq
  ${subtreeOccurrence("top.id")}
  ${breadcrumbSelection}
  ORDER BY top.whole_match DESC, top.rank DESC, top.id ASC`;
    return { sql, params };
  }

  const sql = `WITH RECURSIVE tsq AS (
    SELECT to_tsquery('simple', $${queryIdx}) AS q, to_tsquery('simple', $${wholeQueryIdx}) AS whole_q
  )
  SELECT
    c.id AS card_id, ${flag} AS may_be_out_of_date,
    selected_node.node_id,
    c.title,
    c.card_type,
    COALESCE(selected_node.is_symlink, FALSE) AS is_symlink,
    ts_headline('simple',
      coalesce(c.content, c.title),
      tsq.q,
      'MaxWords=20, MinWords=10'
    ) AS snippet,
    COALESCE(breadcrumb.path, '{}') AS node_path
  FROM cards c, tsq
  LEFT JOIN LATERAL (
    SELECT tn.id AS node_id, tn.is_symlink
    FROM tree_nodes tn
    WHERE tn.card_id = c.id AND tn.is_symlink = FALSE
    LIMIT 1
  ) selected_node ON TRUE
  ${breadcrumbSelection}
  WHERE ${conditions.join("\n    AND ")}
  ORDER BY (c.fts_vector @@ tsq.whole_q) DESC, ${postgresRankExpression}${weight} DESC
  LIMIT $${limitIdx}`;

  return { sql, params };
}

async function searchPostgres(db: Queryable, filters: SearchFilters, scoped: boolean, flag: string, weight: string) {
  const { sql, params } = buildPostgresQuery(filters, scoped, flag, weight);
  return db.query(sql, params);
}

// ---------------------------------------------------------------------------
// SQLite dynamic query builder
// ---------------------------------------------------------------------------

function buildSqliteQuery(filters: SearchFilters, ftsQueries: SearchMatchQueries, scoped: boolean, flag: string, weight: string): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  let idx = 1;

  // Bind parameters in generated SQL order: subtree CTE, FTS query, filters, LIMIT.
  let subtreeCte = "";
  if (filters.root_node_id) {
    const subtreeIdx = idx++;
    params.push(filters.root_node_id);
    subtreeCte = `WITH RECURSIVE subtree AS (
       SELECT id FROM tree_nodes WHERE id = $${subtreeIdx}
       UNION
       SELECT tn.id FROM tree_nodes tn
       INNER JOIN subtree s ON tn.parent_node_id = s.id
     )
     `;
  }

  const hasPrefixOnlyMatches = ftsQueries.whole !== ftsQueries.prefix;
  let wholeRankJoin = "";
  let wholeMatchCte = "";
  if (hasPrefixOnlyMatches) {
    const wholeIdx = idx++;
    params.push(ftsQueries.whole);
    if (scoped) {
      wholeMatchCte = `whole_matches AS MATERIALIZED (
         SELECT rowid AS whole_rowid FROM cards_fts WHERE cards_fts MATCH $${wholeIdx}
       ), `;
      wholeRankJoin = "LEFT JOIN whole_matches ON whole_matches.whole_rowid = c.search_rowid";
    } else {
      wholeRankJoin = `LEFT JOIN (
         SELECT rowid AS whole_rowid, rank AS whole_rank FROM cards_fts WHERE cards_fts MATCH $${wholeIdx}
       ) whole_matches ON whole_matches.whole_rowid = c.rowid`;
    }
  }

  // FTS query follows the CTE placeholder, when present.
  params.push(ftsQueries.prefix);
  const matchIdx = idx++;

  // Additional WHERE conditions beyond FTS MATCH
  // LIMIT is pushed last to keep params in SQL appearance order.
  // translateQuery replaces $N → ? positionally, so params must match
  // the order $N placeholders appear in the generated SQL.
  const extraConditions: string[] = [];

  // tags filter: each tag requires a separate EXISTS check (AND semantics)
  if (filters.tags && filters.tags.length > 0) {
    for (const tag of filters.tags) {
      extraConditions.push(
        `EXISTS (SELECT 1 FROM json_each(c.tags) WHERE json_each.value = $${idx})`
      );
      params.push(tag);
      idx++;
    }
  }

  if (filters.card_type) {
    extraConditions.push(`c.card_type = $${idx}`);
    params.push(filters.card_type);
    idx++;
  }

  if (filters.updated_after) {
    extraConditions.push(`julianday(c.updated_at) >= julianday($${idx})`);
    params.push(filters.updated_after);
    idx++;
  }

  if (filters.updated_before) {
    extraConditions.push(`julianday(c.updated_at) <= julianday($${idx})`);
    params.push(filters.updated_before);
    idx++;
  }

  if (filters.source_type) {
    extraConditions.push(`c.source_type = $${idx}`);
    params.push(filters.source_type);
    idx++;
  }

  if (filters.root_node_id) {
    extraConditions.push(scoped
      ? "c.id IN (SELECT card_id FROM tree_nodes WHERE id IN (SELECT id FROM subtree))"
      : `EXISTS (
          SELECT 1 FROM tree_nodes tn2
          WHERE tn2.card_id = c.id AND tn2.id IN (SELECT id FROM subtree)
        )`);
  }

  const whereExtra = extraConditions.length > 0
    ? "\n         AND " + extraConditions.join("\n         AND ")
    : "";

  // LIMIT is always the last parameter (matches SQL appearance order)
  const limitIdx = idx;
  params.push(filters.limit ?? 20);

  const occurrenceFilter = filters.root_node_id
    ? "AND tn.id IN (SELECT id FROM subtree)"
    : scoped ? "" : "AND tn.is_symlink = 0";
  const occurrenceOrder = filters.root_node_id || scoped ? "ORDER BY tn.is_symlink ASC, tn.id ASC" : "";
  const nodeIdSelection = `(SELECT tn.id FROM tree_nodes tn WHERE tn.card_id = c.id ${occurrenceFilter} ${occurrenceOrder} LIMIT 1)`;
  const isSymlinkSelection = filters.root_node_id || scoped
    ? `(SELECT tn.is_symlink FROM tree_nodes tn WHERE tn.card_id = c.id ${occurrenceFilter} ${occurrenceOrder} LIMIT 1)`
    : "0";

  const orderBy = hasPrefixOnlyMatches
    ? `(whole_matches.whole_rank IS NULL) ASC, COALESCE(whole_matches.whole_rank, rank)${weight} ASC`
    : `rank${weight}`;

  if (scoped) {
    // FTS5 highlight uses the index's token and phrase matches. Each matching
    // span adds one character, so this score depends only on the visible card.
    const matches = (column: number, field: string) =>
      `(COALESCE(length(highlight(cards_fts, ${column}, '+', '')), 0) - length(COALESCE(c.${field}, '')))`;
    const relevance = `(3.0 * ${matches(0, "title")} + ${matches(1, "content")} + ${matches(2, "tags")})
      / (80 + length(c.title) + length(COALESCE(c.content, '')) + length(COALESCE(c.tags, '')))`;
    const wholeMatch = hasPrefixOnlyMatches ? "(whole_matches.whole_rowid IS NOT NULL)" : "1";
    const sql = `${subtreeCte ? subtreeCte.trimEnd() + "," : "WITH"} ${wholeMatchCte}top AS MATERIALIZED (
       SELECT c.id, c.title, c.card_type, ${wholeMatch} AS whole_match, ${flag} AS may_be_out_of_date,
              (${relevance})${weight} AS relevance,
              snippet(cards_fts, -1, '<b>', '</b>', '...', 20) AS snippet
       FROM cards_fts
       CROSS JOIN cards c ON c.search_rowid = cards_fts.rowid
       ${wholeRankJoin}
       WHERE cards_fts MATCH $${matchIdx}${whereExtra}
       ORDER BY whole_match DESC, relevance DESC, c.id ASC
       LIMIT $${limitIdx}
     )
     SELECT c.id AS card_id, c.may_be_out_of_date, ${nodeIdSelection} AS node_id, c.title, c.card_type,
            ${isSymlinkSelection} AS is_symlink, c.snippet
     FROM top c
     ORDER BY c.whole_match DESC, c.relevance DESC, c.id ASC`;
    return { sql, params };
  }

  const sql = `${subtreeCte}SELECT
         c.id AS card_id, ${flag} AS may_be_out_of_date,
         ${nodeIdSelection} AS node_id,
         c.title,
         c.card_type,
         ${isSymlinkSelection} AS is_symlink,
         snippet(cards_fts, -1, '<b>', '</b>', '...', 20) AS snippet
       FROM cards_fts
       JOIN cards c ON c.rowid = cards_fts.rowid
       ${wholeRankJoin}
       WHERE cards_fts MATCH $${matchIdx}${whereExtra}
       ORDER BY ${orderBy}
       LIMIT $${limitIdx}`;

  return { sql, params };
}

async function searchSqlite(db: Queryable, filters: SearchFilters, scoped: boolean, flag: string, weight: string) {
  const ftsQueries = buildSqliteFtsQueries(filters.query);
  if (ftsQueries === null) return { rows: [] };

  const { sql, params } = buildSqliteQuery(filters, ftsQueries, scoped, flag, weight);
  let result;
  try {
    result = await db.query(sql, params);
  } catch (error) {
    if (isSqliteFtsSyntaxError(error)) throw new SearchQueryInputError();
    throw error;
  }
  return { rows: await withSqliteNodePaths(db, result.rows) };
}

async function withSqliteNodePaths(db: Queryable, rows: Record<string, unknown>[]) {
  const nodeIds = rows.map(row => row["node_id"]).filter((id): id is string => typeof id === "string");
  const breadcrumbs = await getNodeBreadcrumbs(db, nodeIds);
  return rows.map(row => {
    const titles = breadcrumbs.get(row["node_id"] as string) ?? [];
    return { ...row, node_path: titles.slice(0, -1) };
  });
}

function isSqliteFtsSyntaxError(error: unknown): boolean {
  return error instanceof Error && /fts5: syntax error|unterminated string|no such column:/i.test(error.message);
}
