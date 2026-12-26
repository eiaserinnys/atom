import { listMoveRequests } from "../../src/services/move-request.service.js";
import { jest } from "@jest/globals";
import { createHistoryQueue } from "../../src/services/history/writer.js";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { SignJWT } from "jose";
import { withMigration017 } from "./migration-018-fixture.js";
import { authMiddleware } from "../../src/api/middleware/auth.js";
import { agentKeyVerifier, resolveAgentKey } from "../../src/api/agent-key-auth.js";
import { adminRoutes } from "../../src/api/routes/admin.js";
import { configRoutes } from "../../src/api/routes/config.js";
import { cardApiRoutes } from "../../src/api/routes/card_api.js";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { eventsRoutes, projectEvent } from "../../src/api/routes/events.js";
import { searchRoutes } from "../../src/api/routes/search.js";
import { mcpRoutes } from "../../src/api/routes/mcp.js";
import { setDb } from "../../src/db/client.js";
import { createAdminKey } from "../../src/db/queries/admin-keys.js";
import { insertUser } from "../../src/db/queries/users.js";
import { listPermissionSubjects, permissionSubjectExists, setAccessScope, writeBranchGrant } from "../../src/db/queries/permissions.js";
import { moveNode, deleteNode } from "../../src/services/tree.service.js";
import { createCard } from "../../src/services/card.service.js";
import type { BranchCaller } from "../../src/services/access/branch-access.js";

describe.each(["postgres", "sqlite"] as const)("owner-bound keys on %s", backend => {
  test("keeps actor and author identities on create, edit, move and delete", async () => {
    const prior = process.env;
    const jwt = "revision-fixture";
    process.env = { ...prior, JWT_SECRET: jwt };
    delete process.env.DASHBOARD_ADMIN_PASSWORD;
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const app = Fastify();
        let actor: BranchCaller | undefined;
        app.addHook("onResponse", async req => { actor = req.mutationCaller; });
        await app.register(cardApiRoutes);
        await app.register(cardRoutes);
        await app.register(adminRoutes, { prefix: "/api/admin/v1" });
        try {
          const user = await insertUser(db, { email: "author@example.test", role: "editor" });
          const token = await new SignJWT({ id: user.id }).setProtectedHeader({ alg: "HS256" })
            .setExpirationTime("1h").sign(new TextEncoder().encode(jwt));
          const admin = await createAdminKey(db, "Test", null);
          async function issue(agent_id: string, access: object) {
            const res = await app.inject({ method: "POST", url: "/api/admin/v1/keys",
              headers: { authorization: "Bearer " + admin.secret },
              payload: { agent_id, name: agent_id, scope: "write", ...access } });
            expect(res.statusCode).toBe(201);
            return res.json<{ id: string; secret: string }>();
          }
          const personal = await issue("personal", { owner_user_id: user.id });
          const owned = await createCard({ title: "Original", card_type: "knowledge" });
          const path = "/api/cards/" + owned.card.id;
          const personalHeaders = { "x-api-key": personal.secret };
          expect((await app.inject({ method: "PATCH", url: path, headers: personalHeaders,
            payload: { title: "Changed", expected_version: 1 } })).statusCode).toBe(200);
          expect((await app.inject({ method: "POST", url: path + "/versions/1/restore", headers: personalHeaders,
            payload: { expected_version: 2 } })).statusCode).toBe(200);
          const edits = await db.query("SELECT actor_user_id, actor_key_id, reverted_to_version FROM card_revisions WHERE card_id=$1 AND kind='edit' ORDER BY seq", [owned.card.id]);
          expect(edits.rows).toEqual([null, 1].map(reverted_to_version => ({
            actor_user_id: user.id, actor_key_id: personal.id, reverted_to_version,
          })));
          const ordinary = await issue("ordinary", { access_scope: "all" });
          const destination = await createCard({ title: "Destination", card_type: "knowledge" });
          for (const [headers, userId, keyId] of [
            [{ "x-api-key": personal.secret }, user.id, personal.id],
            [{ "x-api-key": ordinary.secret }, null, ordinary.id],
            [{ authorization: "Bearer " + token }, user.id, null],
          ] as const) {
            const created = await app.inject({ method: "POST", url: "/api/cards", headers, payload: { title: "Draft" } });
            expect(created.statusCode).toBe(201);
            const { id, node_id } = created.json();
            const ids = async () => (await db.query(
              "SELECT created_by_user_id, created_by_key_id, updated_by_user_id, updated_by_key_id FROM cards WHERE id=$1", [id])).rows[0];
            const expected = { created_by_user_id: userId, created_by_key_id: keyId, updated_by_user_id: userId, updated_by_key_id: keyId };
            expect(await ids()).toEqual(expected);
            const edited = await app.inject({ method: "PATCH", url: "/api/cards/" + id, headers, payload: { title: "Edited" } });
            expect(edited.statusCode).toBe(200);
            expect(await ids()).toEqual(expected);
            expect(actor).toBeDefined();
            await moveNode(node_id, { parent_node_id: destination.node_id }, actor);
            await deleteNode(node_id, actor);
            const revisions = await db.query(
              "SELECT kind, actor_user_id, actor_key_id, author_user_id, author_key_id FROM card_revisions WHERE card_id=$1 ORDER BY seq", [id]);
            expect(revisions.rows).toEqual(["create", "edit", "move", "delete"].map(kind => ({
              kind, actor_user_id: userId, actor_key_id: keyId, author_user_id: userId, author_key_id: keyId,
            })));
          }
        } finally {
          agentKeyVerifier.clear();
          await app.close();
        }
      });
    } finally {
      process.env = prior;
    }
  }, 30000);

  test("live access, attribution, credential boundaries and deletion", async () => {
    const prior = process.env;
    const jwt = "owner-key-fixture-only";
    process.env = { ...prior, JWT_SECRET: jwt, OIDC_ISSUER: "https://directory.example", OIDC_CLIENT_ID: "fixture", OIDC_CLIENT_SECRET: "test", OIDC_CALLBACK_URL: "https://atom.example/callback", HISTORY_DAYS: "7" };
    delete process.env.AUTH_BYPASS;
    delete process.env.DASHBOARD_ADMIN_PASSWORD;
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const app = Fastify();
        let caller: BranchCaller | undefined;
        app.addHook("preHandler", authMiddleware);
        app.addHook("onResponse", async req => { caller = req.mutationCaller; });
        const prefix = "/api/admin/v1";
        await app.register(adminRoutes, { prefix });
        await app.register(configRoutes);
        await app.register(cardApiRoutes);
        await app.register(cardRoutes);
        await app.register(eventsRoutes);
        await app.register(searchRoutes);
        await app.register(mcpRoutes, { neighborService: {
          get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
          waitForLoad: async () => undefined,
        } });
        try {
          const owner = await insertUser(db, { email: "owner@example.test", role: "editor" });
          const token = await new SignJWT({ id: owner.id }).setProtectedHeader({ alg: "HS256" })
            .setExpirationTime("1h").sign(new TextEncoder().encode(jwt));
          const person = { authorization: "Bearer " + token };
          const admin = { authorization: "Bearer " + (await createAdminKey(db, "Test", null)).secret };
          async function request(url: string, headers: Record<string, string>, status = 200, payload?: object,
            method: "GET" | "POST" | "PATCH" | "DELETE" = payload ? "POST" : "GET") {
            const res = await app.inject({ method, url, headers, payload });
            expect({ url, code: res.statusCode, error: res.statusCode !== status ? res.body : undefined })
              .toEqual({ url, code: status, error: undefined });
            return res.body;
          }
          const input = { agent_id: "owned", name: "Personal", scope: "write", owner_user_id: owner.id };
          const keys = prefix + "/keys";
          await request(keys, admin, 400, { ...input, access_scope: "all" });
          await request(keys, admin, 404, { ...input, owner_user_id: randomUUID() });
          const key = JSON.parse(await request(keys, admin, 201, input));
          const auth = { "x-api-key": key.secret };
          const readOnly = JSON.parse(await request(keys, admin, 201, { ...input, agent_id: "reader", scope: "read" }));
          await request(keys + "/" + key.id, admin, 400, { access_scope: "all" }, "PATCH");
          expect(await request(keys, admin)).not.toContain(key.secret);
          expect(await permissionSubjectExists(db, "key", key.id)).toBe(false);
          expect(await setAccessScope(db, "key", key.id, "all")).toBe(false);
          expect((await listPermissionSubjects(db)).keys).toHaveLength(0);
          const wholeTree = { subject: "user", id: owner.id, accessScope: "all", canWrite: true } as const;
          expect((await listMoveRequests(wholeTree)).enabled).toBe(false);
          const ordinary = JSON.parse(await request(keys, admin, 201, {
            agent_id: "branch-reader", name: "Branch reader", scope: "read", access_scope: "branches",
          }));
          expect((await listMoveRequests(wholeTree)).enabled).toBe(true);

          const card = (title: string, parent_node_id?: string) =>
            createCard({ title: "orchard " + title, card_type: "knowledge", content: title, parent_node_id });
          const own = await card("apple");
          const shared = await card("plum");
          const everyone = await card("pear");
          const hidden = await card("secret", own.node_id);
          const group = randomUUID();
          await db.query("INSERT INTO groups (id,name) VALUES ($1,'Team')", [group]);
          await db.query("INSERT INTO group_members (group_id,user_id) VALUES ($1,$2)", [group, owner.id]);
          await db.query("UPDATE users SET access_scope = 'branches' WHERE id = $1", [owner.id]);
          await writeBranchGrant(db, own.node_id, "user", owner.id, "write", "manual");
          await writeBranchGrant(db, shared.node_id, "group", group, "read", "manual");
          await writeBranchGrant(db, everyone.node_id, "everyone", undefined, "read", "manual");
          await writeBranchGrant(db, hidden.node_id, "user", owner.id, "none", "manual");
          async function mcp(name?: string, args = {}) {
            const body = await request("/mcp", { ...auth, accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-03-26" }, 200, { jsonrpc: "2.0", id: 1, method: name ? "tools/call" : "tools/list",
              params: name ? { name, arguments: args } : {} });
            return JSON.parse(body.split("\n").find(line => line.startsWith("data: "))?.slice(6) ?? body).result;
          }
          const tree = await request("/api/tree", person);
          const signed = caller!;
          expect(JSON.parse(await request("/api/tree", auth))).toEqual(JSON.parse(tree));
          const owned = caller!;
          expect(owned).toEqual({ ...signed, keyId: key.id });
          const queue = createHistoryQueue(db, 7, error => { throw error; });
          for (const actor of [signed, owned, owned]) {
            queue.enqueue({ kind: "read", result: "ok", action: "read_tree", caller: actor });
          }
          await queue.close();
          expect((await db.query("SELECT key_id FROM history_entries WHERE action='read_tree'")).rows)
            .toEqual(expect.arrayContaining([{ key_id: null }, { key_id: key.id }]));

          // Even an otherwise whole-tree key must fail closed if its owner cannot be resolved.
          const active = (await agentKeyVerifier.verify(key.secret))!;
          const lookup = jest.spyOn(agentKeyVerifier, "verify");
          try {
            lookup.mockResolvedValueOnce({ ...active, access_scope: "all", owner_user_id: randomUUID() });
            await request("/api/tree", auth, 401);
            lookup.mockResolvedValueOnce({ ...active, access_scope: "all" });
            const query = jest.spyOn(db, "query").mockRejectedValueOnce(new Error("Owner lookup failed"));
            try {
              await expect(resolveAgentKey(key.secret)).rejects.toThrow("Owner lookup failed");
            } finally {
              query.mockRestore();
            }
          } finally {
            lookup.mockRestore();
          }
          const seen = async (who: BranchCaller) => {
            const ids: string[] = [];
            for (const { card: data } of [own, shared, everyone, hidden]) {
              await projectEvent({ type: "card:updated", cardId: data.id, data, actor: null }, who, new Set(),
                event => ids.push((event as { cardId: string }).cardId));
            }
            return ids;
          };
          expect(await seen(owned)).toEqual(await seen(signed));
          expect(await seen(owned)).toEqual([own.card.id, shared.card.id, everyone.card.id]);
          for (const body of [tree, JSON.stringify(await mcp("get_tree")), await request("/search?q=orchard", person),
            JSON.stringify(await mcp("search_cards", { query: "orchard" }))]) {
            for (const title of ["apple", "plum", "pear"]) expect(body).toContain(title);
            expect(body).not.toContain("orchard secret");
          }
          for (const { card: data, node_id } of [own, shared, everyone]) {
            expect(await request("/cards/" + data.id, person)).toContain(data.title);
            expect(JSON.stringify(await mcp("get_card", { card_id: data.id }))).toContain(data.title);
            const url = "/api/tree/" + node_id + "/compile";
            expect(await request(url, auth)).toBe(await request(url, person));
          }
          await request("/cards/" + hidden.card.id, person, 404);
          expect(JSON.stringify(await mcp("get_card", { card_id: hidden.card.id }))).not.toContain(hidden.card.title);
          await writeBranchGrant(db, shared.node_id, "group", group, "none", "manual");
          expect(await request("/api/tree", auth)).not.toContain("plum");
          const payload = { title: "Saved", parent_node_id: own.node_id };
          const saved = JSON.parse(await request("/api/cards", auth, 201, payload));
          const attribution = async () => (await db.query("SELECT created_by,created_by_user_id,created_by_key_id FROM cards WHERE id=$1", [saved.id])).rows[0];
          expect(await attribution()).toMatchObject({ created_by: "owned", created_by_user_id: owner.id, created_by_key_id: key.id });
          const role = (value: string) => db.query("UPDATE users SET role=$1 WHERE id=$2", [value, owner.id]);
          await role("viewer");
          await request("/api/cards", auth, 403, payload);
          const tools = (await mcp()).tools.map((tool: { name: string }) => tool.name);
          expect(tools).not.toContain("create_card");
          expect(tools).toContain("request_node_move");
          await role("admin");
          expect(await request("/api/tree", auth)).toContain("plum");
          await request("/api/cards", { "x-api-key": readOnly.secret }, 403, payload);
          for (const url of [keys, "/events", "/search?q=orchard", "/api/config/users"]) await request(url, auth, 403);
          expect((await mcp()).tools.map((tool: { name: string }) => tool.name)).toContain("create_card");
          const path = "/api/config/agents/" + key.id;
          expect(await request("/api/config/agents", person)).toContain(owner.email);
          await request(path + "/reissue", person, 403, {});
          await request("/api/tree", auth);
          await request(path, person, 200, { is_active: false }, "PATCH");
          await request(path, person, 200, { is_active: true }, "PATCH");
          const rotated = JSON.parse(await request(keys + "/" + key.id + "/reissue", admin, 200, {}));
          await request("/api/tree", auth, 401);
          auth["x-api-key"] = rotated.secret;
          await request("/api/tree", auth);
          const manual = JSON.parse(await request("/api/config/agents/" + ordinary.id + "/reissue", person, 200, {}));
          await request("/api/tree", { "x-api-key": manual.secret });
          await db.query("UPDATE users SET is_active=FALSE WHERE id=$1", [owner.id]);
          await request("/api/tree", auth, 401);
          await request(keys, admin, 409, { ...input, agent_id: "disabled" });
          await db.query("UPDATE users SET is_active=TRUE WHERE id=$1", [owner.id]);
          const normal = JSON.parse(await request(keys, admin, 201, { agent_id: "normal", name: "Normal", scope: "read", access_scope: "all" }));
          await request("/api/config/agents/" + normal.id, person, 409, undefined, "DELETE");
          await db.query("INSERT INTO card_revisions(id,card_id,version,kind,actor_key_id,actor_user_id,written_at) VALUES ($1,$2,1,'create',$3,$4,$5)",
            [randomUUID(), saved.id, key.id, owner.id, new Date().toISOString()]);
          await request(path, person, 204, undefined, "DELETE");
          await request(path, person, 404, undefined, "DELETE");
          await request("/api/tree", auth, 401);
          expect(await attribution()).toMatchObject({ created_by: "owned", created_by_user_id: owner.id, created_by_key_id: null });
          expect((await db.query("SELECT actor_key_id,actor_user_id FROM card_revisions WHERE card_id=$1", [saved.id])).rows)
            .toContainEqual({ actor_key_id: null, actor_user_id: owner.id });
          expect((await db.query("SELECT user_id,user_name,key_id,key_name FROM history_entries WHERE action='create_card' AND key_id=$1", [key.id])).rows)
            .toEqual([{ user_id: owner.id, user_name: owner.email, key_id: key.id, key_name: input.name }]);
          expect((await db.query("SELECT detail FROM history_entries WHERE action='delete_key'")).rows).toHaveLength(1);
          await db.query("DELETE FROM users WHERE id=$1", [owner.id]);
          expect(await resolveAgentKey(readOnly.secret)).toBeNull();
        } finally {
          agentKeyVerifier.clear();
          await app.close();
        }
      });
    } finally {
      process.env = prior;
    }
  }, 60000);
});
