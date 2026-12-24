import Fastify from "fastify";
import { eventsRoutes } from "../../src/api/routes/events.js";
import { setDb } from "../../src/db/client.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { executeBatchOp } from "../../src/services/batch.service.js";
import { createCard } from "../../src/services/card.service.js";
import { updateNodeProperties } from "../../src/services/tree.service.js";
import { withMigration017 } from "./migration-018-fixture.js";

test("whole-tree viewers receive read-only node payloads for live updates and batch moves", async () => {
  await withMigration017("sqlite", async (db, upgrade) => {
    await upgrade();
    setDb(db);
    const user = await ensurePasswordAdminUser(db);
    await db.query("UPDATE users SET role = 'viewer' WHERE id = $1", [user.id]);
    const root = await createCard({ title: "Destination", card_type: "structure" });
    const child = await createCard({ title: "Existing child", card_type: "knowledge", parent_node_id: root.node_id });
    const moved = await createCard({ title: "Moving card", card_type: "knowledge" });

    const app = Fastify();
    app.addHook("preHandler", async (req) => {
      req.jwtUser = { id: user.id, email: user.email, name: "Viewer", role: "viewer" };
    });
    await app.register(eventsRoutes);
    const url = await app.listen({ host: "127.0.0.1", port: 0 });
    const controller = new AbortController();
    try {
      const response = await fetch(url + "/events", { signal: controller.signal });
      const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
      let buffered = "";
      async function nextEvent() {
        let end = buffered.indexOf("\n\n");
        while (end < 0) {
          const chunk = await reader.read();
          if (chunk.done) throw new Error("The event stream closed early");
          buffered += chunk.value;
          end = buffered.indexOf("\n\n");
        }
        const frame = buffered.slice(0, end);
        buffered = buffered.slice(end + 2);
        return JSON.parse(frame.slice("data: ".length));
      }
      const readOnly = { access_level: "read", placement_writable: false, move_allowed: false };
      await updateNodeProperties(child.node_id, { journal_limit: 1 });
      expect(await nextEvent()).toMatchObject({ type: "node:updated", node: { id: child.node_id, ...readOnly } });

      await executeBatchOp({ moves: [{ node_id: moved.node_id, new_parent_node_id: root.node_id }] });
      expect(await nextEvent()).toMatchObject({
        type: "batch:completed",
        patches: [{
          type: "node:moved",
          node: { id: moved.node_id, ...readOnly },
          affectedNodes: expect.arrayContaining([expect.objectContaining({ id: child.node_id, ...readOnly })]),
        }],
      });
    } finally {
      controller.abort();
      await app.close();
    }
  });
});
