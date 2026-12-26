import { permissionMutation, recordPermission } from "../../services/history/writer.js";
import { FastifyPluginAsync } from 'fastify';
import type { FastifyReply, FastifyRequest } from 'fastify';
import { fileURLToPath } from 'url';
import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';
import bcrypt from 'bcryptjs';
import Database from 'better-sqlite3';
import pg from 'pg';
import { z } from 'zod';
import { setPendingRestart } from '../state.js';
import { agentKeyVerifier } from '../agent-key-auth.js';
import { mapPostgresConnectionError } from '../config/db-test.js';
import { isDbOwnedConfigEnvKey, parseConfigEnvContent, updateConfigEnvContent } from '../config/env-file.js';
import { checkSaveKeepsStartupValid, STARTUP_WOULD_FAIL } from '../config/save-guard.js';
import {
  migrateSqliteToPostgres,
  type ConfigMigrationServiceDeps,
  type SqliteMigrationDatabase,
} from '../config/migration-service.js';
import { agentToPublic, isAdminRemovalChange, requireRole, wouldRemoveLastAdmin } from '../config/policy.js';
import { getDb } from '../../db/client.js';
import type { DatabaseAdapter } from '../../db/adapter.js';
import {
  listUsers,
  insertUser,
  findUserById,
  updateUserRole,
  updateUserActive,
  countAdmins,
  lockActiveAdminChanges,
} from '../../db/queries/users.js';
import {
  listAgents,
  insertAgent,
  updateAgentSecret,
  updateAgentSettings,
} from '../../db/queries/agents.js';
import type { AgentScope, UserRole } from '../../shared/types.js';
import { closeUserEventConnections } from './events.js';

export type MigrationRouteDeps = Omit<ConfigMigrationServiceDeps, 'db'> & {
  getDb(): DatabaseAdapter;
};

const userUpdateSchema = z.object({
  role: z.enum(['admin', 'editor', 'viewer']).optional(),
  is_active: z.boolean().optional(),
});

const defaultMigrationRouteDeps: MigrationRouteDeps = {
  getDb,
  getSqlitePath: () => process.env['SQLITE_PATH'] ?? path.join(process.cwd(), 'atom.db'),
  existsSync: fs.existsSync,
  checkpointSqlite: (sqlitePath) => {
    const sqliteDb = new Database(sqlitePath);
    try {
      const result = sqliteDb.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number }>;
      return { busy: Number(result[0]?.busy ?? 0) };
    } finally {
      sqliteDb.close();
    }
  },
  openSqliteReadonly: (sqlitePath) => new Database(sqlitePath, { readonly: true }) as SqliteMigrationDatabase,
  renameSync: fs.renameSync,
};

export function createMigrateToPgHandler(
  deps: MigrationRouteDeps = defaultMigrationRouteDeps,
): (req: FastifyRequest, reply: FastifyReply) => Promise<unknown> {
  return async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const result = await migrateSqliteToPostgres({
      db: deps.getDb(),
      getSqlitePath: deps.getSqlitePath,
      existsSync: deps.existsSync,
      checkpointSqlite: deps.checkpointSqlite,
      openSqliteReadonly: deps.openSqliteReadonly,
      renameSync: deps.renameSync,
    });
    if (result.ok) {
      return reply.send({ ok: true, message: 'Migration completed. SQLite file renamed to .deprecated.' });
    }
    if (result.statusCode >= 500) req.log.error({ error: result.error }, 'config migration to PostgreSQL failed');
    return reply.code(result.statusCode).send({ error: result.error });
  };
}

export const configRoutes: FastifyPluginAsync = async (app) => {
  // ── Users ─────────────────────────────────────────────────────────────────

  // GET /api/config/users — list users (admin only)
  app.get('/api/config/users', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const users = await listUsers(getDb());
    return reply.send(users);
  });

  app.get('/api/config/oidc-links', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const result = await getDb().query("SELECT issuer, subject, email FROM user_identities JOIN users ON users.id = user_id WHERE confirmed = FALSE ORDER BY email");
    return reply.send(result.rows);
  });

  app.post('/api/config/oidc-links', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const body = req.body as Record<string, unknown> | null;
    const issuer = body?.['issuer'];
    const subject = body?.['subject'];
    const confirm = body?.['confirm'];
    if (typeof issuer !== 'string' || typeof subject !== 'string' || typeof confirm !== 'boolean') {
      return reply.code(400).send({ error: 'Invalid link decision' });
    }
    const changed = await permissionMutation(getDb(), confirm ? "confirm_account_link" : "reject_account_link",
      req.mutationCaller, async tx => {
        const result = await tx.query<{ user_id: string }>(confirm
          ? 'UPDATE user_identities SET confirmed = TRUE WHERE issuer = $1 AND subject = $2 AND confirmed = FALSE RETURNING user_id'
          : 'DELETE FROM user_identities WHERE issuer = $1 AND subject = $2 AND confirmed = FALSE RETURNING user_id',
        [issuer, subject]);
        return result.rows[0] ?? null;
      }, link => ({ id: link.user_id, confirmed: confirm }));
    return changed ? reply.send({ ok: true }) : reply.code(404).send({ error: 'Pending link not found' });
  });

  // POST /api/config/users — create user (admin only)
  app.post<{ Body: { email: string; display_name?: string; role: UserRole } }>(
    '/api/config/users',
    async (req, reply) => {
      if (!requireRole(req, reply, 'admin')) return;
      const { email, display_name, role } = req.body;
      if (!email || !role) {
        return reply.code(400).send({ error: 'email and role are required' });
      }
      const user = await permissionMutation(getDb(), "create_user", req.mutationCaller,
        tx => insertUser(tx, { email, display_name, role }),
        user => ({ id: user.id, email, display_name, role }));
      return reply.code(201).send(user);
    }
  );

  // PATCH /api/config/users/:id — update user role/active (admin only)
  app.patch<{
    Params: { id: string };
    Body: { role?: UserRole; is_active?: boolean };
  }>('/api/config/users/:id', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const parsedChanges = userUpdateSchema.safeParse(req.body);
    if (!parsedChanges.success) {
      return reply.code(400).send({ error: 'Invalid user update' });
    }

    const db = getDb();
    const { id } = req.params;
    const { role, is_active } = parsedChanges.data;

    const result = await db.transaction(async (tx) => {
      await lockActiveAdminChanges(db, tx);

      const targetUser = await findUserById(tx, id);
      if (!targetUser) return { kind: 'not_found' as const };

      const userChanges = { role, is_active };
      if (isAdminRemovalChange(targetUser, userChanges)) {
        if (wouldRemoveLastAdmin(targetUser, userChanges, await countAdmins(tx))) {
          return { kind: 'last_admin' as const };
        }
      }

      let updated = targetUser;
      if (role !== undefined) {
        const r = await updateUserRole(tx, id, role);
        if (r) updated = r;
      }
      if (is_active !== undefined) {
        const r = await updateUserActive(tx, id, is_active);
        if (r) updated = r;
      }
      if (role !== undefined || is_active !== undefined) await recordPermission(tx, 'update_user', req.mutationCaller, undefined, { id, role, is_active });
      return { kind: 'updated' as const, user: updated, previous: targetUser };
    });

    if (result.kind === 'not_found') {
      return reply.code(404).send({ error: 'User not found' });
    }
    if (result.kind === 'last_admin') {
      return reply.code(400).send({ error: 'Cannot remove the last admin' });
    }

    const updated = result.user;
    const targetUser = result.previous;
    if (updated.role !== targetUser.role || (targetUser.is_active && !updated.is_active)) {
      closeUserEventConnections(id);
    }
    return reply.send(updated);
  });

  // ── Agents ────────────────────────────────────────────────────────────────

  // GET /api/config/agents — list agents (admin or editor)
  app.get('/api/config/agents', async (req, reply) => {
    if (!requireRole(req, reply, 'editor')) return;
    const agents = await listAgents(getDb());
    return reply.send(agents.map(agentToPublic));
  });

  // POST /api/config/agents — create agent (admin only), returns secret once
  app.post<{ Body: { agent_id: string; display_name?: string; scope?: AgentScope; access_scope?: 'all' | 'branches' } }>(
    '/api/config/agents',
    async (req, reply) => {
      if (!requireRole(req, reply, 'admin')) return;
      const { agent_id, display_name, scope, access_scope = 'all' } = req.body;
      if (access_scope !== 'all' && access_scope !== 'branches') return reply.code(400).send({ error: 'Invalid access scope' });
      if (!agent_id) {
        return reply.code(400).send({ error: 'agent_id is required' });
      }
      if (scope !== undefined && scope !== 'read' && scope !== 'write') {
        return reply.code(400).send({ error: 'scope must be read or write' });
      }

      if ((await listAgents(getDb())).some((existing) => existing.agent_id === agent_id)) {
        return reply.code(409).send({ error: `agent_id already exists: ${agent_id}`, code: "ALREADY_EXISTS" });
      }

      const plainSecret = randomBytes(32).toString('hex');
      const secretHash = await bcrypt.hash(plainSecret, 10);
      const agent = await permissionMutation(getDb(), "create_key", req.mutationCaller, tx => insertAgent(tx, {
        agent_id,
        secret_hash: secretHash,
        display_name,
        scope,
        access_scope,
        created_by: req.jwtUser!.id === 'bypass' ? undefined : req.jwtUser!.id,
      }), created => ({
        id: created.id, agent_id: created.agent_id, display_name: created.display_name,
        scope: created.scope, access_scope: created.access_scope,
      }));
      agentKeyVerifier.clear();
      return reply.code(201).send({
        ...agentToPublic(agent),
        secret: plainSecret,
      });
    }
  );

  // POST /api/config/agents/:id/reissue — reissue secret (admin only)
  app.post<{ Params: { id: string } }>(
    '/api/config/agents/:id/reissue',
    async (req, reply) => {
      if (!requireRole(req, reply, 'admin')) return;
      const { id } = req.params;

      const plainSecret = randomBytes(32).toString('hex');
      const secretHash = await bcrypt.hash(plainSecret, 10);
      const agent = await permissionMutation(getDb(), "reissue_key", req.mutationCaller,
        tx => updateAgentSecret(tx, id, secretHash), () => ({ id, credential_rotated: true }));
      if (!agent) {
        const owned = await getDb().query("SELECT id FROM agents WHERE id = $1 AND owner_user_id IS NOT NULL", [id]);
        if (owned.rows.length) return reply.code(403).send({ error: 'Use the admin API to reissue an owner-bound key' });
        return reply.code(404).send({ error: 'Agent not found' });
      }
      agentKeyVerifier.clear();

      return reply.send({
        ...agentToPublic(agent),
        secret: plainSecret,
      });
    }
  );

  app.delete<{ Params: { id: string } }>('/api/config/agents/:id', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const { id } = req.params;
    const deleted = await permissionMutation(getDb(), "delete_key", req.mutationCaller, async tx => {
      const { rows } = await tx.query(
        "DELETE FROM agents WHERE id = $1 AND owner_user_id IS NOT NULL RETURNING id, agent_id, display_name AS name, owner_user_id", [id]);
      return rows[0];
    }, key => key);
    if (!deleted) {
      const existing = await getDb().query("SELECT id FROM agents WHERE id = $1", [id]);
      if (existing.rows.length) return reply.code(409).send({ error: "Only keys with an owner can be deleted" });
      return reply.code(404).send({ error: "Key not found" });
    }
    agentKeyVerifier.clear();
    return reply.code(204).send();
  });

  // PATCH /api/config/agents/:id — update agent (admin only)
  app.patch<{
    Params: { id: string };
    Body: { is_active?: boolean; scope?: AgentScope };
  }>('/api/config/agents/:id', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;
    const db = getDb();
    const { id } = req.params;
    const { is_active, scope } = req.body;

    if (is_active === undefined && scope === undefined) {
      return reply.code(400).send({ error: 'No updatable fields provided' });
    }
    if (is_active !== undefined && typeof is_active !== 'boolean') {
      return reply.code(400).send({ error: 'is_active must be a boolean' });
    }
    if (scope !== undefined && scope !== 'read' && scope !== 'write') {
      return reply.code(400).send({ error: 'scope must be read or write' });
    }
    const agent = await permissionMutation(db, "update_key", req.mutationCaller,
      tx => updateAgentSettings(tx, id, { is_active, scope }), () => ({ id, is_active, scope }));
    if (!agent) return reply.code(404).send({ error: 'Agent not found' });
    agentKeyVerifier.clear();
    return reply.send(agentToPublic(agent));
  });

  // ── Database Info ─────────────────────────────────────────────────────────

  // GET /api/config/db-info — current DB mode & SQLite file status (editor+)
  app.get('/api/config/db-info', async (req, reply) => {
    if (!requireRole(req, reply, 'editor')) return;
    const db = getDb();
    const sqlitePath = process.env['SQLITE_PATH'] ?? path.join(process.cwd(), 'atom.db');
    return reply.send({
      dbType: db.dbType,
      sqliteFile: sqlitePath,
      sqliteFileExists: fs.existsSync(sqlitePath),
      deprecatedFileExists: fs.existsSync(sqlitePath + '.deprecated'),
    });
  });

  // POST /api/config/migrate-to-pg — one-shot SQLite → PostgreSQL migration (admin only)
  app.post('/api/config/migrate-to-pg', createMigrateToPgHandler());

  // .env file path — same as dotenv config in index.ts (3 levels up from routes/)
  const __cfgDirname = path.dirname(fileURLToPath(import.meta.url));
  const envFilePath = path.join(__cfgDirname, '../../../.env');

  // GET /api/config/env — admin only — returns .env key-value pairs (secrets masked)
  app.get('/api/config/env', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;

    try {
      if (!fs.existsSync(envFilePath)) return reply.send({});
      const content = fs.readFileSync(envFilePath, 'utf-8');
      const result = parseConfigEnvContent(content);
      return reply.send(result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      req.log.error({ err }, 'Failed to read .env');
      return reply.code(500).send({ error: `Failed to read .env: ${message}` });
    }
  });

  // PUT /api/config/env — admin only — updates .env file preserving comments and order
  app.put<{ Body: { key: string; value: string }[] }>('/api/config/env', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;

    const entries = req.body;
    if (!Array.isArray(entries) || entries.some((e) => !e || typeof e.key !== 'string' || typeof e.value !== 'string' || !e.key)) {
      return reply.code(400).send({ error: 'Body must be an array of { key, value }' });
    }
    if (entries.some((entry) => isDbOwnedConfigEnvKey(entry.key))) {
      return reply.code(400).send({ error: { code: 'OPENAI_KEY_DB_ONLY' } });
    }

    try {
      const content = fs.existsSync(envFilePath) ? fs.readFileSync(envFilePath, 'utf-8') : '';
      const nextContent = updateConfigEnvContent(content, entries);
      const verdict = checkSaveKeepsStartupValid(envFilePath, nextContent);
      if (!verdict.ok) {
        req.log.warn({ reason: verdict.reason, keys: verdict.keys }, 'env save rejected: the server would not start with these settings');
        return reply.code(400).send({ error: verdict.error, code: STARTUP_WOULD_FAIL, reason: verdict.reason, keys: verdict.keys });
      }
      fs.writeFileSync(envFilePath, nextContent, 'utf-8');
      setPendingRestart(true);
      return reply.send({ ok: true });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      req.log.error({ err }, 'Failed to write .env');
      return reply.code(500).send({ error: `Failed to write .env: ${message}` });
    }
  });

  // POST /api/config/db-test — admin only — test PostgreSQL connection
  app.post<{ Body: { connectionString: string } }>('/api/config/db-test', async (req, reply) => {
    if (!requireRole(req, reply, 'admin')) return;

    const { connectionString } = req.body;
    if (!connectionString) {
      return reply.code(400).send({ ok: false, error: 'connectionString is required' });
    }

    const pool = new pg.Pool({ connectionString, connectionTimeoutMillis: 5000 });
    try {
      const client = await pool.connect();
      await client.query('SELECT 1');
      client.release();
      await pool.end();
      return reply.send({ ok: true });
    } catch (err: unknown) {
      await pool.end().catch(() => {});
      const errorMsg = mapPostgresConnectionError(err);
      return reply.send({ ok: false, error: errorMsg });
    }
  });
};
