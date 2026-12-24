import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { eventsRoutes } from "../../src/api/routes/events.js";
import { eventBus } from "../../src/events/eventBus.js";
import { setDb } from "../../src/db/client.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { selectCardById } from "../../src/db/queries/cards.js";
import { withMigration017 } from "./migration-018-fixture.js";

test.each(["all", "branches"] as const)("SSE enforces branch access after joining with %s scope", async initialScope => {
  await withMigration017("sqlite", async (db, upgrade) => {
    await upgrade();
    setDb(db);
    const user = await ensurePasswordAdminUser(db);
    await db.query("UPDATE users SET role = 'editor', access_scope = $1 WHERE id = $2", [initialScope, user.id]);
    async function place(title: string, parent: string | null = null) {
      const cardId = randomUUID();
      const nodeId = randomUUID();
      await db.query("INSERT INTO cards (id, title, card_type) VALUES ($1, $2, 'knowledge')", [cardId, title]);
      await db.query("INSERT INTO tree_nodes (id, card_id, parent_node_id, position) VALUES ($1, $2, $3, '0000000001')",
        [nodeId, cardId, parent]);
      return { cardId, nodeId, data: (await selectCardById(db, cardId))! };
    }
    const root = await place("visible root");
    const privateRoot = await place("private root");
    const moving = await place("moving card", root.nodeId);
    const emit = ({ cardId, data }: typeof root) => {
      eventBus.emitAtomEvent({ type: "card:updated", cardId, data, actor: null });
    };
    const grant = async (nodeId: string) => db.query(
      "INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1, $2, $3, 'read')",
      [randomUUID(), nodeId, user.id],
    );
    await grant(root.nodeId);

    const app = Fastify();
    app.addHook("preHandler", async req => {
      req.jwtUser = { id: user.id, email: user.email, name: "Fixture", role: "editor" };
      if (initialScope === "branches") {
        req.branchCaller = { subject: "user", id: user.id, accessScope: "branches", canWrite: true };
      }
    });
    await app.register(eventsRoutes);
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    try {
      const response = await fetch(url + "/events", { signal: controller.signal });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = "";
      async function nextEvent() {
        while (!buffered.includes("\n\n")) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("SSE closed before the expected event");
          buffered += chunk.value;
        }
        const end = buffered.indexOf("\n\n");
        const message = JSON.parse(buffered.slice(0, end).slice("data: ".length));
        buffered = buffered.slice(end + 2);
        return message;
      }
      if (initialScope === "all") {
        emit(privateRoot);
        expect(await nextEvent()).toMatchObject({ type: "card:updated", cardId: privateRoot.cardId });
        await db.query("UPDATE users SET access_scope = 'branches' WHERE id = $1", [user.id]);
        emit(privateRoot);
        expect(await nextEvent()).toEqual({ type: "node:deleted", nodeId: privateRoot.nodeId });
      }

      emit(privateRoot);
      emit(root);
      expect(await nextEvent()).toMatchObject({ type: "card:updated", cardId: root.cardId });

      await db.query("UPDATE tree_nodes SET parent_node_id = $1 WHERE id = $2", [privateRoot.nodeId, moving.nodeId]);
      emit(moving);
      expect(await nextEvent()).toEqual({ type: "node:deleted", nodeId: moving.nodeId });

      await grant(privateRoot.nodeId);
      emit(moving);
      expect(await nextEvent()).toMatchObject({ type: "card:updated", cardId: moving.cardId });

      await db.query("UPDATE users SET is_active = FALSE WHERE id = $1", [user.id]);
      emit(root);
      expect(await reader.read()).toMatchObject({ done: true });
    } finally {
      controller.abort();
      await app.close();
    }
  });
});
