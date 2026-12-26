import { configRoutes } from "../../src/api/routes/config.js";
import cookie from "@fastify/cookie";
import bcrypt from "bcryptjs";
import Fastify from "fastify";
import { registerHistory } from "../../src/api/history.js";
import { authMiddleware } from "../../src/api/middleware/auth.js";
import { batchRoutes } from "../../src/api/routes/batch.js";
import { cardApiRoutes } from "../../src/api/routes/card_api.js";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { historyRoutes } from "../../src/api/routes/history.js";
import { mcpRoutes } from "../../src/api/routes/mcp.js";
import { passwordLoginRoutes } from "../../src/api/routes/password_login.js";
import { permissionsRoutes } from "../../src/api/routes/permissions.js";
import { searchRoutes } from "../../src/api/routes/search.js";
import { treeRoutes } from "../../src/api/routes/tree.js";
import { setDb } from "../../src/db/client.js";
import { insertAgent } from "../../src/db/queries/agents.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { createCard } from "../../src/services/card.service.js";
import { insertHistory } from "../../src/services/history/writer.js";
import { withMigration017 } from "./migration-018-fixture.js";

const password = "history-fixture-password";
const keySecret = "local-history-agent-key";

describe.each(["postgres", "sqlite"] as const)("Atom history on %s", backend => {
  test("records REST and MCP changes, sign-ins, refusals and folded reads", async () => {
    const previousEnv = process.env;
    process.env = { ...previousEnv, HISTORY_DAYS: "7", DASHBOARD_ADMIN_PASSWORD: password,
      JWT_SECRET: "history-fixture-signing-secret" };
    for (const name of ["AUTH_BYPASS", "GOOGLE_CLIENT_ID", "SLACK_CLIENT_ID", "SOULSTREAM_ORCH_URL"]) delete process.env[name];
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        const indexSql = db.dbType === "postgres"
          ? "SELECT indexname AS name FROM pg_indexes WHERE tablename = 'history_entries'"
          : "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'history_entries'";
        expect((await db.query(indexSql)).rows.map(row => row.name)).toEqual(expect.arrayContaining(
          ["time", "user", "key", "node", "kind"].map(column => "history_entries_" + column + "_idx"),
        ));
        setDb(db);
        delete process.env.HISTORY_DAYS;
        const hidden = await createCard({ title: "History disabled", card_type: "knowledge" });
        expect((await db.query("SELECT id FROM history_entries")).rows).toEqual([]);
        process.env.HISTORY_DAYS = "7";
        const admin = await ensurePasswordAdminUser(db);
        const key = await insertAgent(db, { agent_id: "history-key", secret_hash: await bcrypt.hash(keySecret, 4), scope: "write" });
        const app = Fastify();
        const queue = registerHistory(app, db)!;
        app.register(cookie);
        app.addHook("preHandler", authMiddleware);
        app.register(passwordLoginRoutes);
        app.register(cardRoutes);
        app.register(cardApiRoutes);
        app.register(treeRoutes);
        app.register(batchRoutes);
        app.register(historyRoutes);
        app.register(configRoutes);
        app.register(permissionsRoutes);
        app.register(searchRoutes);
        app.register(mcpRoutes, { history: queue, neighborService: {
          get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
          waitForLoad: async () => undefined,
        } });
        try {
          const login = await app.inject({ method: "POST", url: "/api/auth/password-login", payload: { password } });
          expect(login.statusCode).toBe(200);
          const headers = { cookie: "atom_auth=" + login.cookies.find(item => item.name === "atom_auth")!.value };
          const rest = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) =>
            app.inject({ method, url, payload, headers });
          const mcp = async (name: string, args: object, secret = keySecret, isError = false) => {
            const response = await app.inject({
              method: "POST", url: "/mcp",
              headers: { "x-api-key": secret, accept: "application/json, text/event-stream" },
              payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
            });
            expect(response.statusCode).toBe(200);
            const event = response.body.split("\n").find(line => line.startsWith("data: "));
            const { result } = event ? JSON.parse(event.slice(6)) : response.json();
            expect(Boolean(result.isError)).toBe(isError);
            return result.content[0].text;
          };

          delete process.env.HISTORY_DAYS;
          expect((await rest("GET", "/api/config/history")).json().enabled).toBe(false);
          process.env.HISTORY_DAYS = "7";

          const rootResponse = await rest("POST", "/cards", { title: "Tree", card_type: "structure" });
          expect(rootResponse.statusCode).toBe(201);
          const root = rootResponse.json().node_id;
          const payload = { title: "Private card title", content: "privatequinby", card_type: "knowledge", parent_node_id: root };

          const keyed = await app.inject({ method: "POST", url: "/api/cards", payload, headers: { "x-api-key": keySecret } });
          expect(keyed.statusCode).toBe(201);
          expect((await app.inject({ method: "PATCH", url: "/api/cards/" + keyed.json().id,
            payload: { title: payload.title }, headers: { "x-api-key": keySecret } })).statusCode).toBe(200);
          expect((await db.query("SELECT action FROM history_entries WHERE key_id = $1 ORDER BY action", [key.id])).rows)
            .toEqual([{ action: "create_card" }, { action: "update_card" }]);

          for (const transport of ["REST", "MCP"] as const) {
            const step = async (action: string, method: Parameters<typeof rest>[0], url: string, args: object, status = 200, restBody = args) => {
              const before = await db.query("SELECT id FROM history_entries WHERE kind = 'change'");
              let body: string;
              if (transport === "MCP") body = await mcp(action, args);
              else {
                const response = await rest(method, url, method === "DELETE" ? undefined : restBody);
                expect(response.statusCode).toBe(status);
                body = response.body;
              }
              const after = await db.query("SELECT * FROM history_entries WHERE kind = 'change'");
              const known = new Set(before.rows.map(row => row.id));
              expect(after.rows.filter(row => !known.has(row.id))).toEqual([expect.objectContaining({
                action, user_id: transport === "REST" ? admin.id : null,
                key_id: transport === "MCP" ? key.id : null, result: "ok",
              })]);
              return body;
            };
            const card = JSON.parse(await step("create_card", "POST", "/cards", payload, 201));
            await step("update_card", "PUT", "/cards/" + card.id, { card_id: card.id, title: payload.title });
            await step("update_node", "PATCH", "/tree/" + card.node_id, { node_id: card.node_id, journal_limit: 2 });
            await step("move_node", "PUT", "/tree/" + card.node_id + "/move", { node_id: card.node_id, parent_node_id: null });
            const link = JSON.parse(await step("create_symlink", "POST", "/tree/symlink", { card_id: card.id, parent_node_id: root }, 201));
            await step("delete_node", "DELETE", "/tree/" + link.id, { node_id: link.id }, 204);
            await step("batch_op", "POST", "/batch", { updates: [{ card_id: card.id, content: "another secret" }] });
            await step("delete_card", "DELETE", "/cards/" + card.id, { card_id: card.id }, 204);
            if (transport === "REST") {
              await step("restore_card", "POST", "/cards/" + card.id + "/restore", {});
              await step("delete_card", "DELETE", "/cards/" + card.id, {}, 204);
              await step("erase_versions", "POST", "/cards/" + card.id + "/versions/erase", { confirm: true, deleted: true });
              const filter = "?kind=change&node=" + card.node_id;
              const entries = (await rest("GET", "/api/config/history" + filter)).json().entries;
              const csv = (await rest("GET", "/api/config/history.csv" + filter)).body;
              for (const action of ["restore_card", "erase_versions"]) {
                expect(entries).toContainEqual(expect.objectContaining({ action, node_id: card.node_id }));
                expect(csv).toContain(action);
              }
            }
          }

          expect((await rest("POST", "/api/config/permissions", { action: "createGroup", name: "Staff" })).statusCode).toBe(204);
          expect((await rest("POST", "/api/config/permissions", { action: "scope", subject: "key", id: key.id, scope: "branches" })).statusCode).toBe(204);
          expect((await rest("POST", "/api/config/permissions", {
            action: "grant", subject: "key", id: key.id, nodeId: root, level: "read",
          })).statusCode).toBe(204);
          expect((await db.query("SELECT action FROM history_entries WHERE kind = 'permission' ORDER BY action")).rows)
            .toEqual([{ action: "createGroup" }, { action: "grant" }, { action: "scope" }]);

          const grant = (await rest("GET", "/api/config/history?kind=permission&node=" + root)).json();
          expect(grant.enabled).toBe(true);
          expect(grant.entries).toHaveLength(1);
          expect(grant.entries[0]).toMatchObject({ node_id: root, node_title: "Tree" });
          expect(JSON.parse(grant.entries[0].detail)).toMatchObject({ subject: "key", id: key.id, level: "read" });
          expect((await rest("GET", "/api/config/history.csv?kind=permission&node=" + root)).body)
            .toContain('""level"":""read""');

          const batch = await rest("POST", "/batch", { updates: [
            { card_id: rootResponse.json().id, title: "Renamed tree" },
            { card_id: keyed.json().id, title: "Renamed child" },
          ] });
          expect(batch.statusCode).toBe(200);
          const branch = (await rest("GET", "/api/config/history?kind=change&node=" + root)).json().entries;
          expect(branch.filter((entry: { action: string }) => entry.action === "batch_op")).toEqual(expect.arrayContaining([
            expect.objectContaining({ node_id: root, node_title: "Renamed tree" }),
            expect.objectContaining({ node_id: keyed.json().node_id, node_title: "Renamed child" }),
          ]));

          const issuer = "https://history-fixture.example";
          for (const [subject, confirm] of [["fixture-confirm", true], ["fixture-reject", false]] as const) {
            await db.query("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ($1, $2, $3, FALSE)",
              [issuer, subject, admin.id]);
            const decision = { issuer, subject, confirm };
            expect((await rest("POST", "/api/config/oidc-links", decision)).statusCode).toBe(200);
            expect((await rest("POST", "/api/config/oidc-links", decision)).statusCode).toBe(404);
          }
          expect((await db.query("SELECT action, user_id FROM history_entries WHERE action IN ('confirm_account_link', 'reject_account_link') ORDER BY action")).rows).toEqual([
            { action: "confirm_account_link", user_id: admin.id },
            { action: "reject_account_link", user_id: admin.id },
          ]);

          const beforeDenied = await db.query("SELECT id FROM history_entries WHERE kind = 'change'");
          const deniedBatch = await app.inject({
            method: "POST", url: "/mcp",
            headers: { "x-api-key": keySecret, accept: "application/json, text/event-stream" },
            payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: {
              name: "batch_op", arguments: { updates: [{ card_id: keyed.json().id, content: "denied mutation" }] },
            } },
          });
          expect(deniedBatch.body).toContain("Write access");
          expect((await db.query("SELECT id FROM history_entries WHERE kind = 'change'")).rows).toEqual(beforeDenied.rows);
          expect((await db.query("SELECT content FROM cards WHERE id = $1", [keyed.json().id])).rows[0].content).toBe(payload.content);

          await expect(db.transaction(async tx => {
            await insertHistory(tx, [{ kind: "change", action: "rolled_back", result: "ok" }]);
            throw new Error("rolled back");
          })).rejects.toThrow("rolled back");
          const search = "/search?q=privatequinby&rootNodeId=" + root;
          expect((await rest("GET", search)).statusCode).toBe(200);
          expect((await rest("GET", search)).statusCode).toBe(200);
          await mcp("get_node", { node_id: root });
          await mcp("get_node", { node_id: root });
          for (const url of ["/api/config/history", "/api/config/history.csv"]) {
            expect((await app.inject({ url, headers: { "x-api-key": keySecret } })).statusCode).toBe(403);
          }

          await insertHistory(db, [{ kind: "read", action: "expired", result: "ok", occurredAt: "2000-01-01T00:00:00.000Z" }]);
          await queue.flush();
          const all = (await db.query("SELECT * FROM history_entries")).rows;
          expect(all.filter(row => row.kind === "read")).toEqual(expect.arrayContaining([
            expect.objectContaining({ action: "GET /search", node_id: root, user_id: admin.id }),
            expect.objectContaining({ action: "get_node", node_id: root, key_id: key.id }),
          ]));
          expect(all.filter(row => row.kind === "read")).toHaveLength(2);
          expect(all).toEqual(expect.arrayContaining([
            expect.objectContaining({ kind: "sign_in", user_id: admin.id }),
            expect.objectContaining({ kind: "refused", result: "denied" }),
          ]));
          expect(JSON.stringify(all)).not.toMatch(/privatequinby|Private card title|another secret|local-history-agent-key|expired|rolled_back|history-fixture.example|fixture-confirm|fixture-reject/);

          const query = "?kind=read&node=" + root + "&subject=user:" + admin.id;
          const list = (await rest("GET", "/api/config/history" + query)).json().entries;
          const csv = (await rest("GET", "/api/config/history.csv" + query)).body.trim().split("\r\n");
          expect(list).toHaveLength(1);
          expect(csv).toHaveLength(2);
          expect(csv[1]).toBe(["occurred_at", "kind", "action", "result", "user_id", "user_name", "key_id", "key_name", "node_id", "node_title", "detail"]
            .map(column => '"' + (list[0][column] ?? "") + '"').join(","));
          const secondSearch = "/search?q=privateotherword&rootNodeId=" + root;
          expect((await rest("GET", secondSearch)).statusCode).toBe(200);
          expect((await rest("GET", secondSearch)).statusCode).toBe(200);
          for (const card_id of [keyed.json().id, rootResponse.json().id]) {
            for (let repeat = 0; repeat < 2; repeat++) {
              expect((await rest("POST", "/tree/compile/contents", { card_ids: [card_id] })).statusCode).toBe(200);
            }
          }
          const wholeSecret = "whole-tree-history-test";
          await insertAgent(db, { agent_id: "whole-tree", secret_hash: await bcrypt.hash(wholeSecret, 4), scope: "write" });
          const missing = "3521d6e8-9c8f-4599-9811-8fc026989580";
          await mcp("get_node", { node_id: missing }, wholeSecret, true);
          await mcp("update_card", { card_id: missing, title: "Missing" }, wholeSecret, true);
          await mcp("get_node", { node_id: hidden.node_id }, keySecret, true);
          await queue.flush();
          expect((await db.query("SELECT action FROM history_entries WHERE kind = 'read' AND user_id = $1 ORDER BY action", [admin.id])).rows)
            .toEqual([{ action: "GET /search" }, { action: "GET /search" },
              { action: "POST /tree/compile/contents" }, { action: "POST /tree/compile/contents" }]);
          expect((await db.query("SELECT action, node_id FROM history_entries WHERE kind = 'refused' AND action IN ('get_node', 'update_card')")).rows)
            .toEqual([{ action: "get_node", node_id: hidden.node_id }]);
          expect(JSON.stringify((await db.query("SELECT * FROM history_entries")).rows)).not.toContain("privateotherword");

          const occurredAt = new Date(Date.now() - 86_400_000).toISOString();
          for (let offset = 0; offset < 520; offset += 40) {
            await insertHistory(db, Array.from({ length: Math.min(40, 520 - offset) }, (_, i) => ({
              kind: "permission", action: "fixture_" + (offset + i), result: "ok", occurredAt,
            })));
          }
          const first = (await rest("GET", "/api/config/history")).json();
          expect(first.entries).toHaveLength(50);
          expect(first.nextCursor).toEqual(expect.any(String));
          const filter = "?kind=permission&from=" + occurredAt + "&to=" + occurredAt;
          const actions: string[] = [];
          let cursor: string | null = null;
          do {
            const page: { entries: Array<{ action: string }>; nextCursor: string | null } = (await rest("GET", "/api/config/history" + filter +
              (cursor ? "&cursor=" + cursor : ""))).json();
            expect(page.entries.length).toBeLessThanOrEqual(50);
            actions.push(...page.entries.map((row: { action: string }) => row.action));
            cursor = page.nextCursor;
          } while (cursor);
          expect(new Set(actions).size).toBe(520);
          const exported = (await rest("GET", "/api/config/history.csv" + filter)).body.trim().split("\r\n").slice(1);
          expect(exported.map(row => row.split(",")[2])).toEqual(actions.map(action => '"' + action + '"'));

          await db.query("UPDATE users SET role = 'viewer' WHERE id = $1", [admin.id]);
          expect((await rest("GET", "/api/config/history")).statusCode).toBe(403);
          expect((await rest("GET", "/api/config/history.csv")).statusCode).toBe(403);
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = previousEnv;
    }
  });
});
