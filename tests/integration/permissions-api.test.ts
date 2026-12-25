import Fastify from 'fastify';
import { SignJWT } from 'jose';
import { once } from 'node:events';
import http from 'node:http';
import { authMiddleware } from '../../src/api/middleware/auth.js';
import { configRoutes } from '../../src/api/routes/config.js';
import { cardApiRoutes } from "../../src/api/routes/card_api.js";
import { eventsRoutes } from '../../src/api/routes/events.js';
import { mcpRoutes } from '../../src/api/routes/mcp.js';
import { permissionsRoutes } from '../../src/api/routes/permissions.js';
import { treeRoutes } from '../../src/api/routes/tree.js';
import { setDb } from '../../src/db/client.js';
import { insertUser, updateUserRole, type User } from '../../src/db/queries/users.js';
import { createCard } from '../../src/services/card.service.js';
import { withMigration017 } from './migration-018-fixture.js';

const url = '/api/config/permissions';
const jwtSecret = 'test-only-permissions-api-secret';
const headers = async (user: User) => ({
  authorization: 'Bearer ' + await new SignJWT({ id: user.id, email: user.email, role: user.role })
    .setProtectedHeader({ alg: 'HS256' }).setExpirationTime('1h').sign(new TextEncoder().encode(jwtSecret)),
});

describe.each(['postgres', 'sqlite'] as const)('permissions API on %s', backend => {
  test('limits people and keys, explains grants, closes streams and enforces MCP visibility', async () => {
    const env = process.env;
    process.env = { ...env, JWT_SECRET: jwtSecret, GOOGLE_CLIENT_ID: 'fixture' };
    delete process.env.AUTH_BYPASS;
    delete process.env.DASHBOARD_ADMIN_PASSWORD;
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const admin = await insertUser(db, { email: 'admin@example.test', role: 'admin' });
        const editor = await insertUser(db, { email: 'editor@example.test', role: 'editor' });
        const app = Fastify();
        app.addHook('preHandler', authMiddleware);
        await app.register(configRoutes);
        await app.register(cardApiRoutes);
        await app.register(permissionsRoutes);
        await app.register(treeRoutes);
        await app.register(eventsRoutes);
        await app.register(mcpRoutes, { neighborService: {
          get: async () => ({ statusCode: 503, body: { error: { code: 'INDEX_UNAVAILABLE' } } }),
          waitForLoad: async () => undefined,
        } });
        const adminHeaders = await headers(admin);
        const editorHeaders = await headers(editor);
        const get = (path = url, requestHeaders = adminHeaders) => app.inject({ url: path, headers: requestHeaders });
        const post = (path: string, payload: object) => app.inject({ method: 'POST', url: path, headers: adminHeaders, payload });
        const change = async (payload: object) => expect((await post(url, payload)).statusCode).toBe(204);
        try {
          const card = async (title: string, parent_node_id: string | null = null) =>
            (await createCard({ title, content: title, card_type: 'knowledge', parent_node_id })).node_id;
          const root = await card('Fixture allowed branch');
          const visible = await card('Fixture visible child', root);
          const hidden = await card('Fixture hidden exception', root);
          const outside = await card('Fixture outside branch');
          const branches = (await get('/api/config/permissions/branches')).json();
          expect(branches.find((node: { id: string }) => node.id === root)?.has_children).toBe(true);
          expect(branches.find((node: { id: string }) => node.id === outside)?.has_children).toBe(false);
          const rootChildren = (await get('/api/config/permissions/branches?parent=' + root)).json();
          expect(rootChildren.find((node: { id: string }) => node.id === visible)?.has_children).toBe(false);
          expect((await get(url, editorHeaders)).statusCode).toBe(403);
          const created = await post('/api/config/agents', { agent_id: 'permissions-fixture', scope: 'write', access_scope: 'branches' });
          expect(created.statusCode).toBe(201);
          const key = created.json();
          const keyHeaders = { 'x-api-key': key.secret };
          const listed = (await get()).json();
          expect(listed.people.find((person: { id: string }) => person.id === editor.id).api_managed).toBe(false);
          expect(listed.keys.find((item: { id: string }) => item.id === key.id).api_managed).toBe(false);
          await db.query('UPDATE users SET api_managed = TRUE WHERE id = $1', [editor.id]);
          expect((await get()).json().people.find((person: { id: string }) => person.id === editor.id).api_managed).toBe(true);
          expect((await app.inject({ url, headers: keyHeaders })).statusCode).toBe(401);
          const legacy = await post('/api/config/agents', { agent_id: 'legacy-fixture' });
          expect(legacy.statusCode).toBe(201);
          const listRoots = async (secret: string) => (await app.inject({ url: '/api/tree', headers: { 'x-api-key': secret } })).json();
          expect((await listRoots(legacy.json().secret)).map((node: { id: string }) => node.id)).toContain(outside);
          expect(await listRoots(key.secret)).toEqual([]);
          const grant = (subject: string, nodeId: string, level: string | null, id?: string) =>
            change({ action: 'grant', subject, id, nodeId, level });
          await grant('key', root, 'write', key.id);
          const before = (await get()).json();
          const forbidden = await app.inject({
            method: 'POST', url, headers: editorHeaders,
            payload: { action: 'grant', subject: 'key', id: key.id, nodeId: root, level: 'none' },
          });
          expect(forbidden.statusCode).toBe(403);
          expect((await get()).json()).toEqual(before);
          await grant('key', hidden, 'none', key.id);
          const call = async (name: string, args: object) => {
            const response = await app.inject({
              method: 'POST', url: '/mcp',
              headers: { ...keyHeaders, accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2025-03-26' },
              payload: { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } },
            });
            expect(response.statusCode).toBe(200);
            const event = response.body.split('\n').find(line => line.startsWith('data: '));
            const result = JSON.parse(event ? event.slice(6) : response.body).result;
            expect(result.isError).toBeFalsy();
            return JSON.stringify(result);
          };
          for (const [tool, args] of [
            ['list_children', { parent_node_id: root }],
            ['search_cards', { query: 'Fixture', engine: 'bm25' }],
            ['compile_subtree', { node_id: root }],
          ] as const) {
            const result = await call(tool, args);
            expect(result).toContain('Fixture visible child');
            expect(result).not.toMatch(/Fixture hidden exception|Fixture outside branch/);
          }
          await grant('key', hidden, null, key.id);
          await grant('key', root, null, key.id);
          expect(await listRoots(key.secret)).toEqual([]);
          expect((await post(url, { action: 'scope', subject: 'key', id: key.id, scope: 'all' })).statusCode).toBe(400);
          expect(await listRoots(key.secret)).toEqual([]);
          await change({ action: 'scope', subject: 'key', id: key.id, scope: 'all', confirm: true });
          expect((await listRoots(key.secret)).map((node: { id: string }) => node.id)).toContain(outside);

          const host = await app.listen({ host: '127.0.0.1', port: 0 });
          const connection = http.get(host + '/events', { headers: editorHeaders });
          const [stream] = await once(connection, 'response');
          stream.resume();
          try {
            expect(stream.statusCode).toBe(200);
            const closed = once(stream, 'end');
            await change({ action: 'scope', subject: 'user', id: editor.id, scope: 'branches' });
            await closed;
            expect((await post(url, { action: "scope", subject: "user", id: admin.id, scope: "branches" })).statusCode).toBe(404);
            expect((await get("/tree", editorHeaders)).json()).toEqual([]);
            await updateUserRole(db, editor.id, 'admin');
            expect((await get("/tree", editorHeaders)).json().map((node: { id: string }) => node.id)).toContain(outside);
            await updateUserRole(db, editor.id, 'editor');
            expect((await get("/tree", editorHeaders)).json()).toEqual([]);
          } finally {
            connection.destroy();
          }

          await grant('user', visible, 'none', editor.id);
          await change({ action: 'createGroup', name: 'Fixture group' });
          const [group] = (await get()).json().groups;
          await change({ action: 'renameGroup', id: group.id, name: 'Readers' });
          await change({ action: 'membership', id: group.id, userId: editor.id, member: true });
          await grant('group', root, 'write', group.id);
          const reach = async (nodeId: string) => (await get(url + '/reach/' + nodeId)).json()
            .find((subject: { id: string }) => subject.id === editor.id);
          expect(await reach(visible)).toMatchObject({ level: 'write', grants: [{ subject_kind: 'group', subject_id: group.id, grant_node_id: root }] });
          await change({ action: 'deleteGroup', id: group.id });
          expect(await reach(visible)).toMatchObject({ level: 'none' });
          await grant('everyone', root, 'read');
          await grant('everyone', hidden, 'none');
          expect(await reach(visible)).toMatchObject({ level: 'read', grants: [{ subject_kind: 'everyone', grant_node_id: root }] });
          expect(await reach(hidden)).toMatchObject({ level: 'none' });
          const grants = (await get()).json().grants as Array<{
            user_id: string | null; key_id: string | null; group_id: string | null; everyone: unknown;
          }>;
          const everyoneGrants = grants.filter(grant => grant.user_id === null && grant.key_id === null && grant.group_id === null);
          expect(everyoneGrants.length).toBeGreaterThan(0);
          expect(everyoneGrants.every(grant => grant.everyone === true)).toBe(true);
          const subjectGrants = grants.filter(grant => grant.user_id !== null || grant.key_id !== null || grant.group_id !== null);
          expect(subjectGrants.length).toBeGreaterThan(0);
          expect(subjectGrants.every(grant => grant.everyone === false)).toBe(true);
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = env;
    }
  });
});
