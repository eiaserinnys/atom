import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

const empty = {
  last_checked_at: null, last_checked_by_user_id: null, last_checked_by_key_id: null, dispute_state: null,
};

describe.each(["postgres", "sqlite"] as const)("migration 026 on %s", (backend) => {
  it("preserves live cards, edits and deleted cards through two upgrades", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      const card = randomUUID(), group = randomUUID(), deleted = randomUUID();
      await db.query("INSERT INTO cards (id,card_type,title) VALUES ($1,'knowledge','Live')", [card]);
      await db.query(`INSERT INTO card_revisions (id,card_id,version,kind,written_at,deletion_id,title)
        VALUES ($1,$2,1,'edit',CURRENT_TIMESTAMP,NULL,'Earlier'),
               ($3,$4,1,'delete',CURRENT_TIMESTAMP,$5,'Gone')`, [randomUUID(), card, randomUUID(), deleted, group]);
      await db.query("INSERT INTO deleted_nodes (deletion_id,node_id,card_id,position) VALUES ($1,$2,$3,'a')",
        [group, randomUUID(), deleted]);
      const read = async (table: string) => (await db.query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
      const cards = await read("cards"), revisions = await read("card_revisions"), nodes = await read("deleted_nodes");
      for (let run = 0; run < 2; run++) {
        await upgrade();
        expect(await read("cards")).toEqual(cards.map(row => ({ ...row, ...empty })));
        expect(await read("card_revisions")).toEqual(revisions.map(row => ({ ...row, ...empty, edit_reason: null })));
        expect(await read("deleted_nodes")).toEqual(nodes);
      }
    }, "026");
  });

  it("restricts revision fields and clears each checker independently", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      const user = randomUUID(), key = randomUUID(), card = randomUUID();
      await db.query("INSERT INTO users (id,email) VALUES ($1,'checker@example.test')", [user]);
      await db.query("INSERT INTO agents (id,agent_id,secret_hash) VALUES ($1,'checker','hash')", [key]);
      await db.query("INSERT INTO cards (id,card_type,title) VALUES ($1,'knowledge','Live')", [card]);
      await db.query(`INSERT INTO card_revisions (id,card_id,version,kind,written_at,deletion_id,edit_reason)
        VALUES ($1,$2,1,'edit',CURRENT_TIMESTAMP,NULL,'Correction'),
               ($3,$4,1,'delete',CURRENT_TIMESTAMP,$5,NULL)`, [randomUUID(), card, randomUUID(), randomUUID(), randomUUID()]);
      const check = { code: backend === "postgres" ? "23514" : "SQLITE_CONSTRAINT_CHECK" };
      await expect(db.query("UPDATE card_revisions SET edit_reason='bad' WHERE kind='delete'")).rejects.toMatchObject(check);
      const fields = {
        last_checked_at: "2026-01-01", last_checked_by_user_id: user, last_checked_by_key_id: key, dispute_state: "disputed",
      };
      for (const [column, value] of Object.entries(fields)) {
        await expect(db.query(`UPDATE card_revisions SET ${column}=$1 WHERE kind='edit'`, [value])).rejects.toMatchObject(check);
      }
      for (const target of ["cards", "card_revisions"]) {
        const where = target === "cards" ? "" : "WHERE kind='delete'";
        await expect(db.query(`UPDATE ${target} SET dispute_state='bad' ${where}`)).rejects.toMatchObject(check);
        await db.query(`UPDATE ${target} SET last_checked_at=$1,last_checked_by_user_id=$2,
          last_checked_by_key_id=$3,dispute_state=$4 ${where}`, Object.values(fields));
      }
      const read = async () => (await db.query(`SELECT * FROM (
        SELECT last_checked_at,last_checked_by_user_id,last_checked_by_key_id,dispute_state FROM cards
        UNION ALL SELECT last_checked_at,last_checked_by_user_id,last_checked_by_key_id,dispute_state
        FROM card_revisions WHERE kind='delete') AS checked`)).rows;
      const before = await read();
      expect(before).toHaveLength(2);
      await db.query("DELETE FROM users WHERE id=$1", [user]);
      expect(await read()).toEqual(before.map(row => ({ ...row, last_checked_by_user_id: null })));
      await db.query("DELETE FROM agents WHERE id=$1", [key]);
      expect(await read()).toEqual(before.map(row => ({ ...row, last_checked_by_user_id: null, last_checked_by_key_id: null })));
    }, "026");
  });
});
