import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("migration 018 on %s", (backend) => {
  it("preserves legacy access and enforces grant subjects across restarts", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      const user = randomUUID();
      const key = randomUUID();
      const card = randomUUID();
      const node = randomUUID();
      await db.query("INSERT INTO users (id, email) VALUES ($1, 'upgrade@example.test')", [user]);
      await db.query("INSERT INTO agents (id, agent_id, secret_hash) VALUES ($1, 'legacy', 'fixture')", [key]);
      await db.query("INSERT INTO cards (id, card_type, title, created_by, updated_by) VALUES ($1, 'knowledge', 'Legacy', 'creator', 'editor')", [card]);
      await db.query("INSERT INTO tree_nodes (id, card_id) VALUES ($1, $2)", [node, card]);

      await upgrade();
      for (const table of ["groups", "group_members", "branch_grants", "user_identities", "move_requests", "history_entries"]) {
        expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
      }
      for (const table of ["users", "agents"]) {
        expect((await db.query(`SELECT access_scope FROM ${table}`)).rows).toEqual([{ access_scope: "all" }]);
      }
      expect((await db.query("SELECT created_by, updated_by, created_by_user_id, created_by_key_id FROM cards")).rows)
        .toEqual([{ created_by: "creator", updated_by: "editor", created_by_user_id: null, created_by_key_id: null }]);

      await db.query("UPDATE agents SET access_scope = 'branches' WHERE id = $1", [key]);
      await db.query("UPDATE cards SET created_by_key_id = $1 WHERE id = $2", [key, card]);
      const insertGrant = "INSERT INTO branch_grants (id, node_id, user_id, key_id, level) VALUES ($1, $2, $3, $4, 'read')";
      const grant = randomUUID();
      await db.query(insertGrant, [grant, node, null, key]);
      await upgrade();
      expect((await db.query("SELECT id, key_id, level FROM branch_grants")).rows)
        .toEqual([{ id: grant, key_id: key, level: "read" }]);
      expect((await db.query("SELECT access_scope FROM agents")).rows).toEqual([{ access_scope: "branches" }]);
      await expect(db.query(insertGrant, [randomUUID(), node, null, key]))
        .rejects.toMatchObject({ code: backend === "postgres" ? "23505" : "SQLITE_CONSTRAINT_UNIQUE" });
      for (const [userId, keyId] of [[null, null], [user, key]]) {
        await expect(db.query(insertGrant, [randomUUID(), node, userId, keyId]))
          .rejects.toMatchObject({ code: backend === "postgres" ? "23514" : "SQLITE_CONSTRAINT_CHECK" });
      }
      await db.query("DELETE FROM agents WHERE id = $1", [key]);
      expect((await db.query("SELECT id FROM branch_grants")).rows).toEqual([]);
      expect((await db.query("SELECT created_by_key_id FROM cards")).rows).toEqual([{ created_by_key_id: null }]);
    });
  });
});
