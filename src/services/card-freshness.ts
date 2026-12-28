import type { Queryable } from "../db/adapter.js";
import { getDb } from "../db/client.js";

export function cardCheckDays(env: Record<string, string | undefined> = process.env): number {
  const value = env.CARD_CHECK_DAYS;
  if (value === undefined || value.trim() === "") return 180;
  const days = Number(value);
  if (!/^\d+$/.test(value) || days < 1 || days > 3650) {
    throw new Error("CARD_CHECK_DAYS must be an integer from 1 to 3650");
  }
  return days;
}

export const CHECK_COLUMNS = ", last_checked_at, last_checked_by_user_id, last_checked_by_key_id, dispute_state";

export async function hasCheckColumns(db: Queryable, engine = getDb().dbType) {
  const sql = engine === "postgres"
    ? "SELECT 1 FROM pg_attribute WHERE attrelid = 'cards'::regclass AND attname = 'last_checked_at' AND NOT attisdropped"
    : "SELECT 1 FROM pragma_table_info('cards') WHERE name = 'last_checked_at'";
  return (await db.query(sql)).rows.length > 0;
}
