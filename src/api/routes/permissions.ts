import { changeAdminKey, createAdminKey, listAdminKeys } from "../../db/queries/admin-keys.js";
import { lockActiveAdminChanges } from "../../db/queries/users.js";
import { permissionMutation } from "../../services/history/writer.js";
import { recordPermission } from "../../services/history/writer.js";
import type { FastifyPluginAsync } from 'fastify';
import { z } from 'zod';
import { getDb } from '../../db/client.js';
import { listGrantAncestors, listPermissionBranches, listPermissionSubjects, permissionBranchExists, permissionSubjectExists, setAccessScope, writeBranchGrant } from '../../db/queries/permissions.js';
import { explainNodeAccess } from '../../services/access/branch-access.js';
import { requireRole } from '../config/policy.js';
import { closePermissionEventConnections } from './events.js';

const id = z.string().uuid();
const name = z.string().trim().min(1).max(200);
const change = z.discriminatedUnion('action', [
  z.object({ action: z.literal('scope'), subject: z.enum(['user', 'key']), id, scope: z.enum(['all', 'branches']), confirm: z.boolean().optional() }),
  z.object({ action: z.literal('grant'), subject: z.enum(['user', 'key', 'group', 'everyone']), id: id.optional(), nodeId: id, level: z.enum(['none', 'read', 'write']).nullable() }),
  z.object({ action: z.literal('createGroup'), name }),
  z.object({ action: z.literal('renameGroup'), id, name }),
  z.object({ action: z.literal('deleteGroup'), id }),
  z.object({ action: z.literal('membership'), id, userId: id, member: z.boolean() }),
]);

export const permissionsRoutes: FastifyPluginAsync = async (app) => {
  app.addHook('preHandler', async (req, reply) => {
    if (req.headers["x-api-key"] || (req.jwtUser?.id === 'bypass' && req.headers.authorization)) {
      return reply.code(401).send({ error: 'User authentication required' });
    }
    requireRole(req, reply, 'admin');
  });

  app.get('/api/config/admin-keys', async (req, reply) => {
    if (req.jwtUser?.id === 'bypass') return reply.code(401).send({ error: 'Admin sign-in required' });
    return listAdminKeys(getDb());
  });
  app.post('/api/config/admin-keys', async (req, reply) => {
    if (req.jwtUser?.id === 'bypass') return reply.code(401).send({ error: 'Admin sign-in required' });
    const input = z.object({ name }).strict().safeParse(req.body);
    if (!input.success) return reply.code(400).send({ error: 'Invalid key name' });
    const key = await permissionMutation(getDb(), 'create_admin_key', req.mutationCaller,
      tx => createAdminKey(tx, input.data.name, req.jwtUser!.id),
      key => ({ id: key.id, name: key.name }));
    return reply.header('Cache-Control', 'no-store').code(201).send(key);
  });
  app.patch('/api/config/admin-keys/:id', async (req, reply) => {
    if (req.jwtUser?.id === 'bypass') return reply.code(401).send({ error: 'Admin sign-in required' });
    const target = z.object({ id }).safeParse(req.params);
    const input = z.object({ name: name.optional(), is_active: z.literal(false).optional() }).strict()
      .refine(change => Object.keys(change).length > 0).safeParse(req.body);
    if (!input.success || !target.success) return reply.code(400).send({ error: 'Invalid key change' });
    const key = await permissionMutation(getDb(), 'change_admin_key', req.mutationCaller,
      tx => changeAdminKey(tx, target.data.id, input.data),
      key => ({ id: key.id, ...input.data }));
    if (!key) return reply.code(404).send({ error: 'Admin key not found' });
    return key;
  });

  app.get('/api/config/permissions', async () => {
    const db = getDb();
    const [subjects, branches] = await Promise.all([listPermissionSubjects(db), listGrantAncestors(db)]);
    return { ...subjects, branches };
  });

  app.get<{ Querystring: { parent?: string } }>('/api/config/permissions/branches', async (req, reply) => {
    const parent = id.optional().safeParse(req.query.parent);
    if (!parent.success) return reply.code(400).send({ error: 'Invalid branch' });
    return listPermissionBranches(getDb(), parent.data ?? null);
  });

  app.get<{ Params: { nodeId: string } }>('/api/config/permissions/reach/:nodeId', async (req, reply) => {
    const node = id.safeParse(req.params.nodeId);
    if (!node.success) return reply.code(400).send({ error: 'Invalid branch' });
    const db = getDb();
    const data = await listPermissionSubjects(db);
    if (!await permissionBranchExists(db, node.data)) {
      return reply.code(404).send({ error: 'Branch not found' });
    }
    const callers = [
      ...data.people.map(person => ({
        ...person, subject: 'user' as const, accessScope: person.role === 'admin' ? 'all' as const : person.access_scope,
        canWrite: person.role !== 'viewer',
      })),
      ...data.keys.map(key => ({
        ...key, subject: 'key' as const, accessScope: key.access_scope, canWrite: key.scope === 'write',
      })),
    ];
    return Promise.all(callers.map(async caller => ({
      id: caller.id, name: caller.name, subject: caller.subject,
      identifier: 'email' in caller ? caller.email : caller.agent_id,
      ...await explainNodeAccess(db, caller, node.data),
    })));
  });

  app.post('/api/config/permissions', async (req, reply) => {
    const parsed = change.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send({ error: 'Invalid permissions change' });
    const input = parsed.data;
    const { action: _action, ...values } = input;
    const detail: Record<string, unknown> = values;
    delete detail.confirm;
    const disconnect: Array<string | undefined> = [];
    const database = getDb();
    const failure = await database.transaction(async db => {
      await lockActiveAdminChanges(database, db);
      switch (input.action) {
        case 'scope':
          if (input.scope === 'all' && input.confirm !== true) {
            return { status: 400, error: 'Confirm whole-tree access' };
          }
          if (!await setAccessScope(db, input.subject, input.id, input.scope)) {
            return { status: 404, error: 'Key or non-Admin person not found' };
          }
          if (input.subject === 'user') disconnect.push(input.id);
          break;
        case 'grant': {
          if ((input.subject === 'everyone' ? input.id !== undefined : input.id === undefined) ||
              (input.subject === 'everyone' && input.level === 'write')) {
            return { status: 400, error: 'Invalid grant subject or level' };
          }
          if (!await permissionBranchExists(db, input.nodeId) ||
              (input.subject !== 'everyone' && !await permissionSubjectExists(db, input.subject, input.id!))) {
            return { status: 404, error: 'Branch or subject not found' };
          }
          await writeBranchGrant(db, input.nodeId, input.subject, input.id, input.level, "manual");
          if (input.subject === 'user') disconnect.push(input.id);
          if (input.subject === 'everyone') disconnect.push(undefined);
          if (input.subject === 'group') {
            const members = await db.query<{ user_id: string }>('SELECT user_id FROM group_members WHERE group_id = $1', [input.id]);
            for (const member of members.rows) disconnect.push(member.user_id);
          }
          break;
        }
        case 'createGroup': {
          const groupId = crypto.randomUUID();
          await db.query('INSERT INTO groups (id, name) VALUES ($1, $2)', [groupId, input.name]);
          detail.id = groupId;
          break;
        }
        case 'renameGroup':
          await db.query('UPDATE groups SET name = $1 WHERE id = $2', [input.name, input.id]);
          break;
        case 'deleteGroup': {
          const members = await db.query<{ user_id: string }>('SELECT user_id FROM group_members WHERE group_id = $1', [input.id]);
          await db.query('DELETE FROM groups WHERE id = $1', [input.id]);
          for (const member of members.rows) disconnect.push(member.user_id);
          break;
        }
        case 'membership':
          if (input.member) {
            const result = await db.query(
              `INSERT INTO group_members (group_id, user_id)
               SELECT g.id, u.id FROM groups g CROSS JOIN users u WHERE g.id = $1 AND u.id = $2
               ON CONFLICT DO NOTHING RETURNING group_id`,
              [input.id, input.userId],
            );
            if (!result.rows.length) return { status: 409, error: 'Group or person unavailable, or already a member' };
          } else {
            await db.query('DELETE FROM group_members WHERE group_id = $1 AND user_id = $2', [input.id, input.userId]);
            disconnect.push(input.userId);
          }
          break;
      }
      await recordPermission(db, input.action, req.mutationCaller, input.action === "grant" ? input.nodeId : undefined, detail);
      return null;
    });
    if (failure) return reply.code(failure.status).send({ error: failure.error });
    for (const userId of disconnect) closePermissionEventConnections(userId);
    return reply.code(204).send();
  });
};
