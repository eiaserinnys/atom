import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("migration 020 on %s", (backend) => {
  it("keeps both grant sources across migration replay and rejects duplicates", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      const user = randomUUID();
      const key = randomUUID();
      const group = randomUUID();
      const card = randomUUID();
      const node = randomUUID();
      await db.query("INSERT INTO users (id, email) VALUES ($1, 'grant@example.test')", [user]);
      await db.query("INSERT INTO agents (id, agent_id, secret_hash) VALUES ($1, 'legacy', 'fixture')", [key]);
      await db.query("INSERT INTO groups (id, name) VALUES ($1, 'Editors')", [group]);
      await db.query("INSERT INTO cards (id, card_type, title) VALUES ($1, 'knowledge', 'Legacy')", [card]);
      await db.query("INSERT INTO tree_nodes (id, card_id) VALUES ($1, $2)", [node, card]);

      const subjects = [
        [user, null, null, false],
        [null, group, null, false],
        [null, null, key, false],
        [null, null, null, true],
      ];
      const insert = "INSERT INTO branch_grants (id, node_id, user_id, group_id, key_id, everyone, level";
      for (const subject of subjects) {
        await db.query(insert + ") VALUES ($1, $2, $3, $4, $5, $6, 'read')",
          [randomUUID(), node, ...subject]);
      }
      await upgrade();
      expect((await db.query("SELECT source FROM branch_grants")).rows)
        .toEqual(subjects.map(() => ({ source: "manual" })));
      for (const table of ["users", "agents"]) {
        expect((await db.query(`SELECT api_managed FROM ${table}`)).rows)
          .toEqual([{ api_managed: backend === "postgres" ? false : 0 }]);
      }
      const insertWithSource = insert + ", source) VALUES ($1, $2, $3, $4, $5, $6, 'write', $7)";
      for (const subject of subjects) {
        await db.query(insertWithSource, [randomUUID(), node, ...subject, "api"]);
      }
      const before = (await db.query("SELECT * FROM branch_grants ORDER BY id")).rows;
      await upgrade();
      expect((await db.query("SELECT * FROM branch_grants ORDER BY id")).rows).toEqual(before);
      for (const subject of subjects) {
        for (const source of ["manual", "api"]) {
          await expect(db.query(insertWithSource, [randomUUID(), node, ...subject, source]))
            .rejects.toMatchObject({ code: backend === "postgres" ? "23505" : "SQLITE_CONSTRAINT_UNIQUE" });
        }
      }
      if (backend === "postgres") {
        const { rows } = await db.query("SELECT indexdef FROM pg_indexes WHERE tablename = 'branch_grants' AND indexname LIKE 'uidx_branch_grants_%'");
        expect(rows).toHaveLength(4);
        for (const row of rows) expect(row["indexdef"]).toMatch(/, source\)/);
      }
    }, "020");
  });
});
