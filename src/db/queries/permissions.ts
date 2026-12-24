import type { Queryable } from '../queryable.js';
import type { AccessLevel, BranchCaller } from '../../services/access/branch-access.js';

export async function listPermissionSubjects(db: Queryable) {
  const [people, keys, groups, members, grants, branches] = await Promise.all([
    db.query<{ id: string; name: string; role: string; access_scope: BranchCaller['accessScope'] }>(
      "SELECT id, COALESCE(display_name, email) AS name, role, access_scope FROM users WHERE is_active = TRUE ORDER BY name"),
    db.query<{ id: string; name: string; scope: string; access_scope: BranchCaller['accessScope'] }>(
      "SELECT id, COALESCE(display_name, agent_id) AS name, scope, access_scope FROM agents WHERE is_active = TRUE ORDER BY name"),
    db.query<{ id: string; name: string }>("SELECT id, name FROM groups ORDER BY name"),
    db.query<{ group_id: string; user_id: string }>("SELECT group_id, user_id FROM group_members"),
    db.query("SELECT * FROM branch_grants WHERE source = 'manual'"),
    db.query("SELECT n.id, n.parent_node_id, c.title FROM tree_nodes n JOIN cards c ON c.id = n.card_id WHERE n.is_symlink = FALSE ORDER BY c.title"),
  ]);
  return { people: people.rows, keys: keys.rows, groups: groups.rows, members: members.rows, grants: grants.rows, branches: branches.rows };
}

export async function setAccessScope(db: Queryable, subject: BranchCaller['subject'], id: string, scope: BranchCaller['accessScope']) {
  const target = subject === 'user' ? "users" : "agents";
  const eligible = subject === 'user' ? "AND role <> 'admin'" : "";
  const result = await db.query(
    `UPDATE ${target} SET access_scope = $1 WHERE id = $2 ${eligible} RETURNING id`,
    [scope, id],
  );
  return result.rows.length > 0;
}

export async function writeManualGrant(
  db: Queryable,
  nodeId: string,
  subject: 'user' | 'key' | 'group' | 'everyone',
  subjectId: string | undefined,
  level: AccessLevel | null,
) {
  const column = subject === 'everyone' ? 'everyone' : `${subject}_id`;
  const subjectValue = subject === 'everyone' ? true : subjectId;
  if (level === null) {
    await db.query(`DELETE FROM branch_grants WHERE node_id = $1 AND ${column} = $2 AND source = 'manual'`, [nodeId, subjectValue]);
    return;
  }
  const indexColumns = subject === 'everyone' ? 'node_id, source' : `node_id, ${column}, source`;
  const predicate = subject === 'everyone' ? 'everyone' : `${column} IS NOT NULL`;
  await db.query(
    `INSERT INTO branch_grants (id, node_id, ${column}, level, source)
     VALUES ($1, $2, $3, $4, 'manual')
     ON CONFLICT (${indexColumns}) WHERE ${predicate} DO UPDATE SET level = EXCLUDED.level`,
    [crypto.randomUUID(), nodeId, subjectValue, level],
  );
}
