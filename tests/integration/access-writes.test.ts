import cookie from "@fastify/cookie";
import bcrypt from "bcryptjs";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { authMiddleware } from "../../src/api/middleware/auth.js";
import { batchRoutes } from "../../src/api/routes/batch.js";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { cardApiRoutes } from "../../src/api/routes/card_api.js";
import { mcpRoutes } from "../../src/api/routes/mcp.js";
import { passwordLoginRoutes } from "../../src/api/routes/password_login.js";
import { treeRoutes } from "../../src/api/routes/tree.js";
import { setDb } from "../../src/db/client.js";
import { insertAgent } from "../../src/db/queries/agents.js";
import { selectCardById } from "../../src/db/queries/cards.js";
import { selectNodeById } from "../../src/db/queries/tree.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { createCard } from "../../src/services/card.service.js";
import { createSymlink } from "../../src/services/tree.service.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("branch writes on %s", (backend) => {
  test("applies the same write rules to dashboard requests and MCP calls", async () => {
    const priorEnv = process.env;
    const password = "fixture-password";
    const secret = "fixture-agent-key";
    process.env = { ...priorEnv, DASHBOARD_ADMIN_PASSWORD: password, JWT_SECRET: "fixture-branch-write-auth-key" };
    for (const name of ["AUTH_BYPASS", "GOOGLE_CLIENT_ID", "SLACK_CLIENT_ID", "SOULSTREAM_ORCH_URL"]) delete process.env[name];
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const user = await ensurePasswordAdminUser(db);
        const key = await insertAgent(db, { agent_id: "branch-writer", secret_hash: await bcrypt.hash(secret, 4), scope: "write" });
        await db.query("UPDATE agents SET access_scope = 'branches' WHERE id = $1", [key.id]);

        const card = (title: string, parent_node_id: string | null = null, references?: string[]) =>
          createCard({ title, card_type: "knowledge", parent_node_id, references });
        const grant = (node: string, level: string) => db.query(
          "INSERT INTO branch_grants (id, node_id, everyone, level) VALUES ($1, $2, TRUE, $3)",
          [randomUUID(), node, level],
        );

        const app = Fastify();
        await app.register(cookie);
        app.addHook("preHandler", authMiddleware);
        await app.register(passwordLoginRoutes);
        await app.register(cardRoutes);
        await app.register(cardApiRoutes);
        await app.register(treeRoutes);
        await app.register(batchRoutes);
        await app.register(mcpRoutes, {
          neighborService: {
            get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
            waitForLoad: async () => undefined,
          },
        });
        try {
          const login = await app.inject({ method: "POST", url: "/api/auth/password-login", payload: { password } });
          expect(login.statusCode).toBe(200);
          const session = login.cookies.find(({ name }) => name === "atom_auth")!;
          await db.query("UPDATE users SET role = 'editor', access_scope = 'branches' WHERE id = $1", [user.id]);
          const rest = (method: "POST" | "PUT" | "PATCH" | "GET" | "DELETE", url: string, payload?: object) =>
            app.inject({ method, url, payload, headers: { cookie: `atom_auth=${session.value}` } });
          const mcp = async (name: string, args: object) => {
            const response = await app.inject({
              method: "POST", url: "/mcp",
              headers: { "x-api-key": secret, accept: "application/json, text/event-stream" },
              payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
            });
            const event = response.body.split("\n").find((line) => line.startsWith("data: "));
            const { result } = event ? JSON.parse(event.slice(6)) : response.json();
            return { status: result.isError ? (/not found/i.test(result.content[0].text) ? 404 : 403) : 200, body: result.content[0].text };
          };

          await db.query("UPDATE users SET role = 'admin' WHERE id = $1", [user.id]);
          const adminRoot = await rest("POST", "/cards", { title: "Admin root", card_type: "knowledge" });
          expect(adminRoot.statusCode).toBe(201);
          expect((await rest("GET", "/tree")).json()).toEqual([expect.objectContaining({ id: adminRoot.json().node_id })]);
          expect((await rest("DELETE", `/cards/${adminRoot.json().id}`)).statusCode).toBe(204);
          await db.query("UPDATE users SET role = 'editor' WHERE id = $1", [user.id]);
          expect((await rest("GET", "/tree")).json()).toEqual([]);
          expect((await rest("POST", "/cards", { title: "Forbidden at root", card_type: "knowledge" })).statusCode).toBe(403);

          for (const transport of ["REST", "MCP"] as const) {
            const run = async (
              method: Parameters<typeof rest>[0], url: string, tool: string, args: object, expected: number,
              restBody: object = args,
            ) => {
              if (transport === "MCP") {
                const result = await mcp(tool, args);
                expect(result.status).toBe(expected >= 400 ? expected : 200);
                if (expected === 403) expect(result.body).toMatch(/write access/i);
                return result.body;
              }
              const result = await rest(method, url, method === "GET" || method === "DELETE" ? undefined : restBody);
              expect(result.statusCode).toBe(expected);
              if (expected === 403) expect(result.body).toMatch(/write access/i);
              return result.body;
            };

            const root = await card(`${transport} writable`);
            const destination = await card(`${transport} destination`, root.node_id);
            const readable = await card(`${transport} read-only`, root.node_id);
            const hidden = await card(`${transport} hidden`, root.node_id);
            const editable = await card(`${transport} editable`, root.node_id, [hidden.card.id, readable.card.id]);
            await grant(root.node_id, "write");
            await grant(readable.node_id, "read");
            await grant(hidden.node_id, "none");

            for (const state of ["checked", "disputed"]) {
              const payload = { state, expected_version: 1 };
              for (const [target, status] of [[readable, 403], [hidden, 404], [editable, 200]] as const) {
                const id = target.card.id;
                await run("POST", "/cards/" + id + "/check", "check_card", { card_id: id, ...payload }, status);
                const res = await app.inject({ method: "POST", url: "/api/cards/" + id + "/check",
                  headers: { "x-api-key": secret }, payload });
                expect(res.statusCode).toBe(status);
              }
              await db.query("UPDATE agents SET scope = 'read' WHERE id = $1", [key.id]);
              const res = await app.inject({ method: "POST", url: "/api/cards/" + editable.card.id + "/check",
                headers: { "x-api-key": secret }, payload });
              expect(res.statusCode).toBe(403);
              expect((await mcp("check_card", { ...payload, card_id: editable.card.id })).body).toMatch(/read scope/);
              await db.query("UPDATE agents SET scope = 'write' WHERE id = $1", [key.id]);
            }

            for (const payload of [{ edit_reason: "alone", expected_version: 1 },
              { title: "invalid", edit_reason: 42 }, { title: "invalid", edit_reason: "x".repeat(501) }]) {
              const response = await app.inject({ method: "PATCH", url: "/api/cards/" + editable.card.id,
                headers: { "x-api-key": secret }, payload });
              expect(response.statusCode).toBe(400);
            }
            expect((await selectCardById(db, editable.card.id))?.version).toBe(1);
            expect((await db.query("SELECT id FROM card_revisions WHERE card_id = $1 AND kind = 'edit'",
              [editable.card.id])).rows).toEqual([]);

            const create = { title: "Created by caller", card_type: "knowledge" };
            const created = JSON.parse(await run("POST", "/cards", "create_card", { ...create, parent_node_id: root.node_id }, 201));
            const creator = await db.query("SELECT created_by_user_id, created_by_key_id FROM cards WHERE id = $1", [created.id]);
            expect(creator.rows[0]).toEqual({
              created_by_user_id: transport === "REST" ? user.id : null,
              created_by_key_id: transport === "MCP" ? key.id : null,
            });
            await run("POST", "/cards", "create_card", create, 403);
            await run("POST", "/cards", "create_card", { ...create, parent_node_id: readable.node_id }, 403);

            const edited = await run("PUT", `/cards/${editable.card.id}`, "update_card", { card_id: editable.card.id, references: [] }, 200);
            expect(edited).not.toContain(hidden.card.id);
            expect((await selectCardById(db, editable.card.id))?.references).toEqual([hidden.card.id]);
            await run("PUT", `/cards/${hidden.card.id}`, "update_card", { card_id: hidden.card.id, title: "Forbidden" }, 404);
            await run("PUT", `/cards/${readable.card.id}`, "update_card", { card_id: readable.card.id, title: "Forbidden" }, 403);
            await run("PATCH", `/tree/${editable.node_id}`, "update_node", { node_id: editable.node_id, journal_limit: 2 }, 200);
            await run("PATCH", `/tree/${readable.node_id}`, "update_node", { node_id: readable.node_id, journal_limit: 2 }, 403);

            await run("PUT", `/tree/${editable.node_id}/move`, "move_node", { node_id: editable.node_id, parent_node_id: destination.node_id }, 200);
            await run("PUT", `/tree/${editable.node_id}/move`, "move_node", { node_id: editable.node_id, parent_node_id: null }, 403);
            await run("PUT", `/tree/${editable.node_id}/move`, "move_node", { node_id: editable.node_id, parent_node_id: readable.node_id }, 403);

            const link = JSON.parse(await run("POST", "/tree/symlink", "create_symlink", { card_id: readable.card.id, parent_node_id: destination.node_id }, 201));
            await run("POST", "/tree/symlink", "create_symlink", { card_id: hidden.card.id, parent_node_id: destination.node_id }, 404);
            await run("POST", "/tree/symlink", "create_symlink", { card_id: editable.card.id, parent_node_id: readable.node_id }, 403);
            await run("DELETE", `/tree/${link.id}`, "delete_node", { node_id: link.id }, 204);
            const readOnlyLink = await createSymlink(editable.card.id, readable.node_id);
            await run("DELETE", `/tree/${readOnlyLink.id}`, "delete_node", { node_id: readOnlyLink.id }, 403);
            expect(await selectNodeById(db, readOnlyLink.id)).not.toBeNull();
            await db.query("DELETE FROM tree_nodes WHERE id = $1", [readOnlyLink.id]);

            const reordered = { child_orders: [{ parent_node_id: destination.node_id, order: [editable.node_id] }] };
            await run("POST", "/batch", "batch_op", reordered, 200);
            await run("POST", "/batch", "batch_op", { child_orders: [{ parent_node_id: root.node_id, order: [readable.node_id] }] }, 403);
            await run("POST", "/batch", "batch_op", { child_orders: [{ parent_node_id: null, order: [root.node_id] }] }, 403);
            await run("POST", "/batch", "batch_op", {
              updates: [{ card_id: editable.card.id, title: "Rolled back" }, { card_id: readable.card.id, title: "Denied" }],
            }, 403);
            expect((await selectCardById(db, editable.card.id))?.title).toBe(editable.card.title);

            await run("DELETE", `/tree/${root.node_id}`, "delete_node", { node_id: root.node_id }, 403);
            expect(await selectNodeById(db, hidden.node_id)).not.toBeNull();
            await run("DELETE", `/tree/${editable.node_id}`, "delete_node", { node_id: editable.node_id }, 204);
            expect(await selectNodeById(db, editable.node_id)).toBeNull();

            const hiddenParent = await card(`${transport} hidden parent`);
            const visibleHome = await card(`${transport} visible branch`, destination.node_id);
            const hiddenLink = await createSymlink(visibleHome.card.id, hiddenParent.node_id);
            await run("DELETE", `/tree/${hiddenLink.id}`, "delete_node", { node_id: hiddenLink.id }, 404);
            expect(await selectNodeById(db, hiddenLink.id)).not.toBeNull();
            const direct = await card(`${transport} writable under hidden parent`, hiddenParent.node_id);
            await grant(direct.node_id, "write");
            const deniedMove = await run("PUT", `/tree/${direct.node_id}/move`, "move_node", { node_id: direct.node_id, to: "end" }, 403);
            expect(deniedMove).not.toContain(hiddenParent.node_id);
            const deniedBatch = await run("POST", "/batch", "batch_op", {
              moves: [{ node_id: direct.node_id, to: "end" }],
            }, 403);
            expect(deniedBatch).not.toContain(hiddenParent.node_id);
            const updated = await run("PATCH", `/tree/${direct.node_id}`, "update_node", { node_id: direct.node_id, journal_limit: 2 }, 200);
            expect(JSON.parse(updated)).toMatchObject({ parent_node_id: null, access_level: "write" });
            expect(updated).not.toContain(hiddenParent.node_id);
            // Importers can retain historical placements underneath a link.
            const promoted = await card(`${transport} promoted`);
            await db.query("UPDATE tree_nodes SET parent_node_id = $1 WHERE id = $2", [hiddenLink.id, promoted.node_id]);
            await grant(promoted.node_id, "write");
            const preview = JSON.parse(await run("GET", `/tree/${visibleHome.node_id}/delete-preview`, "delete_node",
              { node_id: visibleHome.node_id, dry_run: true }, 200));
            expect(preview).toMatchObject({ deleted_node_count: 2, write_blocked: true });
            expect(preview.deleted_card_ids).toContain(promoted.card.id);
            expect(JSON.stringify(preview)).not.toContain(hiddenParent.node_id);
            await run("DELETE", `/tree/${visibleHome.node_id}`, "delete_node", { node_id: visibleHome.node_id }, 403);
            expect(await selectNodeById(db, promoted.node_id)).not.toBeNull();
            await grant(hiddenParent.node_id, "write");
            const permitted = JSON.parse(await run("GET", `/tree/${visibleHome.node_id}/delete-preview`, "delete_node",
              { node_id: visibleHome.node_id, dry_run: true }, 200));
            expect(permitted).toMatchObject({ deleted_node_count: 3, deleted_link_count: 1 });
            expect(permitted.deleted_card_ids.sort()).toEqual([visibleHome.card.id, promoted.card.id].sort());
            expect(permitted.write_blocked).toBeUndefined();
            await run("DELETE", `/tree/${visibleHome.node_id}`, "delete_node", { node_id: visibleHome.node_id }, 204);
            expect(await selectNodeById(db, promoted.node_id)).toBeNull();
            expect(await selectNodeById(db, hiddenParent.node_id)).not.toBeNull();
          }
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = priorEnv;
    }
  });
});
