import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("migration 023 on %s", (backend) => {
  it("preserves cards, retains history and expires only whole deletions", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      const card = randomUUID(), user = randomUUID(), key = randomUUID();
      await db.query("INSERT INTO users (id, email) VALUES ($1, 'editor@example.test')", [user]);
      await db.query("INSERT INTO agents (id, agent_id, secret_hash) VALUES ($1, 'writer', 'hash')", [key]);
      for (const id of [card, randomUUID()]) {
        await db.query("INSERT INTO cards (id, card_type, title) VALUES ($1, 'knowledge', 'Legacy')", [id]);
      }
      const cards = "SELECT * FROM cards ORDER BY id";
      const before = (await db.query(cards)).rows;
      await upgrade();
      await upgrade();
      expect((await db.query(cards)).rows).toEqual(before.map(row => ({
        ...row, updated_by_user_id: null, updated_by_key_id: null,
        last_checked_at: null, last_checked_by_user_id: null, last_checked_by_key_id: null, dispute_state: null,
      })));
      for (const table of ["card_revisions", "deleted_nodes"]) {
        expect((await db.query(`SELECT * FROM ${table}`)).rows).toEqual([]);
      }
      await db.query("UPDATE cards SET updated_by_user_id=$1, updated_by_key_id=$2", [user, key]);
      const add = (kind: string, group: string | null, date: string) => db.query(
        `INSERT INTO card_revisions (id,card_id,version,kind,author_user_id,actor_key_id,
          deletion_id,written_at,created_at) VALUES ($1,$2,1,$3,$4,$5,$6,$7,$8)`,
        [randomUUID(), card, kind, user, key, group, date, date]);
      const old = "2026-01-01", expired = randomUUID(), mixed = randomUUID();
      await add("edit", null, old);
      await expect(add("edit", null, old)).rejects.toMatchObject({
        code: backend === "postgres" ? "23505" : "SQLITE_CONSTRAINT_UNIQUE",
      });
      for (const group of [expired, mixed]) {
        for (const date of [old, group === expired ? old : "2026-02-02"]) {
          await add("delete", group, date);
          await db.query("INSERT INTO deleted_nodes (deletion_id,node_id,card_id,position) VALUES ($1,$2,$3,'a')",
            [group, randomUUID(), card]);
        }
      }
      await db.query("DELETE FROM cards WHERE id=$1", [card]);
      await db.query("DELETE FROM users WHERE id=$1", [user]);
      const editors = "SELECT updated_by_user_id, updated_by_key_id FROM cards";
      expect((await db.query(editors)).rows).toEqual([{ updated_by_user_id: null, updated_by_key_id: key }]);
      const ids = "SELECT author_user_id, actor_key_id FROM card_revisions";
      expect((await db.query(ids)).rows).toEqual(Array(5).fill({ author_user_id: null, actor_key_id: key }));
      await db.query("DELETE FROM agents WHERE id=$1", [key]);
      expect((await db.query(editors)).rows).toEqual([{ updated_by_user_id: null, updated_by_key_id: null }]);
      expect((await db.query(ids)).rows).toEqual(Array(5).fill({ author_user_id: null, actor_key_id: null }));
      expect((await db.query(`SELECT deletion_id FROM deleted_nodes WHERE deletion_id IN (
        SELECT deletion_id FROM card_revisions WHERE kind='delete'
        GROUP BY deletion_id HAVING MAX(created_at) < $1)`, ["2026-02-01"])).rows)
        .toEqual([{ deletion_id: expired }, { deletion_id: expired }]);
    }, "023");
  });
});
