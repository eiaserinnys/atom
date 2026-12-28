import { getDb } from "../client.js";
import { cardCheckDays } from "../../services/card-freshness.js";
import { cardActorIds, type CardActor } from "../../services/access/branch-access.js";
import type { Card, CreateCardInput, UpdateCardInput } from "../../shared/types.js";
import type { Queryable } from "../queryable.js";
import { serializeArray, deserializeArray, deserializeTimestamp } from "../utils.js";

export const CARD_COLUMNS = [
  "id", "card_type", "title", "content", "\"references\"", "tags", "card_timestamp",
  "content_timestamp", "source_type", "source_ref", "source_snapshot", "version",
  "updated_at", "created_by", "updated_by",
] as const;

export const CARD_COLUMN_LIST = CARD_COLUMNS.join(", ");

export function rowToCard(row: Record<string, unknown>): Card {
  const checked = row.last_checked_at ? new Date(row.last_checked_at as string).toISOString() : null;
  const disputed = row.dispute_state === "disputed";
  return {
    last_checked_at: checked,
    dispute_state: disputed ? "disputed" : null,
    may_be_out_of_date: disputed || (checked !== null && Date.now() - Date.parse(checked) > cardCheckDays() * 86400000),
    id: row["id"] as string,
    card_type: row["card_type"] as Card["card_type"],
    title: row["title"] as string,
    content: (row["content"] as string | null) ?? null,
    references: deserializeArray(row["references"]),
    tags: deserializeArray(row["tags"]),
    card_timestamp: deserializeTimestamp(row["card_timestamp"] as Card["card_timestamp"]),
    content_timestamp: deserializeTimestamp((row["content_timestamp"] as string | null) ?? null),
    source_type: (row["source_type"] as string | null) ?? null,
    source_ref: (row["source_ref"] as string | null) ?? null,
    source_snapshot: (row["source_snapshot"] as string | null) ?? null,
    version: row["version"] as number,
    updated_at: deserializeTimestamp(row["updated_at"] as string),
    created_by: (row["created_by"] as string | null) ?? null,
    updated_by: (row["updated_by"] as string | null) ?? null,
  };
}

export async function insertCard(
  db: Queryable,
  input: CreateCardInput,
  agentId?: string,
  creator?: CardActor,
): Promise<Card> {
  const id = crypto.randomUUID();
  const creatorColumns = creator ? ", created_by_user_id, created_by_key_id, updated_by_user_id, updated_by_key_id" : "";
  const creatorParameters = creator ? ", $12, $13, $14, $15" : "";
  const result = await db.query(
    `INSERT INTO cards (id, card_type, title, content, tags, "references", content_timestamp, source_type, source_ref, created_by, updated_by${creatorColumns})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11${creatorParameters})
     RETURNING *`,
    [
      id,
      input.card_type,
      input.title,
      input.content ?? null,
      serializeArray(input.tags ?? []),
      serializeArray(input.references ?? []),
      input.content_timestamp ?? null,
      input.source_type ?? null,
      input.source_ref ?? null,
      agentId ?? null,
      agentId ?? null,
      ...(creator ? [...cardActorIds(creator), ...cardActorIds(creator)] : []),
    ]
  );
  return rowToCard(result.rows[0]);
}

export async function selectCardById(
  db: Queryable,
  id: string
): Promise<Card | null> {
  const result = await db.query(`SELECT * FROM cards WHERE id = $1`, [id]);
  if (result.rows.length === 0) return null;
  return rowToCard(result.rows[0]);
}

export async function selectCardsByIds(
  db: Queryable,
  ids: string[]
): Promise<Card[]> {
  const cards: Card[] = [];
  for (let offset = 0; offset < ids.length; offset += 500) {
    const batch = ids.slice(offset, offset + 500);
    const placeholders = batch.map((_, index) => `$${index + 1}`).join(", ");
    const result = await db.query(
      `SELECT * FROM cards WHERE id IN (${placeholders})`,
      batch
    );
    cards.push(...result.rows.map(rowToCard));
  }
  return cards;
}

export type UpdateCardResult =
  | { card: Card; conflict: false }
  | { conflict: true; actualVersion: number }
  | null;

// Single-user clients can edit before the upgrade. Check the card schema,
// never the presence of the history table: losing that table must fail a write.
export async function hasRevisionColumns(db: Queryable, engine: "postgres" | "sqlite") {
  const sql = engine === "postgres"
    ? "SELECT 1 FROM pg_attribute WHERE attrelid = 'cards'::regclass AND attname = 'updated_by_user_id' AND NOT attisdropped"
    : "SELECT 1 FROM pragma_table_info('cards') WHERE name = 'updated_by_user_id'";
  return (await db.query(sql)).rows.length > 0;
}

export async function updateCardById(
  db: Queryable,
  id: string,
  input: UpdateCardInput,
  contentChanged: boolean,
  agentId?: string,
  expectedVersion?: number,
  caller?: CardActor | null,
): Promise<UpdateCardResult> {
  const sets: string[] = [];
  const values: unknown[] = [];
  let idx = 1;

  if (input.title !== undefined) {
    sets.push(`title = $${idx++}`);
    values.push(input.title);
  }
  if (input.content !== undefined) {
    sets.push(`content = $${idx++}`);
    values.push(input.content);
    // auto-update content_timestamp if caller didn't provide one
    if (contentChanged && input.content_timestamp === undefined) {
      sets.push(`content_timestamp = NOW()`);
    }
  }
  if (input.content_timestamp !== undefined) {
    sets.push(`content_timestamp = $${idx++}`);
    values.push(input.content_timestamp);
  }
  if (input.tags !== undefined) {
    sets.push(`tags = $${idx++}`);
    values.push(serializeArray(input.tags));
  }
  if (input.references !== undefined) {
    sets.push(`"references" = $${idx++}`);
    values.push(serializeArray(input.references));
  }
  let sourceTypeExpression = "source_type";
  if (input.source_type !== undefined) {
    sourceTypeExpression = `$${idx++}`;
    sets.push(`source_type = ${sourceTypeExpression}`);
    values.push(input.source_type);
  }
  let sourceRefExpression = "source_ref";
  if (input.source_ref !== undefined) {
    sourceRefExpression = `$${idx++}`;
    sets.push(`source_ref = ${sourceRefExpression}`);
    values.push(input.source_ref);
  }
  if (input.source_snapshot !== undefined) {
    sets.push(`source_snapshot = $${idx++}`);
    values.push(input.source_snapshot);
  } else if (input.source_type !== undefined || input.source_ref !== undefined) {
    let sourceTypeMatchExpression = "source_type";
    if (input.source_type !== undefined) {
      sourceTypeMatchExpression = `$${idx++}`;
      values.push(input.source_type);
    }
    let sourceRefMatchExpression = "source_ref";
    if (input.source_ref !== undefined) {
      sourceRefMatchExpression = `$${idx++}`;
      values.push(input.source_ref);
    }
    sets.push(
      `source_snapshot = CASE
         WHEN source_type IS NOT DISTINCT FROM ${sourceTypeMatchExpression}
          AND source_ref IS NOT DISTINCT FROM ${sourceRefMatchExpression}
         THEN source_snapshot
         ELSE NULL
       END`
    );
  }

  // null indicates a pre-upgrade schema. An unknown editor clears both IDs.
  if (caller !== null) {
    sets.push(`updated_by_user_id = $${idx++}`, `updated_by_key_id = $${idx++}`);
    values.push(...cardActorIds(caller));
  }

  // The SQLite trigger truncates edits to seconds, hiding edits just after a check.
  if (getDb().dbType === "sqlite") sets.push("updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')");

  // bump version
  sets.push(`version = version + 1`);

  // update updated_by if agentId provided
  if (agentId !== undefined) {
    sets.push(`updated_by = $${idx++}`);
    values.push(agentId);
  }

  if (sets.length === 0) {
    const card = await selectCardById(db, id);
    if (!card) return null;
    return { card, conflict: false };
  }

  const idParamIdx = idx++;
  values.push(id);

  let whereClause = `WHERE id = $${idParamIdx}`;
  if (expectedVersion !== undefined) {
    whereClause += ` AND version = $${idx++}`;
    values.push(expectedVersion);
  }

  const result = await db.query(
    `UPDATE cards SET ${sets.join(", ")} ${whereClause} RETURNING *`,
    values
  );

  if (result.rows.length === 0) {
    if (expectedVersion === undefined) {
      // card doesn't exist
      return null;
    }
    // Either card doesn't exist or version mismatch — check which
    const existing = await selectCardById(db, id);
    if (!existing) return null;
    return { conflict: true, actualVersion: existing.version };
  }

  return { card: rowToCard(result.rows[0]), conflict: false };
}

export async function deleteCardById(
  db: Queryable,
  id: string
): Promise<boolean> {
  const result = await db.query(`DELETE FROM cards WHERE id = $1`, [id]);
  return (result.rowCount ?? 0) > 0;
}

export async function updateCardSnapshot(
  db: Queryable,
  cardId: string,
  snapshot: string,
  sourceRef: string
): Promise<void> {
  await db.query(
    `UPDATE cards
     SET source_snapshot = $1
     WHERE id = $2
       AND source_ref IS NOT DISTINCT FROM $3`,
    [snapshot, cardId, sourceRef]
  );
}

export async function updateCardSourceType(
  db: Queryable,
  cardId: string,
  sourceType: string
): Promise<void> {
  await db.query(
    `UPDATE cards SET source_type = $1 WHERE id = $2`,
    [sourceType, cardId]
  );
}
