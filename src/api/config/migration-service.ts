import type { AgentOwnership } from '../../shared/types.js';
import type { DatabaseAdapter, Queryable } from '../../db/adapter.js';
import {
  getMigrationPreconditionError,
  parseSqliteJsonArrayField,
  toMigrationPositionKey,
} from './migration.js';

export type SqliteMigrationDatabase = {
  prepare(sql: string): { all(): Record<string, unknown>[] };
  close(): void;
};

export type ConfigMigrationServiceDeps = {
  db: DatabaseAdapter;
  getSqlitePath(): string;
  existsSync(filePath: string): boolean;
  checkpointSqlite(sqlitePath: string): { busy: number };
  openSqliteReadonly(sqlitePath: string): SqliteMigrationDatabase;
  renameSync(from: string, to: string): void;
};

export type ConfigMigrationResult =
  | { ok: true }
  | { ok: false; statusCode: 400 | 409 | 500; error: string };

// Order follows the foreign keys between the copied tables.
const permissionColumns = {
  card_revisions: ['id', 'seq', 'card_id', 'version', 'kind', 'card_type', 'title', 'content', 'references', 'tags',
    'content_timestamp', 'source_type', 'source_ref', 'author_user_id', 'author_key_id', 'actor_user_id',
    'actor_key_id', 'home_node_id', 'ancestor_ids', 'new_ancestor_ids', 'had_own_grants', 'deletion_id', 'written_at', 'created_at',
    'card_created_at', 'created_by_user_id', 'created_by_key_id', 'created_by', 'updated_by', 'reverted_to_version',
    'last_checked_at', 'last_checked_by_user_id', 'last_checked_by_key_id', 'dispute_state', 'edit_reason'],
  deleted_nodes: ['deletion_id', 'node_id', 'card_id', 'parent_node_id', 'position', 'is_symlink', 'had_own_grants',
    'node_created_at', 'journal_limit', 'deleted_at'],
  admin_keys: ['id', 'name', 'secret_hash', 'is_active', 'created_by', 'created_at', 'last_used_at'],
  groups: ['id', 'name'],
  group_members: ['group_id', 'user_id'],
  branch_grants: ['id', 'node_id', 'user_id', 'group_id', 'key_id', 'everyone', 'level', 'source'],
  user_identities: ['issuer', 'subject', 'user_id', 'confirmed'],
  move_requests: ['id', 'node_id', 'destination_parent_node_id', 'requested_by_user_id',
    'requested_by_key_id', 'status', 'decided_by_user_id', 'created_at', 'decided_at', 'branch_snapshot', 'reason'],
  history_entries: ['id', 'occurred_at', 'kind', 'action', 'result', 'user_id', 'user_name',
    'key_id', 'key_name', 'node_id', 'detail'],
} as const;
type PermissionTable = keyof typeof permissionColumns;
const permissionTables = Object.keys(permissionColumns) as PermissionTable[];
const permissionPrimaryKeys = {
  card_revisions: 'id',
  deleted_nodes: 'deletion_id, node_id',
  admin_keys: 'id',
  groups: 'id',
  group_members: 'group_id, user_id',
  branch_grants: 'id',
  user_identities: 'issuer, subject',
  move_requests: 'id',
  history_entries: 'id',
} satisfies Record<PermissionTable, string>;
type MigrationTable = 'users' | 'agents' | 'cards' | 'tree_nodes' | PermissionTable;
type MigrationCopyCounts = Partial<Record<MigrationTable, number>>;
type TreeNodeRow = Record<string, unknown>;

const migrationTables: MigrationTable[] = ['users', 'agents', 'cards', 'tree_nodes', ...permissionTables];

export async function migrateSqliteToPostgres(
  deps: ConfigMigrationServiceDeps,
): Promise<ConfigMigrationResult> {
  const sqlitePath = deps.getSqlitePath();
  const sqliteFileExists = deps.db.dbType === 'postgres' ? deps.existsSync(sqlitePath) : true;
  const deprecatedFileExists =
    deps.db.dbType === 'postgres' && sqliteFileExists ? deps.existsSync(sqlitePath + '.deprecated') : false;
  const preconditionError = getMigrationPreconditionError({
    dbType: deps.db.dbType,
    sqlitePath,
    sqliteFileExists,
    deprecatedFileExists,
  });

  if (preconditionError) {
    return { ok: false, statusCode: 400, error: preconditionError };
  }

  let checkpoint: { busy: number };
  try {
    checkpoint = deps.checkpointSqlite(sqlitePath);
  } catch (error) {
    return { ok: false, statusCode: 500, error: `Migration failed: ${errorMessage(error)}` };
  }
  if (checkpoint.busy !== 0) {
    return {
      ok: false,
      statusCode: 409,
      error: `SQLite file is in use; WAL checkpoint reported busy=${checkpoint.busy}.`,
    };
  }

  const sqliteDb = deps.openSqliteReadonly(sqlitePath);
  let copyCounts: MigrationCopyCounts;
  try {
    const sourceTreeNodes = sqliteDb.prepare('SELECT * FROM tree_nodes ORDER BY created_at').all();
    const unreachable = findUnreachableTreeNodes(sourceTreeNodes);
    if (unreachable.length > 0) {
      const ids = unreachable.slice(0, 5).map((node) => String(node['id']));
      return {
        ok: false,
        statusCode: 400,
        error: `SQLite tree contains ${unreachable.length} unreachable node(s); first IDs: ${ids.join(', ')}.`,
      };
    }

    copyCounts = await copySqliteRowsToPostgres(sqliteDb, deps.db, sourceTreeNodes.length);
  } catch (error) {
    return { ok: false, statusCode: 500, error: `Migration failed: ${errorMessage(error)}` };
  } finally {
    sqliteDb.close();
  }

  const deprecatedPath = sqlitePath + '.deprecated';
  try {
    deps.renameSync(sqlitePath, deprecatedPath);
    for (const suffix of ['-wal', '-shm']) {
      const sidecarPath = sqlitePath + suffix;
      if (deps.existsSync(sidecarPath)) {
        deps.renameSync(sidecarPath, deprecatedPath + suffix);
      }
    }

    const backupDb = deps.openSqliteReadonly(deprecatedPath);
    const mismatches: string[] = [];
    try {
      for (const table of migrationTables) {
        if (copyCounts[table] === undefined) continue;
        const rows = backupDb.prepare(`SELECT COUNT(*) AS count FROM ${table}`).all();
        const backupCount = Number(rows[0]?.['count'] ?? 0);
        if (backupCount !== copyCounts[table]) {
          mismatches.push(`${table}: copied ${copyCounts[table]}, backup ${backupCount}`);
        }
      }
    } finally {
      backupDb.close();
    }

    if (mismatches.length > 0) {
      return {
        ok: false,
        statusCode: 500,
        error: `PostgreSQL copy completed, but the SQLite backup is incomplete: ${mismatches.join('; ')}.`,
      };
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      statusCode: 500,
      error: `PostgreSQL copy completed, but the SQLite backup is incomplete: ${errorMessage(error)}`,
    };
  }
}

async function copySqliteRowsToPostgres(
  sqliteDb: SqliteMigrationDatabase,
  db: DatabaseAdapter,
  expectedTreeNodeCount: number,
): Promise<MigrationCopyCounts> {
  return db.transaction(async (tx) => {
    // SQLite's zoneless timestamps are UTC. Explicit offsets still take precedence.
    await tx.query("SET LOCAL TIME ZONE 'UTC'");
    const users = await copyUsers(sqliteDb, tx);
    const agents = await copyAgents(sqliteDb, tx);
    const cards = await copyCards(sqliteDb, tx);
    const treeNodes = sqliteDb.prepare('SELECT * FROM tree_nodes ORDER BY created_at').all();
    const copiedTreeNodes = await copyTreeNodes(treeNodes, tx, expectedTreeNodeCount);
    const counts: MigrationCopyCounts = { users, agents, cards, tree_nodes: copiedTreeNodes };
    // A source file may predate the permission migrations.
    const sourceTables = new Set(sqliteDb.prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all().map((row) => row['name']));
    for (const table of permissionTables) {
      if (!sourceTables.has(table)) continue;
      const columns = permissionColumns[table];
      const history = table === "card_revisions";
      const rows = sqliteDb.prepare(`SELECT * FROM ${table}${history ? " ORDER BY seq" : ""}`).all();
      const offset = history && rows.length
        ? BigInt((await tx.query("SELECT COALESCE(MAX(seq), 0) AS last_seq FROM card_revisions")).rows[0]!["last_seq"] as string)
        : 0n;
      const copiedAt = new Date();
      const values = columns.map((_, index) => `$${index + 1}`).join(', ');
      for (const row of rows) {
        await tx.query(
          `INSERT INTO ${table} (${columns.map(name => name === "references" ? '"references"' : name).join(", ")}) VALUES (${values})
           ON CONFLICT (${permissionPrimaryKeys[table]}) DO NOTHING`,
          columns.map((column) => {
            const value = row[column];
            if (history && column === "seq") return (offset + BigInt(value as number)).toString();
            if (column === "deleted_at") return value ?? copiedAt;
            if (["everyone", "confirmed", "is_active", "is_symlink", "had_own_grants"].includes(column)) return Boolean(value);
            if (column === "references" || column === "tags") return value == null ? null : parseSqliteJsonArrayField(value);
            return column === "source" ? value ?? "manual" : value;
          }),
        );
      }
      counts[table] = rows.length;
      if (table === "card_revisions" && rows.length) {
        // Explicit sequence values do not advance PostgreSQL serials.
        await tx.query("SELECT setval(pg_get_serial_sequence('card_revisions', 'seq'), MAX(seq)) FROM card_revisions");
      }
    }
    return counts;
  });
}

async function copyUsers(sqliteDb: SqliteMigrationDatabase, tx: Queryable): Promise<number> {
  const users = sqliteDb.prepare('SELECT * FROM users ORDER BY created_at').all();
  for (const u of users) {
    const conflicts = await tx.query(
      'SELECT id FROM users WHERE email = $1 AND id <> $2',
      [u['email'], u['id']],
    );
    const seedId = conflicts.rows[0]?.['id'];
    // Free the email while keeping the seed's references valid until reassignment.
    if (seedId) {
      await tx.query("UPDATE users SET email = id::text || '@migration.invalid' WHERE id = $1", [seedId]);
    }
    await tx.query(
      `INSERT INTO users (id, email, display_name, role, is_active, created_at, access_scope, api_managed)
       VALUES ($1, $2, $3, $4, $5, $6, COALESCE($7, 'all'), COALESCE($8, false))
       ON CONFLICT (id) DO UPDATE SET access_scope = COALESCE($7, users.access_scope),
         api_managed = COALESCE($8, users.api_managed)`,
      [u['id'], u['email'], u['display_name'] ?? null, u['role'], Boolean(u['is_active']), u['created_at'], u['access_scope'] ?? null,
        u['api_managed'] == null ? null : Boolean(u['api_managed'])],
    );
    if (seedId) {
      for (const [table, column] of [
        ['agents', 'created_by'],
        ['agents', 'owner_user_id'],
        ['admin_keys', 'created_by'],
        ['branch_grants', 'user_id'],
        ['group_members', 'user_id'],
        ['user_identities', 'user_id'],
        ['cards', 'created_by_user_id'],
        ['cards', 'updated_by_user_id'],
        ['cards', 'last_checked_by_user_id'],
        ['card_revisions', 'actor_user_id'],
        ['card_revisions', 'author_user_id'],
        ['card_revisions', 'created_by_user_id'],
        ['card_revisions', 'last_checked_by_user_id'],
        ['move_requests', 'requested_by_user_id'],
        ['move_requests', 'decided_by_user_id'],
      ]) {
        await tx.query(`UPDATE ${table} SET ${column} = $1 WHERE ${column} = $2`, [u['id'], seedId]);
      }
      await tx.query('DELETE FROM users WHERE id = $1', [seedId]);
    }
  }
  return users.length;
}

async function copyAgents(sqliteDb: SqliteMigrationDatabase, tx: Queryable): Promise<number> {
  const agents = sqliteDb.prepare('SELECT * FROM agents ORDER BY created_at').all() as Array<Record<string, unknown> & Partial<AgentOwnership>>;
  for (const a of agents) {
    await tx.query(
      `INSERT INTO agents (id, agent_id, secret_hash, display_name, is_active, created_by, created_at, scope, access_scope, api_managed, owner_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, COALESCE($9, 'all'), COALESCE($10, false), $11)
       ON CONFLICT (id) DO UPDATE SET access_scope = COALESCE($9, agents.access_scope),
         api_managed = COALESCE($10, agents.api_managed), owner_user_id = COALESCE(EXCLUDED.owner_user_id, agents.owner_user_id)`,
      [
        a['id'],
        a['agent_id'],
        a['secret_hash'],
        a['display_name'] ?? null,
        Boolean(a['is_active']),
        a['created_by'] ?? null,
        a['created_at'],
        a['scope'] ?? 'write',
        a['access_scope'] ?? null,
        a['api_managed'] == null ? null : Boolean(a['api_managed']),
        a['owner_user_id'] ?? null,
      ],
    );
  }
  return agents.length;
}

async function copyCards(sqliteDb: SqliteMigrationDatabase, tx: Queryable): Promise<number> {
  const cards = sqliteDb.prepare('SELECT * FROM cards ORDER BY card_timestamp').all();
  for (const c of cards) {
    const refs = parseSqliteJsonArrayField(c['references']);
    const tags = parseSqliteJsonArrayField(c['tags']);
    await tx.query(
      `INSERT INTO cards (id, card_type, title, content, "references", tags, card_timestamp, content_timestamp, source_type, source_ref, source_snapshot, version, updated_at, created_by, updated_by, created_by_user_id, created_by_key_id, updated_by_user_id, updated_by_key_id,
        last_checked_at, last_checked_by_user_id, last_checked_by_key_id, dispute_state)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
       ON CONFLICT (id) DO NOTHING`,
      [
        c['id'],
        c['card_type'],
        c['title'],
        c['content'] ?? null,
        refs,
        tags,
        c['card_timestamp'],
        c['content_timestamp'] ?? null,
        c['source_type'] ?? null,
        c['source_ref'] ?? null,
        c['source_snapshot'] ?? null,
        c['version'] ?? 1,
        c['updated_at'],
        c['created_by'] ?? null,
        c['updated_by'] ?? null,
        c['created_by_user_id'] ?? null,
        c['created_by_key_id'] ?? null,
        c['updated_by_user_id'] ?? null,
        c['updated_by_key_id'] ?? null,
        c['last_checked_at'] ?? null,
        c['last_checked_by_user_id'] ?? null,
        c['last_checked_by_key_id'] ?? null,
        c['dispute_state'] ?? null,
      ],
    );
  }
  return cards.length;
}

async function copyTreeNodes(
  allNodes: TreeNodeRow[],
  tx: Queryable,
  expectedNodeCount: number,
): Promise<number> {
  const childrenByParent = groupNodesByParent(allNodes);
  const inserted = new Set<string>();
  const queue = [...(childrenByParent.get(null) ?? [])];

  while (queue.length > 0) {
    const node = queue.shift()!;
    const nodeId = String(node['id']);
    if (inserted.has(nodeId)) continue;

    await tx.query(
      `INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at, journal_limit)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (id) DO NOTHING`,
      [
        nodeId,
        node['card_id'],
        node['parent_node_id'] ?? null,
        toMigrationPositionKey(node['position']),
        Boolean(node['is_symlink']),
        node['created_at'],
        node['journal_limit'] ?? null,
      ],
    );

    inserted.add(nodeId);
    queue.push(...(childrenByParent.get(nodeId) ?? []));
  }

  if (inserted.size !== expectedNodeCount) {
    throw new Error(`Copied ${inserted.size} of ${expectedNodeCount} tree nodes.`);
  }
  return inserted.size;
}

function findUnreachableTreeNodes(allNodes: TreeNodeRow[]): TreeNodeRow[] {
  const childrenByParent = groupNodesByParent(allNodes);
  const reachable = new Set<string>();
  const queue = [...(childrenByParent.get(null) ?? [])];

  while (queue.length > 0) {
    const node = queue.shift()!;
    const nodeId = String(node['id']);
    if (reachable.has(nodeId)) continue;
    reachable.add(nodeId);
    queue.push(...(childrenByParent.get(nodeId) ?? []));
  }

  return allNodes.filter((node) => !reachable.has(String(node['id'])));
}

function groupNodesByParent(allNodes: TreeNodeRow[]): Map<string | null, TreeNodeRow[]> {
  const childrenByParent = new Map<string | null, TreeNodeRow[]>();
  for (const node of allNodes) {
    const parentId = (node['parent_node_id'] ?? null) as string | null;
    const siblings = childrenByParent.get(parentId) ?? [];
    siblings.push(node);
    childrenByParent.set(parentId, siblings);
  }
  return childrenByParent;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
