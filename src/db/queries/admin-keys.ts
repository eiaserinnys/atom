import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Queryable } from "../queryable.js";
import { deserializeBoolean } from "../utils.js";

export const adminKeyPrefix = "atom_admin_";

function digest(secret: string) {
  return createHash("sha256").update(secret).digest("hex");
}

const columns = "id, name, is_active, created_by, created_at, last_used_at";

function keyView(row: Record<string, unknown>) {
  return { ...row, id: row.id as string, name: row.name as string, is_active: deserializeBoolean(row.is_active) };
}

export async function listAdminKeys(db: Queryable) {
  const { rows } = await db.query(`SELECT ${columns} FROM admin_keys ORDER BY created_at, id`);
  return rows.map(keyView);
}

export async function createAdminKey(db: Queryable, name: string, createdBy: string | null) {
  const secret = adminKeyPrefix + randomBytes(32).toString("base64url");
  const { rows } = await db.query(
    `INSERT INTO admin_keys (id, name, secret_hash, created_by) VALUES ($1, $2, $3, $4) RETURNING ${columns}`,
    [randomUUID(), name, digest(secret), createdBy],
  );
  return { ...keyView(rows[0]!), secret };
}

export async function changeAdminKey(db: Queryable, id: string, change: { name?: string; is_active?: false }) {
  const { rows } = await db.query(
    `UPDATE admin_keys SET name = COALESCE($1, name), is_active = COALESCE($2, is_active)
     WHERE id = $3 RETURNING ${columns}`, [change.name ?? null, change.is_active ?? null, id],
  );
  return rows[0] ? keyView(rows[0]) : null;
}

export async function authenticateAdminKey(db: Queryable, secret: string) {
  if (!/^atom_admin_[A-Za-z0-9_-]{43}$/.test(secret)) return null;
  const { rows } = await db.query<{ id: string; name: string }>(
    `UPDATE admin_keys SET last_used_at = CURRENT_TIMESTAMP
     WHERE secret_hash = $1 AND is_active = TRUE RETURNING id, name`, [digest(secret)],
  );
  return rows[0] ?? null;
}
