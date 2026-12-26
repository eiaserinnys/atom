import { randomUUID } from "node:crypto";
import { systemRoutes } from "../../src/api/routes/system.js";
import { createSymlink, deleteNode } from "../../src/services/tree.service.js";
import { expireRevisions, revisionCutoff } from "../../src/services/history/card-revision-expiry.js";
import cookie from "@fastify/cookie";
import bcrypt from "bcryptjs";
import Fastify from "fastify";
import { authMiddleware } from "../../src/api/middleware/auth.js";
import { batchRoutes } from "../../src/api/routes/batch.js";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { mcpRoutes } from "../../src/api/routes/mcp.js";
import { passwordLoginRoutes } from "../../src/api/routes/password_login.js";
import { treeRoutes } from "../../src/api/routes/tree.js";
import { setDb } from "../../src/db/client.js";
import { insertAgent } from "../../src/db/queries/agents.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { withMigration017 } from "./migration-018-fixture.js";

import { updateCardSnapshot } from "../../src/db/queries/cards.js";
import { createCard, deleteCard, updateCard } from "../../src/services/card.service.js";
import { requestNodeMove, decideMoveRequest } from "../../src/services/move-request.service.js";

const password = "history-fixture-password";
const keySecret = "local-history-agent-key";

describe.each(["postgres", "sqlite"] as const)("card revisions on %s", backend => {
  test("records dashboard, MCP and batch changes with their writers and locations", async () => {
    const previousEnv = process.env;
    process.env = { ...previousEnv, DASHBOARD_ADMIN_PASSWORD: password,
      JWT_SECRET: "history-fixture-signing-secret" };
    for (const name of ["AUTH_BYPASS", "GOOGLE_CLIENT_ID", "SLACK_CLIENT_ID", "SOULSTREAM_ORCH_URL"]) delete process.env[name];
    try {
      await withMigration017(backend, async (db, upgrade) => {
        await upgrade();
        setDb(db);
        delete process.env.HISTORY_DAYS;
        const admin = await ensurePasswordAdminUser(db);
        const key = await insertAgent(db, { agent_id: "history-key", secret_hash: await bcrypt.hash(keySecret, 4), scope: "write" });
        const app = Fastify();
        app.register(cookie);
        app.addHook("preHandler", authMiddleware);
        app.register(passwordLoginRoutes);
        app.register(cardRoutes);
        app.register(treeRoutes);
        app.register(batchRoutes);
        app.register(mcpRoutes, { neighborService: {
          get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
          waitForLoad: async () => undefined,
        } });
        try {
          const login = await app.inject({ method: "POST", url: "/api/auth/password-login", payload: { password } });
          expect(login.statusCode).toBe(200);
          const headers = { cookie: "atom_auth=" + login.cookies.find(item => item.name === "atom_auth")!.value };
          const rest = (method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", url: string, payload?: object) =>
            app.inject({ method, url, payload, headers });
          const mcp = async (name: string, args: object) => {
            const response = await app.inject({
              method: "POST", url: "/mcp",
              headers: { "x-api-key": keySecret, accept: "application/json, text/event-stream" },
              payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
            });
            expect(response.statusCode).toBe(200);
            const event = response.body.split("\n").find(line => line.startsWith("data: "));
            const { result } = event ? JSON.parse(event.slice(6)) : response.json();
            if (result.isError) throw new Error(result.content[0].text);
            return result.content[0].text;
          };
          const rows = async (id: string) => (await db.query(
            "SELECT * FROM card_revisions WHERE card_id = $1 ORDER BY seq", [id],
          )).rows;
          for (const batch of [false, true]) {
            const { id } = (await rest("POST", "/cards", { title: "Validate", content: "before" })).json();
            const edit = (expected_version: unknown) => {
              const fields = { content: "after", expected_version };
              return batch ? rest("POST", "/batch", { updates: [{ card_id: id, ...fields }] })
                : rest("PUT", "/cards/" + id, fields);
            };
            expect((await edit("1")).statusCode).toBe(400);
            expect((await rest("GET", "/cards/" + id)).json()).toMatchObject({ version: 1, content: "before" });
            expect(await rows(id)).toHaveLength(1);
            expect((await edit(1)).statusCode).toBe(200);
            expect(await rows(id)).toMatchObject([{ kind: "create" }, { kind: "edit", version: 1, content: "before" }]);
            const path = "/cards/" + id + "/versions";
            expect((await rest("GET", path + "/1/compare/2")).json().changed).toEqual(["content"]);
            expect((await rest("POST", path + "/1/restore", { expected_version: 1 })).statusCode).toBe(409);
            expect((await rest("POST", path + "/1/restore", { expected_version: 2 })).statusCode).toBe(200);
            expect((await rows(id))[2]).toMatchObject({ reverted_to_version: 1, actor_user_id: admin.id });
          }
          const root = (await rest("POST", "/cards", { title: "Root", card_type: "structure" })).json();
          const parent = (await rest("POST", "/cards", {
            title: "Parent", card_type: "structure", parent_node_id: root.node_id,
          })).json();
          const card = JSON.parse(await mcp("create_card", {
            title: "Child", content: "zero", card_type: "knowledge", parent_node_id: parent.node_id,
          }));
          const home = { home_node_id: card.node_id, ancestor_ids: JSON.stringify([parent.node_id, root.node_id]) };
          const userActor = { actor_user_id: admin.id, actor_key_id: null };
          const keyActor = { actor_user_id: null, actor_key_id: key.id };
          expect(await rows(root.id)).toMatchObject([{ kind: "create", ...userActor, ancestor_ids: "[]" }]);
          expect((await rest("PUT", "/cards/" + card.id, { content: "one" })).statusCode).toBe(200);
          await mcp("update_card", { card_id: card.id, content: "two" });
          expect((await rest("POST", "/batch", { updates: [{ card_id: card.id, content: "three" }] })).statusCode).toBe(200);
          await mcp("batch_op", { updates: [{ card_id: card.id, content: "four" }] });
          expect(await updateCard(card.id, { title: "refused" }, 1)).toMatchObject({ conflict: true });
          expect(await rows(card.id)).toMatchObject([
            { ...home, kind: "create", content: null, ...keyActor },
            ...["zero", "one", "two", "three"].map((content, i) => ({
              ...home, kind: "edit", title: "Child", version: i + 1, content,
              author_user_id: i % 2 ? admin.id : null, author_key_id: i % 2 ? null : key.id,
              ...(i % 2 ? keyActor : userActor),
            })),
          ]);

          await mcp("batch_op", { creates: [{ temp_id: "leaf", title: "Leaf", card_type: "knowledge",
            parent_node_id: card.node_id, source_type: "slack", source_ref: "channel" }] });
          const leaf = (await db.query("SELECT id FROM cards WHERE title = 'Leaf'")).rows[0];
          await updateCardSnapshot(db, leaf.id, "fresh", "channel");
          const linkedHistory = (await rest("GET", "/cards/" + leaf.id + "/versions")).json();
          expect(linkedHistory.items[0].created_at).toBe(new Date((await rows(leaf.id))[0].created_at).toISOString());
          expect(linkedHistory.items[0]).not.toHaveProperty("written_at");
          const link = JSON.parse(await mcp("create_symlink", { card_id: card.id, parent_node_id: root.node_id }));
          await mcp("move_node", { node_id: link.id, parent_node_id: null });
          await mcp("move_node", { node_id: card.node_id, parent_node_id: parent.node_id });
          await mcp("move_node", { node_id: card.node_id, parent_node_id: null });
          expect((await rest("PUT", "/tree/" + card.node_id + "/move", { parent_node_id: root.node_id })).statusCode).toBe(200);
          await mcp("batch_op", { moves: [{ node_id: card.node_id, new_parent_node_id: parent.node_id }] });
          await mcp("batch_op", { child_orders: [{ parent_node_id: root.node_id, order: [parent.node_id, card.node_id] }] });
          const request = await requestNodeMove(card.node_id, parent.node_id,
            { subject: "key", id: key.id, accessScope: "all", canWrite: true });
          await decideMoveRequest(request.id, "approved", { subject: "user", id: admin.id, accessScope: "all", canWrite: true });
          const paths = [home.ancestor_ids, "[]", JSON.stringify([root.node_id]), home.ancestor_ids,
            JSON.stringify([root.node_id]), home.ancestor_ids];
          expect((await rows(card.id)).slice(5)).toMatchObject([keyActor, userActor, keyActor, keyActor, userActor].map(
            (actor, i) => ({ ...actor, kind: "move", version: 5, title: null, content: null,
              ancestor_ids: paths[i], new_ancestor_ids: paths[i + 1] }),
          ));
          expect(await rows(leaf.id)).toMatchObject([{ kind: "create", ...keyActor,
            ancestor_ids: JSON.stringify([card.node_id, parent.node_id, root.node_id]) }]);

          await updateCard(card.id, { title: "anonymous" });
          await updateCard(card.id, { title: "again" });
          expect((await rows(card.id)).slice(-2)).toMatchObject([
            { author_key_id: key.id, actor_key_id: null, actor_user_id: null },
            { author_key_id: null, author_user_id: null, title: "anonymous" },
          ]);
        } finally {
          await app.close();
        }
      });
    } finally {
      process.env = previousEnv;
    }
  });

  test("rolls back a failed record and serializes competing edits", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const { card } = await createCard({ card_type: "knowledge", title: "before" });
      await Promise.all(["first", "second"].map(title => updateCard(card.id, { title })));
      const history = await db.query("SELECT version, title FROM card_revisions WHERE kind = 'edit' ORDER BY seq");
      expect(history.rows).toEqual([{ version: 1, title: "before" }, { version: 2, title: expect.stringMatching(/^(first|second)$/) }]);
      const before = await db.query("SELECT * FROM cards");
      expect(before.rows[0].version).toBe(3);
      expect(before.rows[0].title).not.toBe(history.rows[1].title);
      await db.query("ALTER TABLE card_revisions RENAME TO unavailable");
      await expect(updateCard(card.id, { title: "failed" })).rejects.toMatchObject({ message: expect.stringContaining("card_revisions") });
      await expect(createCard({ card_type: "knowledge", title: "failed" })).rejects.toMatchObject({ message: expect.stringContaining("card_revisions") });
      expect((await db.query("SELECT * FROM cards")).rows).toEqual(before.rows);
      expect((await db.query("SELECT * FROM tree_nodes")).rows).toHaveLength(1);
    });
  });

  test("preserves restore inputs, expires complete groups and wipes both tables", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const admin = await ensurePasswordAdminUser(db);
      const user = { subject: "user", id: admin.id, accessScope: "all", canWrite: true } as const;
      const key = await insertAgent(db, { agent_id: "writer", secret_hash: "unused", scope: "write" });
      const writer = { ...user, subject: "key", id: key.id } as const;
      const create = (title: string, parent_node_id?: string) => createCard("writer", {
        title, parent_node_id, card_type: "knowledge", content: title + " text",
      }, writer);
      const live = await create("live");
      const root = await create("root");
      const child = await create("child", root.node_id);
      await updateCard("editor", child.card.id, { content: "last text" }, undefined, user);
      const inside = await createSymlink(live.card.id, root.node_id);
      const outside = await createSymlink(child.card.id, live.node_id);
      await db.query("UPDATE tree_nodes SET journal_limit = 7 WHERE id = $1", [child.node_id]);
      await db.query("INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1, $2, $3, 'read')",
        [randomUUID(), child.node_id, admin.id]);
      const times = (await db.query(
        `SELECT CAST(c.card_timestamp AS TEXT) AS card_time, CAST(n.created_at AS TEXT) AS node_time
         FROM cards c JOIN tree_nodes n ON n.card_id = c.id WHERE n.id = $1`, [child.node_id],
      )).rows[0];
      await deleteNode(root.node_id, writer);
      const deleted = async () => (await db.query(
        "SELECT *, CAST(card_created_at AS TEXT) AS card_time FROM card_revisions WHERE kind = 'delete' ORDER BY seq",
      )).rows;
      const nodes = async () => (await db.query(
        "SELECT *, CAST(node_created_at AS TEXT) AS node_time FROM deleted_nodes",
      )).rows;
      const cards = await deleted();
      const group = cards[0].deletion_id;
      expect(cards).toMatchObject([
        { deletion_id: group, card_id: root.card.id, content: "root text" },
        { deletion_id: group, card_id: child.card.id, content: "last text", version: 2, actor_key_id: key.id,
          author_user_id: admin.id, created_by_key_id: key.id, created_by: "writer", updated_by: "editor",
          card_time: times.card_time, ancestor_ids: JSON.stringify([root.node_id]) },
      ]);
      expect(Boolean(cards[1].had_own_grants)).toBe(true);
      const removed = await nodes();
      expect(removed.map(n => n.node_id).sort()).toEqual([root.node_id, child.node_id, inside.id, outside.id].sort());
      expect(removed.every(n => n.deletion_id === group && +new Date(n.deleted_at) === +new Date(cards[0].created_at))).toBe(true);
      const saved = removed.find(n => n.node_id === child.node_id);
      expect(saved).toMatchObject({ node_time: times.node_time, journal_limit: 7, parent_node_id: root.node_id });
      expect(Boolean(saved.had_own_grants)).toBe(true);
      const single = await createCard({ title: "single", card_type: "knowledge", content: "alone" }, undefined, user);
      await deleteCard(single.card.id, user);
      expect((await deleted())[2]).toMatchObject({ card_id: single.card.id, content: "alone", created_by_user_id: admin.id });
      const link = await createSymlink(live.card.id, null);
      await deleteNode(link.id);
      expect(await deleted()).toHaveLength(3);
      expect(await nodes()).toHaveLength(6);
      const current = async () => (await db.query("SELECT * FROM cards JOIN tree_nodes ON tree_nodes.card_id = cards.id")).rows;
      const before = await current();
      const boundary = new Date(cards[0].created_at);
      const now = new Date(+boundary + 30 * 86400000);
      expect(revisionCutoff(now)).toBe(boundary.toISOString());
      const old = new Date(+boundary - 1).toISOString();
      await db.query("UPDATE deleted_nodes SET deleted_at = $1 WHERE node_id = $2", [old, link.id]);
      await db.query("UPDATE card_revisions SET created_at = $1 WHERE kind = 'edit'", [old]);
      await expireRevisions(db, now);
      expect(await deleted()).toHaveLength(3);
      expect(await nodes()).toHaveLength(5);
      expect((await db.query("SELECT id FROM card_revisions WHERE kind = 'edit'")).rows).toEqual([]);
      await expireRevisions(db, new Date(+now + 1));
      expect((await deleted()).filter(r => r.deletion_id === group)).toEqual([]);
      expect((await nodes()).filter(n => n.deletion_id === group)).toEqual([]);
      expect(await current()).toEqual(before);
      const app = Fastify();
      app.register(systemRoutes);
      try {
        expect((await app.inject({ method: "DELETE", url: "/test/reset" })).statusCode).toBe(204);
        expect(await nodes()).toEqual([]);
        expect((await db.query("SELECT * FROM card_revisions")).rows).toEqual([]);
      } finally {
        await app.close();
      }
    });
  });
});
