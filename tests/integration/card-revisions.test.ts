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
import { createCard, updateCard } from "../../src/services/card.service.js";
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
      await expect(updateCard(card.id, { title: "failed" })).rejects.toThrow();
      await expect(createCard({ card_type: "knowledge", title: "failed" })).rejects.toThrow();
      expect((await db.query("SELECT * FROM cards")).rows).toEqual(before.rows);
      expect((await db.query("SELECT * FROM tree_nodes")).rows).toHaveLength(1);
    });
  });
});
