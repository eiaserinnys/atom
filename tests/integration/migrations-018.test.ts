import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("migration 018 on %s", (backend) => {
  it("adds account fields and tables, preserves data on restart, and limits pending moves", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      const user = randomUUID();
      const card = randomUUID();
      const node = randomUUID();
      const request = randomUUID();
      await db.query("INSERT INTO users (id, email) VALUES ($1, 'upgrade@example.test')", [user]);
      await db.query("INSERT INTO cards (id, card_type, title, created_by, updated_by) VALUES ($1, 'knowledge', 'Legacy', 'creator', 'editor')", [card]);
      await db.query("INSERT INTO tree_nodes (id, card_id) VALUES ($1, $2)", [node, card]);

      await upgrade();
      expect((await db.query("SELECT soulstream_user_id FROM users")).rows).toEqual([{ soulstream_user_id: null }]);
      expect((await db.query("SELECT created_by, updated_by, created_by_user_id, created_by_agent_profile_id FROM cards")).rows)
        .toEqual([{ created_by: "creator", updated_by: "editor", created_by_user_id: null, created_by_agent_profile_id: null }]);
      await db.query("UPDATE users SET soulstream_user_id = $1 WHERE id = $2", [user, user]);
      await expect(db.query("INSERT INTO users (id, email, soulstream_user_id) VALUES ($1, 'duplicate@example.test', $2)", [randomUUID(), user]))
        .rejects.toMatchObject({ code: backend === "postgres" ? "23505" : "SQLITE_CONSTRAINT_UNIQUE" });
      await db.query("INSERT INTO principals (kind, soulstream_id, display_name) VALUES ('user', $1, 'Owner'), ('agent', $2, 'Agent')", [user, user]);
      await db.query("INSERT INTO audit_outbox (entry_id, occurred_at, entry) VALUES ($1, CURRENT_TIMESTAMP, '{}')", [request]);

      const insertRequest = "INSERT INTO move_requests (id, node_id, requested_by_user_id) VALUES ($1, $2, $3)";
      await db.query(insertRequest, [request, node, user]);
      await upgrade();
      expect((await db.query("SELECT soulstream_user_id FROM users")).rows).toEqual([{ soulstream_user_id: user }]);
      expect((await db.query("SELECT display_name FROM principals ORDER BY kind")).rows)
        .toEqual([{ display_name: "Agent" }, { display_name: "Owner" }]);
      expect((await db.query("SELECT entry_id FROM audit_outbox")).rows).toEqual([{ entry_id: request }]);
      expect((await db.query("SELECT id, status FROM move_requests")).rows).toEqual([{ id: request, status: "pending" }]);
      await expect(db.query(insertRequest, [randomUUID(), node, user]))
        .rejects.toMatchObject({ code: backend === "postgres" ? "23505" : "SQLITE_CONSTRAINT_UNIQUE" });
      await db.query("UPDATE move_requests SET status = 'approved' WHERE id = $1", [request]);
      await db.query(insertRequest, [randomUUID(), node, user]);
      await db.query("DELETE FROM tree_nodes WHERE id = $1", [node]);
      expect((await db.query("SELECT id FROM move_requests")).rows).toEqual([]);
    });
  });
});
