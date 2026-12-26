import type { Queryable } from '../queryable.js';
import { deserializeBoolean } from '../utils.js';
import type { AccessLevel, BranchCaller } from '../../services/access/branch-access.js';

export async function listPermissionSubjects(db: Queryable) {
  const [people, keys, groups, members, grants] = await Promise.all([
    db.query<{ id: string; name: string; email: string; role: string; access_scope: BranchCaller['accessScope']; api_managed: unknown }>(
      "SELECT id, COALESCE(display_name, email) AS name, email, role, access_scope, api_managed FROM users WHERE is_active = TRUE ORDER BY name"),
    db.query<{ id: string; name: string; agent_id: string; scope: string; access_scope: BranchCaller['accessScope']; api_managed: unknown }>(
      "SELECT id, COALESCE(display_name, agent_id) AS name, agent_id, scope, access_scope, api_managed FROM agents WHERE owner_user_id IS NULL AND is_active = TRUE ORDER BY name"),
    db.query<{ id: string; name: string }>("SELECT id, name FROM groups ORDER BY name"),
    db.query<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members"),
    db.query<{ everyone: unknown }>("SELECT * FROM branch_grants ORDER BY id"),
  ]);
  const withBooleans = <T extends { api_managed: unknown }>(row: T) => ({ ...row, api_managed: deserializeBoolean(row.api_managed) });
  return {
    people: people.rows.map(withBooleans),
    keys: keys.rows.map(withBooleans),
    groups: groups.rows,
    members: members.rows,
    grants: grants.rows.map(row => ({ ...row, everyone: deserializeBoolean(row.everyone) })),
  };
}

export async function setAccessScope(db: Queryable, subject: BranchCaller['subject'], id: string, scope: BranchCaller['accessScope']) {
  const target = subject === 'user' ? "users" : "agents";
  const eligible = subject === 'user' ? "AND role <> 'admin'" : "AND owner_user_id IS NULL";
  const result = await db.query(
    `UPDATE ${target} SET access_scope = $1, api_managed = FALSE WHERE id = $2 ${eligible} RETURNING id`,
    [scope, id],
  );
  return result.rows.length > 0;
}

export async function writeBranchGrant(
  db: Queryable,
  nodeId: string,
  subject: 'user' | 'key' | 'group' | 'everyone',
  subjectId: string | undefined,
  level: AccessLevel | null,
  source: "manual" | "api",
) {
  const column = subject === 'everyone' ? 'everyone' : `${subject}_id`;
  const subjectValue = subject === 'everyone' ? true : subjectId;
  if (level === null) {
    await db.query(`DELETE FROM branch_grants WHERE node_id = $1 AND ${column} = $2 AND source = $3`, [nodeId, subjectValue, source]);
    return;
  }
  const indexColumns = subject === 'everyone' ? 'node_id, source' : `node_id, ${column}, source`;
  const predicate = subject === 'everyone' ? 'everyone' : `${column} IS NOT NULL`;
  await db.query(
    `INSERT INTO branch_grants (id, node_id, ${column}, level, source)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (${indexColumns}) WHERE ${predicate} DO UPDATE SET level = EXCLUDED.level`,
    [crypto.randomUUID(), nodeId, subjectValue, level, source],
  );
}

type Branch = { id: string; parent_node_id: string | null; title: string };

export async function listPermissionBranches(db: Queryable, parent: string | null) {
  const result = await db.query<Branch & { has_children: unknown }>(
    `SELECT n.id, n.parent_node_id, c.title, EXISTS (
       SELECT 1 FROM tree_nodes child WHERE child.parent_node_id = n.id AND child.is_symlink = FALSE
     ) AS has_children
     FROM tree_nodes n JOIN cards c ON c.id = n.card_id
     WHERE n.is_symlink = FALSE AND ${parent === null ? 'n.parent_node_id IS NULL' : 'n.parent_node_id = $1'}
     ORDER BY c.title, n.id`,
    parent === null ? [] : [parent],
  );
  return result.rows.map(row => ({ ...row, has_children: deserializeBoolean(row.has_children) }));
}

export async function permissionBranchExists(db: Queryable, nodeId: string) {
  const result = await db.query('SELECT id FROM tree_nodes WHERE id = $1 AND is_symlink = FALSE', [nodeId]);
  return result.rows.length > 0;
}

export async function listGrantAncestors(db: Queryable) {
  const result = await db.query<Branch>(`WITH RECURSIVE ancestors AS (
    SELECT n.id, n.parent_node_id, n.card_id
    FROM tree_nodes n
    WHERE n.is_symlink = FALSE AND n.id IN (SELECT node_id FROM branch_grants)
    UNION
    SELECT n.id, n.parent_node_id, n.card_id
    FROM ancestors a JOIN tree_nodes n ON n.id = a.parent_node_id
    WHERE n.is_symlink = FALSE
  )
  SELECT a.id, a.parent_node_id, c.title FROM ancestors a JOIN cards c ON c.id = a.card_id`);
  return result.rows;
}

export async function permissionSubjectExists(
  db: Queryable, subject: 'user' | 'key' | 'group', id: string,
): Promise<boolean> {
  const tables = { user: 'users', key: 'agents', group: 'groups' } as const;
  const active = subject === 'group' ? '' : ' AND is_active = TRUE';
  const independent = subject === 'key' ? ' AND owner_user_id IS NULL' : '';
  const result = await db.query(`SELECT id FROM ${tables[subject]} WHERE id = $1${active}${independent}`, [id]);
  return result.rows.length > 0;
}
