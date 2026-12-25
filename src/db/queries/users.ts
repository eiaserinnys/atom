import { recordPermission } from "../../services/history/writer.js";
import type { DatabaseAdapter, Queryable } from '../adapter.js';
import { deserializeBoolean } from '../utils.js';

export type UserRole = 'admin' | 'editor' | 'viewer';

export interface User {
  access_scope?: 'all' | 'branches';
  id: string;
  email: string;
  display_name: string | null;
  role: UserRole;
  is_active: boolean;
  created_at: string;
}

function rowToUser(row: Record<string, unknown>): User {
  return {
    id: row["id"] as string,
    email: row["email"] as string,
    display_name: (row["display_name"] as string | null) ?? null,
    role: row["role"] as UserRole,
    is_active: deserializeBoolean(row["is_active"]),
    created_at: row["created_at"] as string,
  };
}

export async function findUserByEmail(
  db: Queryable, email: string
): Promise<User | null> {
  const result = await db.query(
    `SELECT * FROM users WHERE email = $1`,
    [email]
  );
  if (result.rows.length === 0) return null;
  return rowToUser(result.rows[0]);
}

/**
 * Check if an email matches the ALLOWED_EMAIL pattern.
 * Supports exact match ("user@example.com") or domain match ("@example.com").
 */
export function isEmailAllowed(email: string, allowedEmail: string | undefined): boolean {
  if (!allowedEmail) return false;
  if (allowedEmail.startsWith('@')) {
    return email.endsWith(allowedEmail);
  }
  return email === allowedEmail;
}

export async function findUserById(
  db: Queryable, id: string
): Promise<User | null> {
  const result = await db.query(
    `SELECT * FROM users WHERE id = $1`,
    [id]
  );
  if (result.rows.length === 0) return null;
  const row = result.rows[0];
  return {
    ...rowToUser(row),
    ...(row["access_scope"] === "branches" ? { access_scope: "branches" as const } : {}),
  };
}

export async function insertUser(
  db: Queryable,
  input: { email: string; display_name?: string; role: UserRole; }
): Promise<User> {
  const id = crypto.randomUUID();
  const result = await db.query(
    `INSERT INTO users (id, email, display_name, role)
     VALUES ($1, $2, $3, $4) RETURNING *`,
    [id, input.email, input.display_name ?? null, input.role]
  );
  return rowToUser(result.rows[0]);
}

export async function ensurePasswordAdminUser(db: Queryable): Promise<User> {
  const existing = await findUserByEmail(db, 'owner@local');
  return existing ?? insertUser(db, { email: 'owner@local', display_name: 'Owner', role: 'admin' });
}

export async function listUsers(db: Queryable): Promise<User[]> {
  const result = await db.query(
    `SELECT * FROM users ORDER BY created_at ASC`
  );
  return result.rows.map(rowToUser);
}

export async function updateUserRole(
  db: Queryable, id: string, role: UserRole, source: "manual" | "identity" = "manual"
): Promise<User | null> {
  const result = await db.query(
    `UPDATE users SET role = $1, api_managed = CASE WHEN $2 THEN FALSE ELSE api_managed END WHERE id = $3 RETURNING *`,
    [role, source === "manual", id]
  );
  if (result.rows.length === 0) return null;
  return rowToUser(result.rows[0]);
}

export async function updateUserActive(
  db: Queryable, id: string, isActive: boolean
): Promise<User | null> {
  const result = await db.query(
    `UPDATE users SET is_active = $1, api_managed = FALSE WHERE id = $2 RETURNING *`,
    [isActive, id]
  );
  if (result.rows.length === 0) return null;
  return rowToUser(result.rows[0]);
}

export async function userExists(db: Queryable): Promise<boolean> {
  const result = await db.query(`SELECT 1 FROM users LIMIT 1`);
  return (result.rowCount ?? 0) > 0;
}

export async function countAdmins(db: Queryable): Promise<number> {
  const result = await db.query(
    `SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND is_active = TRUE`
  );
  return parseInt(result.rows[0]['cnt'], 10);
}

export async function lockActiveAdminChanges(
  db: DatabaseAdapter,
  tx: Queryable,
): Promise<void> {
  if (db.dbType === 'postgres') {
    await tx.query('SELECT pg_advisory_xact_lock(725002)');
  }
}

export async function findUserByConfirmedIdentity(
  db: Queryable, issuer: string, subject: string,
): Promise<User | null> {
  const result = await db.query(
    `SELECT users.* FROM users JOIN user_identities ON users.id = user_identities.user_id
     WHERE issuer = $1 AND subject = $2 AND confirmed = TRUE`,
    [issuer, subject],
  );
  const row = result.rows[0];
  return row ? { ...rowToUser(row), access_scope: row['access_scope'] as User['access_scope'] } : null;
}

export async function signInWithIdentity(db: DatabaseAdapter, identity: {
  issuer: string;
  subject: string;
  email?: string;
  name?: string;
  admin?: boolean;
}) {
  return db.transaction(async tx => {
    await lockActiveAdminChanges(db, tx);
    const { issuer, subject, email, name, admin } = identity;
    let user = await findUserByConfirmedIdentity(tx, issuer, subject);
    if (!user) {
      const pending = await tx.query(
        'SELECT user_id FROM user_identities WHERE issuer = $1 AND subject = $2', [issuer, subject],
      );
      if (pending.rows.length) return 'link_pending' as const;
      if (!email) return 'missing_email' as const;
      const matches = await tx.query('SELECT id FROM users WHERE LOWER(email) = LOWER($1)', [email]);
      if (matches.rows.length) {
        if (matches.rows.length === 1) {
          await tx.query(
            'INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, FALSE)',
            [issuer, subject, matches.rows[0]['id']],
          );
        }
        return 'link_pending' as const;
      }
      const result = await tx.query(
        `INSERT INTO users (id, email, display_name, role, access_scope)
         VALUES ($1, $2, $3, $4, 'branches') RETURNING *`,
        [crypto.randomUUID(), email, name ?? null, 'viewer'],
      );
      user = rowToUser(result.rows[0]);
      await tx.query(
        'INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, TRUE)',
        [issuer, subject, user.id],
      );
      await recordPermission(tx, "provision_oidc_account", { subject: "user", id: user.id }, undefined,
        { id: user.id, email: user.email, role: user.role, access_scope: user.access_scope });
    }
    if (!user.is_active) return 'deactivated' as const;
    if (admin === true && user.role !== 'admin') {
      const updated = (await updateUserRole(tx, user.id, 'admin', 'identity'))!;
      await recordPermission(tx, "update_oidc_role", { subject: "user", id: user.id }, undefined,
        { id: user.id, role: updated.role });
      return updated;
    }
    if (admin === false && user.role === 'admin' && await countAdmins(tx) > 1) {
      const updated = (await updateUserRole(tx, user.id, 'viewer', 'identity'))!;
      await recordPermission(tx, "update_oidc_role", { subject: "user", id: user.id }, undefined,
        { id: user.id, role: updated.role });
      return updated;
    }
    return user;
  });
}
