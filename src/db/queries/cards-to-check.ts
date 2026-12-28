import { z } from "zod";
import type { DatabaseAdapter } from "../adapter.js";
import { deserializeTimestamp } from "../utils.js";
import { cardCheckDays } from "../../services/card-freshness.js";
import { branchAccessSql, type BranchCaller } from "../../services/access/branch-access.js";

// Reads may use any home. checkCard and updateCard use the single home
// selected by selectCanonicalNodeByCardId, even on legacy multi-home cards.
export const writableHomeJoin = `JOIN readable_placements writable ON writable.level = 2
  AND writable.id = (SELECT id FROM tree_nodes WHERE card_id = c.id AND is_symlink = FALSE LIMIT 1)`;

const reasons = ["disputed", "changed", "overdue", "never_checked"];
const cursorKey = z.tuple([z.number().int().min(0).max(3), z.number().finite(), z.string().uuid()]);

export async function listCardsToCheck(
  db: DatabaseAdapter,
  caller: BranchCaller | undefined,
  { limit, cursor, exclude_card_ids = [] }: { limit: number; cursor?: string; exclude_card_ids?: string[] },
) {
  if (caller && !caller.canWrite) return { cards: [], next_cursor: null };
  const access = caller?.accessScope === "branches" ? branchAccessSql(caller) : undefined;
  const values: unknown[] = [...(access?.values ?? [])];
  const bind = (value: unknown) => "$" + values.push(value);
  const time = (column: string) =>
    db.dbType === "postgres"
      ? `EXTRACT(EPOCH FROM ${column})::double precision`
      : `(julianday(${column}) - 2440587.5) * 86400`;
  const cutoff = bind(Date.now() / 1000 - cardCheckDays() * 86400);
  const exclude = exclude_card_ids.length
    ? `AND c.id NOT IN (${exclude_card_ids.map((id) => bind(id.toLowerCase())).join(",")})`
    : "";
  let after = "";
  if (cursor !== undefined) {
    const key = cursorKey.parse(JSON.parse(Buffer.from(cursor, "base64url").toString()));
    after = `AND (priority, sort_time, card_id) > (${key.map(bind).join(",")})`;
  }
  const { rows } = await db.query(
    `WITH RECURSIVE ${access ? access.ctes + "," : ""}
    candidates AS (
      SELECT c.id AS card_id, c.title, c.version, c.last_checked_at, c.updated_at,
        CASE WHEN c.dispute_state = 'disputed' THEN 0
             WHEN ${time("c.updated_at")} > ${time("c.last_checked_at")} THEN 1
             WHEN ${time("c.last_checked_at")} < ${cutoff} THEN 2
             WHEN c.last_checked_at IS NULL THEN 3 END AS priority
      FROM cards c ${access ? writableHomeJoin : ""}
      WHERE c.card_type = 'knowledge' ${exclude}
    ), ordered AS (
      SELECT *, CASE WHEN priority = 2 THEN ${time("last_checked_at")}
                     ELSE -(${time("updated_at")}) END AS sort_time
      FROM candidates
    )
    SELECT * FROM ordered WHERE priority IS NOT NULL ${after}
    ORDER BY priority, sort_time, card_id LIMIT ${bind(limit + 1)}`,
    values,
  );
  const last = rows[limit - 1];
  return {
    cards: rows.slice(0, limit).map(({ card_id, title, version, priority, last_checked_at, updated_at }) => ({
      card_id,
      title,
      version,
      reason: reasons[priority],
      last_checked_at: deserializeTimestamp(last_checked_at),
      updated_at: deserializeTimestamp(updated_at),
    })),
    next_cursor:
      rows.length > limit
        ? Buffer.from(JSON.stringify([last.priority, last.sort_time, last.card_id])).toString("base64url")
        : null,
  };
}
