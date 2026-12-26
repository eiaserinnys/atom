import type { Queryable } from '../queryable.js';
import { deserializeBoolean } from '../utils.js';
import type { AgentScope } from '../../shared/types.js';

export interface Agent {
  owner_user_id?: string;
  owner_name?: string;
  access_scope?: 'all' | 'branches';
  id: string;
  agent_id: string;
  secret_hash: string;
  display_name: string | null;
  is_active: boolean;
  scope: AgentScope;
  created_by: string | null;
  created_at: string;
}

function rowToAgent(row: Record<string, unknown>): Agent {
  return {
    ...(row["owner_user_id"] ? { owner_user_id: String(row["owner_user_id"]) } : {}),
    ...(row["owner_name"] ? { owner_name: String(row["owner_name"]) } : {}),
    id: row["id"] as string,
    agent_id: row["agent_id"] as string,
    secret_hash: row["secret_hash"] as string,
    display_name: (row["display_name"] as string | null) ?? null,
    is_active: deserializeBoolean(row["is_active"]),
    scope: row["scope"] as AgentScope,
    created_by: (row["created_by"] as string | null) ?? null,
    created_at: row["created_at"] as string,
  };
}

export async function insertAgent(
  db: Queryable,
  input: { agent_id: string; secret_hash: string; display_name?: string; created_by?: string; scope?: AgentScope; access_scope?: 'all' | 'branches'; }
): Promise<Agent> {
  const id = crypto.randomUUID();
  const values = [id, input.agent_id, input.secret_hash, input.display_name ?? null, input.created_by ?? null, input.scope ?? 'write'];
  const columns = input.access_scope === undefined ? "" : ", access_scope";
  const scopeValue = input.access_scope === undefined ? "" : ", $7";
  if (input.access_scope !== undefined) values.push(input.access_scope);
  const result = await db.query(
    `INSERT INTO agents (id, agent_id, secret_hash, display_name, created_by, scope${columns})
     VALUES ($1, $2, $3, $4, $5, $6${scopeValue}) RETURNING *`, values,
  );
  return rowToAgent(result.rows[0]);
}

export async function listAgents(db: Queryable): Promise<Agent[]> {
  const result = await db.query(
    `SELECT a.*, COALESCE(NULLIF(u.display_name, ''), u.email) AS owner_name
     FROM agents a LEFT JOIN users u ON u.id = a.owner_user_id ORDER BY a.created_at ASC`
  );
  return result.rows.map(rowToAgent);
}

export async function updateAgentSettings(
  db: Queryable,
  id: string,
  changes: { is_active?: boolean; scope?: AgentScope },
): Promise<Agent | null> {
  const result = await db.query(
    `UPDATE agents
     SET is_active = COALESCE($1, is_active), scope = COALESCE($2, scope),
         api_managed = CASE WHEN owner_user_id IS NULL THEN FALSE ELSE api_managed END
     WHERE id = $3 RETURNING *`,
    [changes.is_active ?? null, changes.scope ?? null, id]
  );
  if (result.rows.length === 0) return null;
  return rowToAgent(result.rows[0]);
}

export async function updateAgentSecret(
  db: Queryable, id: string, secretHash: string
): Promise<Agent | null> {
  const result = await db.query(
    `UPDATE agents SET secret_hash = $1, api_managed = FALSE WHERE id = $2 AND owner_user_id IS NULL RETURNING *`,
    [secretHash, id]
  );
  if (result.rows.length === 0) return null;
  return rowToAgent(result.rows[0]);
}

export async function findActiveAgents(db: Queryable): Promise<Agent[]> {
  const result = await db.query(
    `SELECT * FROM agents WHERE is_active = true`
  );
  return result.rows.map(row => ({
    ...rowToAgent(row),
    ...(row["access_scope"] === "branches" ? { access_scope: "branches" as const } : {}),
  }));
}
