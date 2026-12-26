import { randomUUID } from "node:crypto";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("migration 027 on %s", (backend) => {
  it("preserves edit times for checks and checker deletion, including after replay", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      const pg = backend === "postgres";
      const insert = async () => {
        const id = randomUUID();
        await db.query(`INSERT INTO cards (id,card_type,title,updated_at)
          VALUES ($1,'knowledge','original','2000-01-01')`, [id]);
        return id;
      };
      const read = async (id: string) =>
        (await db.query("SELECT * FROM cards WHERE id=$1", [id])).rows[0]!;
      const search = async (id: string, word: string) => {
        const sql = pg
          ? "SELECT id FROM cards WHERE id=$1 AND fts_vector @@ plainto_tsquery('simple', $2)"
          : "SELECT id FROM cards WHERE id=$1 AND rowid IN (SELECT rowid FROM cards_fts WHERE cards_fts MATCH $2)";
        return (await db.query(sql, [id, word])).rows;
      };
      for (let run = 0; run < 2; run++) {
        const card = await insert();
        const snapshot = async () => (await db.query("SELECT * FROM cards ORDER BY id")).rows;
        const rows = await snapshot();
        await upgrade();
        expect(await snapshot()).toEqual(rows);

        const user = randomUUID(), key = randomUUID();
        await db.query("INSERT INTO users (id,email) VALUES ($1,'checker@example.test')", [user]);
        await db.query("INSERT INTO agents (id,agent_id,secret_hash) VALUES ($1,'checker','hash')", [key]);
        const before = await read(card);
        const checks = {
          last_checked_at: "2026-01-01", last_checked_by_user_id: user,
          last_checked_by_key_id: key, dispute_state: "disputed",
        };
        for (const [field, value] of Object.entries(checks)) {
          await db.query(`UPDATE cards SET ${field}=$1 WHERE id=$2`, [value, card]);
          const after = await read(card);
          expect(after[field]).not.toBeNull();
          expect(after.updated_at).toEqual(before.updated_at);
          expect(after.version).toEqual(before.version);
          if (pg) expect(after.fts_vector).toEqual(before.fts_vector);
          expect(await search(card, "original")).toEqual([{ id: card }]);
        }
        const checked = await read(card);
        await db.query("DELETE FROM users WHERE id=$1", [user]);
        expect(await read(card)).toEqual({ ...checked, last_checked_by_user_id: null });
        await db.query("DELETE FROM agents WHERE id=$1", [key]);
        expect(await read(card)).toEqual({
          ...checked, last_checked_by_user_id: null, last_checked_by_key_id: null,
        });

        // A fresh old timestamp per edit avoids sleeps on SQLite's second-resolution clock.
        const list = (value: string) => pg ? [value] : JSON.stringify([value]);
        const edits = {
          title: "retitled", content: "revised", tags: list("tagged"), references: list(card),
          source_type: "url", source_ref: "example", source_snapshot: "snapshot",
        };
        for (const [field, value] of Object.entries(edits)) {
          const id = await insert();
          const old = await read(id);
          await db.query(`UPDATE cards SET "${field}"=$1 WHERE id=$2`, [value, id]);
          expect((await read(id)).updated_at).not.toEqual(old.updated_at);
          const words: Record<string, string> = { title: "retitled", content: "revised", tags: "tagged" };
          expect(await search(id, words[field] ?? "original")).toEqual([{ id }]);
        }
      }
    }, "027");
  });
});
