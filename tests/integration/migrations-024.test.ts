import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("migration 024 on %s", (backend) => {
  it("preserves every existing key without an owner across two upgrades", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      for (const name of ["first", "second"]) {
        await db.query("INSERT INTO agents (id, agent_id, secret_hash) VALUES ($1, $2, 'hash')", [randomUUID(), name]);
      }
      const keys = "SELECT * FROM agents ORDER BY id";
      const before = (await db.query(keys)).rows;
      await upgrade();
      await upgrade();
      const after = (await db.query(keys)).rows.map(row => ({ ...row }));
      expect(after).toStrictEqual(before.map(row => ({ ...row, owner_user_id: null })));
    }, "024");
  });

  it("deletes only the keys belonging to the deleted user", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      const owner = randomUUID(), other = randomUUID();
      await db.query("INSERT INTO users (id, email) VALUES ($1, 'a@example.test'), ($2, 'b@example.test')", [owner, other]);
      for (const [name, user] of [["a", owner], ["b", owner], ["c", other], ["d", null]]) {
        await db.query("INSERT INTO agents (id, agent_id, secret_hash, owner_user_id) VALUES ($1, $2, 'hash', $3)",
          [randomUUID(), name, user]);
      }
      await db.query("DELETE FROM users WHERE id=$1", [owner]);
      expect((await db.query("SELECT agent_id, owner_user_id FROM agents ORDER BY agent_id")).rows)
        .toEqual([{ agent_id: "c", owner_user_id: other }, { agent_id: "d", owner_user_id: null }]);
    }, "024");
  });
});
