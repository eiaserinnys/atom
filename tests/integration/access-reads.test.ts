import cookie from "@fastify/cookie";
import bcrypt from "bcryptjs";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { agentKeyVerifier } from "../../src/api/agent-key-auth.js";
import { authMiddleware } from "../../src/api/middleware/auth.js";
import { passwordLoginRoutes } from "../../src/api/routes/password_login.js";
import { cardApiRoutes } from "../../src/api/routes/card_api.js";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { mcpRoutes } from "../../src/api/routes/mcp.js";
import { treeRoutes } from "../../src/api/routes/tree.js";
import { setDb } from "../../src/db/client.js";
import { insertAgent } from "../../src/db/queries/agents.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { nodeAccessLevel } from "../../src/services/access/branch-access.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("branch reads on %s", backend => {
  test("filters MCP and HTTP reads and applies the grant rules", async () => {
    const priorEnv = process.env;
    const password = "branch-fixture-password";
    const secret = "branch-fixture-key";
    process.env = { ...priorEnv };
    for (const name of ["AUTH_BYPASS", "GOOGLE_CLIENT_ID", "SLACK_CLIENT_ID", "SOULSTREAM_ORCH_URL"]) {
      delete process.env[name];
    }
    Object.assign(process.env, {
      DASHBOARD_ADMIN_PASSWORD: password,
      JWT_SECRET: "branch-read-fixture-session-secret",
    });
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const owner = await ensurePasswordAdminUser(db);
        const key = await insertAgent(db, {
          agent_id: "branch-reader", secret_hash: await bcrypt.hash(secret, 4), scope: "read",
        });
        await db.query("UPDATE users SET access_scope = 'branches' WHERE id = $1", [owner.id]);
        await db.query("UPDATE agents SET access_scope = 'branches' WHERE id = $1", [key.id]);

        async function card(title: string) {
          const id = randomUUID();
          await db.query("INSERT INTO cards (id, card_type, title, content) VALUES ($1, 'knowledge', $2, $3)",
            [id, title, title]);
          return id;
        }
        async function place(cardId: string, parent: string | null, symlink = false) {
          const id = randomUUID();
          await db.query("INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink) VALUES ($1, $2, $3, '0000000001', $4)",
            [id, cardId, parent, symlink]);
          return id;
        }
        const rootCard = await card("open-root");
        const hiddenCard = await card("hidden-card");
        const hiddenBranchCard = await card("hidden-branch");
        const promotedCard = await card("promoted");
        const childCard = await card("visible-child");
        const orphan = await card("orphan-card");
        const root = await place(rootCard, null);
        const hidden = await place(hiddenCard, root);
        const hiddenBranch = await place(hiddenBranchCard, null);
        const promoted = await place(promotedCard, hiddenBranch);
        const child = await place(childCard, root);
        const hiddenHome = await place(hiddenCard, root, true);
        const hiddenParent = await place(childCard, hiddenBranch, true);
        const visibleAlias = await place(childCard, null, true);
        const promotedAlias = await place(promotedCard, null, true);
        await db.query("UPDATE tree_nodes SET journal_limit = 1 WHERE id = $1", [root]);
        const refs = backend === "sqlite" ? JSON.stringify([hiddenCard, childCard]) : [hiddenCard, childCard];
        await db.query('UPDATE cards SET "references" = $1 WHERE id = $2', [refs, rootCard]);
        await db.query('UPDATE cards SET "references" = $1 WHERE id = $2',
          [backend === "sqlite" ? JSON.stringify([childCard]) : [childCard], hiddenCard]);

        const userCaller = { subject: "user", id: owner.id, accessScope: "branches", canWrite: true } as const;
        const keyCaller = { subject: "key", id: key.id, accessScope: "branches", canWrite: false } as const;
        const grant = async (node: string, subject: "everyone" | "user_id" | "group_id" | "key_id", target: string | boolean, level: string) =>
          db.query(`INSERT INTO branch_grants (id, node_id, ${subject}, level) VALUES ($1, $2, $3, $4)`,
            [randomUUID(), node, target, level]);

        expect(await nodeAccessLevel(db, keyCaller, root)).toBe("none");
        await grant(root, "everyone", true, "write");
        await grant(hidden, "everyone", true, "none");
        await grant(promoted, "everyone", true, "read");

        const group = randomUUID();
        await db.query("INSERT INTO groups (id, name) VALUES ($1, 'readers')", [group]);
        await db.query("INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)", [group, owner.id]);
        await grant(root, "group_id", group, "none");
        await grant(child, "group_id", group, "read");
        await grant(root, "user_id", owner.id, "none");
        for (const [caller, node, expected] of [
          [userCaller, root, "write"],
          [{ ...userCaller, canWrite: false }, root, "read"],
          [userCaller, child, "write"],
          [userCaller, hidden, "none"],
          [keyCaller, root, "read"],
          [keyCaller, hidden, "none"],
          [keyCaller, hiddenHome, "none"],
          [keyCaller, hiddenParent, "none"],
        ] as const) {
          expect(await nodeAccessLevel(db, caller, node)).toBe(expected);
        }
        await grant(hidden, "group_id", group, "read");
        expect(await nodeAccessLevel(db, userCaller, hidden)).toBe("read");
        await db.query("DELETE FROM branch_grants WHERE group_id = $1 AND node_id = $2", [group, hidden]);

        const app = Fastify();
        await app.register(cookie);
        app.addHook("preHandler", authMiddleware);
        await app.register(passwordLoginRoutes);
        await app.register(cardApiRoutes);
        await app.register(cardRoutes);
        await app.register(treeRoutes);
        await app.register(mcpRoutes, {
          neighborService: {
            get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
            waitForLoad: async () => undefined,
          },
        });
        try {
          const login = await app.inject({ method: "POST", url: "/api/auth/password-login", payload: { password } });
          expect(login.statusCode).toBe(200);
          const authCookie = login.cookies.find(({ name }) => name === "atom_auth")!;
          await db.query("UPDATE users SET role = 'editor' WHERE id = $1", [owner.id]);
          const dashboard = { cookie: `atom_auth=${authCookie.value}` };
          const agent = { "x-api-key": secret };
          const read = async (url: string, headers: Record<string, string> = dashboard, payload?: object) => {
            const response = await app.inject({ method: payload ? "POST" : "GET", url, headers, payload });
            expect(response.statusCode).toBe(200);
            expect(response.body).not.toMatch(/hidden-card|hidden-branch|orphan-card/);
            for (const id of [hidden, hiddenCard, hiddenBranch, hiddenBranchCard, hiddenHome, hiddenParent, orphan]) {
              expect(response.body).not.toContain(id);
            }
            return response.json();
          };
          const call = async (name: string, args: object = {}) => {
            const response = await app.inject({
              method: "POST", url: "/mcp",
              headers: { ...agent, accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-03-26" },
              payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
            });
            expect(response.statusCode).toBe(200);
            const data = response.body.split("\n").find(line => line.startsWith("data: "));
            return JSON.parse(data ? data.slice(6) : response.body).result;
          };
          for (const [prefix, headers] of [["/tree", dashboard], ["/api/tree", agent]] as const) {
            const roots = await read(prefix, headers);
            expect(roots.map((node: { id: string }) => node.id).sort()).toEqual([root, promoted, visibleAlias, promotedAlias].sort());
            expect(roots.find((node: { id: string }) => node.id === promoted).parent_node_id).toBeNull();
            expect(roots.find((node: { id: string }) => node.id === promotedAlias).canonical_path).toBe("promoted");
            const outline = await read(prefix + "/outline", headers);
            expect(JSON.stringify(outline)).toContain('"child_count":1');
            expect((await read(`${prefix}/${root}/children`, headers)).map((node: { id: string }) => node.id)).toEqual([child]);
            expect((await read(`${prefix}/${root}/compile?limit=1`, headers)).markdown).not.toContain("omitted");
          }

          await read(`/tree/${root}/compile`, dashboard, {});
          await read(`/tree/${root}/compile/sections`);
          await read(`/tree/${root}/compile/sections`, dashboard, {});
          expect(await read(`/tree/${root}/compile/find?q=hidden-card`)).toEqual({ matches: [], total: 0 });
          const bodies = await read("/tree/compile/contents", dashboard, { card_ids: [childCard, hiddenCard, orphan] });
          expect(Object.keys(bodies.contents)).toEqual([childCard]);
          expect((await read(`/tree/${root}/delete-preview`)).deleted_node_count).toBe(3);
          expect((await read(`/tree/${promoted}`)).parent_node_id).toBeNull();
          expect((await read(`/cards/${rootCard}`)).references).toEqual([childCard]);
          expect((await read(`/backlinks/${childCard}`)).map((entry: { id: string }) => entry.id)).toEqual([rootCard]);

          for (const [name, args] of [
            ["get_tree", {}], ["get_node", { node_id: visibleAlias }],
            ["get_card", { card_id: rootCard }], ["get_backlinks", { card_id: childCard }],
            ["list_children", { parent_node_id: root }], ["compile_subtree", { node_id: root }],
          ] as const) {
            const result = await call(name, args);
            expect(result.isError).toBeFalsy();
            expect(JSON.stringify(result)).not.toMatch(/hidden-card|hidden-branch|orphan-card|omitted/);
            for (const id of [hidden, hiddenCard, hiddenBranch, hiddenBranchCard, hiddenHome, hiddenParent, orphan]) {
              expect(JSON.stringify(result)).not.toContain(id);
            }
          }
          const absent = randomUUID();
          for (const [url, id] of [
            ["/tree/ID", hidden], ["/tree/ID/children", hidden], ["/tree/ID/compile", hidden],
            ["/tree/ID/delete-preview", hidden], ["/tree/outline?node_id=ID", hidden],
            ["/cards/ID", hiddenCard], ["/cards/ID", orphan], ["/backlinks/ID", hiddenCard],
          ]) {
            const actual = await app.inject({ url: url.replace("ID", id), headers: dashboard });
            const missing = await app.inject({ url: url.replace("ID", absent), headers: dashboard });
            expect([actual.statusCode, actual.body.replaceAll(id, absent)]).toEqual([404, missing.body]);
          }
          for (const [tool, arg, id] of [
            ["get_node", "node_id", hidden], ["list_children", "parent_node_id", hiddenParent],
            ["compile_subtree", "node_id", hiddenHome], ["get_card", "card_id", orphan],
            ["get_backlinks", "card_id", hiddenCard],
          ]) {
            const actual = await call(tool, { [arg]: id });
            const missing = await call(tool, { [arg]: absent });
            expect(actual.isError).toBe(true);
            expect(JSON.stringify(actual).replaceAll(id, absent)).toBe(JSON.stringify(missing));
          }

          await db.query("DELETE FROM branch_grants WHERE everyone");
          await grant(root, "key_id", key.id, "read");
          expect(JSON.parse((await call("get_tree")).content[0].text)).toHaveLength(2);
          await db.query("DELETE FROM branch_grants WHERE key_id = $1", [key.id]);
          expect(JSON.parse((await call("get_tree")).content[0].text)).toEqual([]);
          expect(await read("/api/tree", agent)).toEqual([]);
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = priorEnv;
      agentKeyVerifier.clear();
    }
  }, 30_000);
});
