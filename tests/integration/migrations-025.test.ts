import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("migration 025 on %s", (backend) => {
  it("keeps cards, revisions and deleted links across two upgrades", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      for (const seq of [4, 9]) {
        const card = randomUUID(), group = randomUUID();
        await db.query("INSERT INTO cards (id,card_type,title) VALUES ($1,'knowledge','Legacy')", [card]);
        await db.query(`INSERT INTO card_revisions (id,seq,card_id,version,kind,deletion_id,written_at)
          VALUES ($1,$2,$3,1,'delete',$4,CURRENT_TIMESTAMP)`, [randomUUID(), seq, card, group]);
        await db.query("INSERT INTO deleted_nodes (deletion_id,node_id,card_id,position) VALUES ($1,$2,$3,'a')",
          [group, randomUUID(), card]);
      }
      const read = async (table: string) => (await db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
      const cards = await read("cards"), revisions = await read("card_revisions"), nodes = await read("deleted_nodes");
      await upgrade();
      await upgrade();
      const empty = { last_checked_at: null, last_checked_by_user_id: null, last_checked_by_key_id: null, dispute_state: null };
      expect(await read("cards")).toEqual(cards.map(row => ({ ...row, ...empty })));
      expect(await read("card_revisions")).toEqual(revisions.map(row => ({
        ...row, ...empty, edit_reason: null, card_created_at: null, created_by_user_id: null, created_by_key_id: null,
        created_by: null, updated_by: null, reverted_to_version: null,
      })));
      expect(await read("deleted_nodes")).toEqual(nodes.map(row => ({
        ...row, node_created_at: null, journal_limit: null, deleted_at: expect.anything(),
      })));
    }, "025");
  });

  it("enforces history shapes and clears creator references independently", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      const user = randomUUID(), key = randomUUID();
      await db.query("INSERT INTO users (id,email) VALUES ($1,'creator@example.test')", [user]);
      await db.query("INSERT INTO agents (id,agent_id,secret_hash) VALUES ($1,'creator','hash')", [key]);
      const add = (kind: string, group: string | null, extra = "", values = "") => db.query(
        `INSERT INTO card_revisions (id,card_id,version,kind,deletion_id,written_at${extra})
         VALUES ($1,$2,2,$3,$4,CURRENT_TIMESTAMP${values})`, [randomUUID(), randomUUID(), kind, group]);
      await add("restore", randomUUID());
      await add("erase", null);
      await add("edit", null, ",reverted_to_version", ",1");
      const check = { code: backend === "postgres" ? "23514" : "SQLITE_CONSTRAINT_CHECK" };
      await expect(add("restore", null)).rejects.toMatchObject(check);
      await expect(add("erase", null, ",content", ",'text'")).rejects.toMatchObject(check);
      await expect(add("move", null, ",reverted_to_version", ",1")).rejects.toMatchObject(check);
      for (const kind of ["edit", "create", "restore", "erase", "move"]) {
        await expect(add(kind, kind === "restore" ? randomUUID() : null, ",created_by", ",'name'"))
          .rejects.toMatchObject(check);
      }
      await db.query(`INSERT INTO card_revisions (id,card_id,version,kind,deletion_id,written_at,created_by_user_id,created_by_key_id)
        VALUES ($1,$2,1,'delete',$3,CURRENT_TIMESTAMP,$4,$5)`, [randomUUID(), randomUUID(), randomUUID(), user, key]);
      const ids = "SELECT created_by_user_id,created_by_key_id FROM card_revisions WHERE kind='delete'";
      await db.query("DELETE FROM users WHERE id=$1", [user]);
      expect((await db.query(ids)).rows).toEqual([{ created_by_user_id: null, created_by_key_id: key }]);
      await db.query("DELETE FROM agents WHERE id=$1", [key]);
      expect((await db.query(ids)).rows).toEqual([{ created_by_user_id: null, created_by_key_id: null }]);
    }, "025");
  });
});
