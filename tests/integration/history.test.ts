import { randomUUID } from "node:crypto";
import { createSymlink, deleteNode, moveNode } from "../../src/services/tree.service.js";
import { deletedCards, eraseVersions, restoreCard } from "../../src/services/history/deleted-cards.js";
import { searchCards } from "../../src/services/search.service.js";
import { eventBus, type AtomEvent } from "../../src/events/eventBus.js";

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
import { createCard, updateCard } from "../../src/services/card.service.js";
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

describe.each(["postgres", "sqlite"] as const)("whole deletion on %s", backend => {
  test.each(["link descendants", "identity", "stale", "access", "erased subtree", "live top", "live access"])("%s", async scenario => {
    const env = process.env;
    process.env = { ...env, HISTORY_DAYS: "7" };
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        const { id } = await ensurePasswordAdminUser(db);
        const owner = { subject: "user", id, accessScope: "all", canWrite: true } as const;
        const editor = { ...owner, id: randomUUID(), accessScope: "branches" } as const;
        await db.query("INSERT INTO users (id,email,role,access_scope) VALUES ($1,'editor@example.org','editor','branches')", [editor.id]);
        const grant = (node: string, level = "write") => db.query(
          "INSERT INTO branch_grants (id,node_id,user_id,level) VALUES ($1,$2,$3,$4)", [randomUUID(), node, editor.id, level]);
        const make = (title: string, parent_node_id?: string) =>
          createCard({ title, parent_node_id, card_type: "knowledge", content: "privatebranchtext" }, undefined, owner);
        const shared = await make("Shared");
        const other = await make("Other");
        await grant(shared.node_id);
        const parent = await make("Parent", shared.node_id);
        const root = await make("Lynx", parent.node_id);
        const mid = await make("Puma", root.node_id);
        const leaf = await make("Ocelot", mid.node_id);
        const side = await make("Tiger", root.node_id);
        await updateCard(null, leaf.card.id, { content: "second draft" }, 1, owner);
        await createSymlink(other.card.id, mid.node_id);
        await createSymlink(leaf.card.id, other.node_id);
        await createSymlink(side.card.id, mid.node_id);
        await db.query("UPDATE tree_nodes SET journal_limit = 6");
        const tree = async () => (await db.query(`SELECT n.*, c.title, c.content, c.card_timestamp,
          c.created_by_user_id, c.updated_by_user_id, c.updated_at FROM tree_nodes n JOIN cards c ON c.id=n.card_id ORDER BY n.id`)).rows;
        const before = await tree();
        const changes = async () => (await db.query("SELECT * FROM history_entries WHERE kind='change' AND action='restore_card' ORDER BY id")).rows;
        const state = async () => [await tree(), await changes(), (await db.query("SELECT * FROM card_revisions ORDER BY seq")).rows];
        const preview = async () => (await deletedCards(owner)).items.find(r => r.id === root.card.id)!.branch!;
        const bring = (expected: unknown, destination?: string | null) => restoreCard(root.card.id, owner, destination, expected);
        const stale = async (change: () => Promise<unknown>) => {
          const expected = (await preview()).confirmation;
          await change();
          const saved = await state();
          await expect(bring(expected, shared.node_id)).rejects.toMatchObject({ statusCode: 409 });
          expect(await state()).toEqual(saved);
        };
        if (scenario === "access") await grant(leaf.node_id, "none");
        await deleteNode(root.node_id, owner);
        expect((await deletedCards(owner)).items).toHaveLength(1);
        const initial = await preview();
        expect(initial.cards).toHaveLength(4);
        if (scenario === "link descendants") {
          // Reproduce a legacy snapshot with a canonical child and a link below a link.
          await db.query(
            "UPDATE deleted_nodes SET parent_node_id = (SELECT node_id FROM deleted_nodes WHERE card_id = $1 AND is_symlink) WHERE node_id = $2 OR (card_id = $3 AND is_symlink)",
            [other.card.id, leaf.node_id, side.card.id]);
          const shown = await preview();
          expect(shown.cards.find(c => c.id === leaf.card.id)).toMatchObject({
            parent: null, restore: false, single: true, missing: true,
          });
          expect(await bring(shown.confirmation)).toMatchObject({ restored: 3, links_omitted: true });
          expect(await restoreCard(leaf.card.id, owner, shared.node_id)).toMatchObject({ restored: 1 });
        } else if (scenario === "identity") {
          const app = Fastify();
          app.addHook("preHandler", async req => { req.mutationCaller = owner; });
          app.register(cardRoutes);
          try {
            const shown = (await app.inject("/cards/deleted")).json().items[0].branch.confirmation;
            expect(shown).toEqual(initial.confirmation);
            const refused = await app.inject({ method: "POST", url: "/cards/" + root.card.id + "/restore",
              payload: { branch: { ...shown, cards: [] } } });
            expect(refused.statusCode).toBe(409);
            expect(await changes()).toEqual([]);
          } finally { await app.close(); }
          const events: AtomEvent[] = [];
          const collect = (e: AtomEvent) => events.push(e);
          eventBus.onAtomEvent(collect);
          try {
            const results = await Promise.allSettled([bring(initial.confirmation), bring(initial.confirmation)]);
            expect(results.filter(r => r.status === "fulfilled")).toHaveLength(1);
          } finally { eventBus.offAtomEvent(collect); }
          expect(await tree()).toEqual(before);
          const ids = [root, mid, leaf, side].map(item => item.card.id).sort();
          expect(events.filter(e => e.type === "card:created").map(e => e.cardId).sort()).toEqual(ids);
          for (const { card } of [root, mid, leaf, side])
            expect((await searchCards({ query: card.title })).map(r => r.card_id)).toContain(card.id);
          expect((await db.query("SELECT card_id, deletion_id FROM card_revisions WHERE kind='restore' ORDER BY card_id")).rows)
            .toEqual(ids.map(card_id => ({ card_id, deletion_id: initial.confirmation.deletion })));
          const log = await changes();
          expect(log).toMatchObject([{ node_id: root.node_id }]);
          expect(JSON.stringify(log)).not.toMatch(/Lynx|privatebranchtext|Puma/);
          expect(JSON.stringify(log)).not.toContain(leaf.node_id);
          await deleteNode(root.node_id, owner);
          const expired = (await preview()).confirmation;
          await db.query("UPDATE deleted_nodes SET deleted_at=$1", ["2000-01-01T00:00:00.000Z"]);
          expect((await deletedCards(owner)).items).toEqual([]);
          const saved = await state();
          await expect(bring(expired)).rejects.toMatchObject({ statusCode: 404 });
          expect(await state()).toEqual(saved);
        } else if (scenario === "live top") {
          const app = Fastify();
          app.addHook("preHandler", async req => { req.mutationCaller = owner; });
          app.register(cardRoutes);
          try {
            const url = "/cards/" + root.card.id + "/restore";
            const post = (branch?: unknown) => app.inject({ method: "POST", url, payload: { branch } });
            expect((await post()).statusCode).toBe(200);
            const live = (await preview()).confirmation;
            await moveNode(root.node_id, { parent_node_id: other.node_id }, owner);
            expect((await post(live)).statusCode).toBe(409);
            const saved = await state();
            expect((await post(initial.confirmation)).statusCode).toBe(409);
            expect(await state()).toEqual(saved);
            const refreshed = (await app.inject("/cards/deleted")).json().items;
            expect(refreshed).toHaveLength(1);
            const [entry] = refreshed;
            expect(entry).toMatchObject({ id: root.card.id, missing: false, place: "Other" });
            expect(entry.branch.cards[0]).toMatchObject({ id: root.card.id, live: true, restore: false, single: false });
            expect(entry.branch.cards.filter((c: { restore: boolean }) => c.restore)).toHaveLength(3);
            expect((await deletedCards(owner, "Lynx")).items[0].branch).toEqual(entry.branch);
            const response = await post(entry.branch.confirmation);
            expect(response.statusCode).toBe(200);
            expect(response.json()).toMatchObject({ restored: 3, node_id: root.node_id, links_omitted: false });
            expect(await tree()).toEqual(before.map(n => n.id === root.node_id ? saved[0].find(r => r.id === root.node_id) : n));
            expect((await changes()).map(r => r.node_id)).toEqual([root.node_id, root.node_id]);
            expect((await db.query("SELECT card_id FROM card_revisions WHERE kind='restore' AND deletion_id=$1",
              [initial.confirmation.deletion])).rows).toHaveLength(4);
            expect((await deletedCards(owner)).items).toEqual([]);
            expect((await post(entry.branch.confirmation)).statusCode).toBe(409);
            expect(await changes()).toHaveLength(2);
          } finally { await app.close(); }
        } else if (scenario === "live access") {
          const prior = (await deletedCards(editor)).items[0].branch!;
          await restoreCard(root.card.id, editor);
          await expect(restoreCard(root.card.id, editor, undefined, prior.confirmation)).rejects.toMatchObject({ statusCode: 409 });
          const refreshed = (await deletedCards(editor)).items[0].branch!;
          expect(refreshed.cards[0]).toMatchObject({ live: true, restore: false });
          await moveNode(root.node_id, { parent_node_id: other.node_id }, owner);
          expect((await deletedCards(editor)).items).toEqual([]);
          await expect(restoreCard(root.card.id, editor, undefined, refreshed.confirmation)).rejects.toMatchObject({ statusCode: 404 });
          await moveNode(root.node_id, { parent_node_id: parent.node_id }, owner);
          expect(await restoreCard(root.card.id, editor, undefined, refreshed.confirmation)).toMatchObject({ restored: 3 });
        } else if (scenario === "erased subtree") {
          await stale(() => eraseVersions(mid.card.id, true, owner));
          await stale(() => restoreCard(side.card.id, owner, other.node_id));
          await stale(() => deleteNode(side.node_id, owner));
          const current = await preview();
          expect(current.cards.filter(c => c.restore).map(c => c.id)).toEqual([root.card.id]);
          await updateCard(null, parent.card.id, { title: "Renamed" }, 1, owner);
          const app = Fastify();
          app.addHook("preHandler", async req => { req.mutationCaller = owner; });
          app.register(cardRoutes);
          try {
            const result = await app.inject({ method: "POST", url: "/cards/" + root.card.id + "/restore",
              payload: { branch: current.confirmation } });
            expect(result.statusCode).toBe(200);
            expect(result.json()).toMatchObject({ restored: 1, links_omitted: true });
          } finally { await app.close(); }
          expect((await tree()).filter(n => [mid.card.id, leaf.card.id, side.card.id].includes(n.card_id))).toEqual([]);
          await restoreCard(side.card.id, owner);
          expect((await changes()).map(r => r.node_id)).toContain(side.node_id);
        } else if (scenario === "stale") {
          await stale(() => restoreCard(mid.card.id, owner, other.node_id));
          await stale(() => eraseVersions(side.card.id, true, owner));
          await stale(() => deleteNode(parent.node_id, owner));
          await stale(() => restoreCard(parent.card.id, owner));
          await deleteNode(parent.node_id, owner);
          expect(await bring((await preview()).confirmation, shared.node_id)).toMatchObject({ links_omitted: true });
          const restored = await tree();
          expect(restored).toEqual(expect.arrayContaining([expect.objectContaining({ id: mid.node_id, parent_node_id: other.node_id }),
            expect.objectContaining({ id: leaf.node_id, parent_node_id: mid.node_id }),
            expect.objectContaining({ id: root.node_id, parent_node_id: shared.node_id })]));
          expect(restored.some(n => n.card_id === side.card.id)).toBe(false);
        } else {
          const blockedBranch = async () => {
            await expect(restoreCard(root.card.id, editor, undefined, (await preview()).confirmation)).rejects.toMatchObject({ statusCode: 404 });
            expect((await preview()).cards.some(c => c.warning)).toBe(true);
          };
          await blockedBranch();
          const singles = (await deletedCards(editor)).items;
          expect(singles).toMatchObject([{ id: root.card.id, title: "Lynx", warning: false }]);
          expect(singles[0]).not.toHaveProperty("branch");
          expect(JSON.stringify(singles)).not.toMatch(/Puma|Ocelot|Tiger|count/);
          await restoreCard(root.card.id, editor);
          expect((await deletedCards(editor)).items.map(r => r.id).sort()).toEqual([mid.card.id, side.card.id].sort());
          await blockedBranch();
          await bring((await preview()).confirmation);
          await db.query("UPDATE deleted_nodes SET deleted_at=$1", ["2000-01-01T00:00:00.000Z"]);
          await grant(parent.node_id, "none");
          await deleteNode(root.node_id, owner);
          await stale(async () => {
            await deleteNode(parent.node_id, owner);
            await restoreCard(parent.card.id, owner);
          });
          expect((await deletedCards(editor)).items).toEqual([]);
          await blockedBranch();
          await bring((await preview()).confirmation);
          await db.query("UPDATE deleted_nodes SET deleted_at=$1", ["2000-01-01T00:00:00.000Z"]);
          await moveNode(parent.node_id, { parent_node_id: other.node_id }, owner);
          await deleteNode(root.node_id, owner);
          await moveNode(parent.node_id, { parent_node_id: shared.node_id }, owner);
          expect((await deletedCards(editor)).items).toEqual([]);
          await expect(restoreCard(root.card.id, editor, undefined, (await preview()).confirmation)).rejects.toMatchObject({ statusCode: 404 });
          await grant(parent.node_id);
          const allowed = (await deletedCards(editor)).items[0].branch!;
          expect(JSON.stringify(allowed)).not.toContain(other.node_id);
          const result = await restoreCard(root.card.id, editor, undefined, allowed.confirmation);
          expect(result.links_omitted).toBe(true);
          expect(JSON.stringify(result)).not.toContain(other.node_id);
          expect((await tree()).filter(n => n.is_symlink)).toHaveLength(1);
        }
      });
    } finally { process.env = env; }
  });
});
