import { randomUUID } from "node:crypto";
import { executeBatchOp } from "../../src/services/batch.service.js";
import { setDb } from "../../src/db/client.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { createCard, getCard, updateCard } from "../../src/services/card.service.js";
import { moveNode } from "../../src/services/tree.service.js";
import { cardVersions } from "../../src/services/history/card-versions.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("versions on %s", backend => {
  test("compares, restores, moves back and excludes expired entries before cleanup", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const admin = await ensurePasswordAdminUser(db);
      const user = { subject: "user", id: admin.id, accessScope: "all", canWrite: true } as const;
      const parent = await createCard({ title: "Home", card_type: "structure" });
      const { card, node_id } = await createCard({ title: "First", card_type: "knowledge",
        content: "one", parent_node_id: parent.node_id }, undefined, user);
      const history = cardVersions(card.id, user);
      for (const content of ["two", "three", "four"]) {
        await updateCard(null, card.id, { content, title: content, tags: [content] }, undefined, user);
      }
      expect(await history.compare(1, 3)).toMatchObject({
        before: { content: "one" }, after: { content: "three" }, changed: ["title", "content", "tags"],
      });
      expect(await history.compare(2, 4)).toMatchObject({ after: { content: "four" } });
      expect(await history.restore(1, 3)).toMatchObject({ conflict: true, actualVersion: 4 });
      await history.restore(1, 4);
      expect((await db.query("SELECT updated_by_user_id FROM cards WHERE id = $1", [card.id])).rows[0].updated_by_user_id).toBe(admin.id);
      expect(await getCard(card.id)).toMatchObject({ content: "one", title: "First", tags: [], version: 5 });
      expect((await history.list()).items.map(row => row.version)).toEqual([4, 3, 2, 1, 1]);
      for (const [i, content] of ["one", "two", "three", "four"].entries()) {
        expect(await history.open(i + 1)).toMatchObject({ content });
      }
      await moveNode(node_id, { parent_node_id: null }, user);
      const [move] = (await history.list()).items;
      expect(move.kind).toBe("move");
      expect(await history.moveBack(move.id)).toMatchObject({ node: { parent_node_id: parent.node_id } });
      await db.query("UPDATE card_revisions SET created_at = $1 WHERE card_id = $2 AND (version = 1 OR kind = 'move')",
        ["2000-01-01T00:00:00.000Z", card.id]);
      expect((await history.list()).items.map(row => row.version)).toEqual([4, 3, 2]);
      await expect(history.open(1)).rejects.toMatchObject({ statusCode: 404 });
      await expect(history.compare(2, 1)).rejects.toMatchObject({ statusCode: 404 });
      await expect(history.restore(1, 5)).rejects.toMatchObject({ statusCode: 404 });
      await expect(history.moveBack(move.id)).rejects.toMatchObject({ statusCode: 404 });
      expect((await getCard(card.id))?.version).toBe(5);
      const long = "a".repeat(200001);
      await updateCard(null, card.id, { content: long }, 5, user);
      expect(await history.compare(5, 6)).toMatchObject({ tooLarge: true, lines: null, before: { content: "one" }, after: { content: long } });
    });
  });

  test("uses the saved path at replacement, even if a former ancestor later moves", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const admin = await ensurePasswordAdminUser(db);
      const owner = { subject: "user", id: admin.id, accessScope: "all", canWrite: true } as const;
      const make = (title: string, parent_node_id?: string) =>
        createCard({ title, parent_node_id, card_type: "structure", content: "private" });
      const a = await make("Private A");
      const b = await make("Shared B");
      const editor = async (level: string, both = false) => {
        const id = randomUUID();
        await db.query("INSERT INTO users (id, email, role, access_scope) VALUES ($1, $2, 'editor', 'branches')",
          [id, id + "@example.org"]);
        for (const node of both ? [a, b] : [b]) {
          await db.query("INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1, $2, $3, $4)",
            [randomUUID(), node.node_id, id, level]);
        }
        return { ...owner, id, accessScope: "branches" } as const;
      };
      const shared = await editor("write");
      const both = await editor("write", true);
      const reader = await editor("read");
      const ref = await make("Restricted reference", a.node_id);
      const linked = await make("Linked card", b.node_id);
      await updateCard(null, linked.card.id, { references: [ref.card.id] }, 1, owner);
      await updateCard(null, linked.card.id, { content: "new" }, 2, owner);
      const filtered = cardVersions(linked.card.id, shared);
      expect((await filtered.open(2)).references).toEqual([]);
      expect((await cardVersions(linked.card.id, both).open(2)).references).toEqual([ref.card.id]);
      await filtered.restore(2, 3);
      expect((await getCard(linked.card.id))?.references).toEqual([ref.card.id]);
      for (const mode of ["direct", "parent", "expired move", "Q", "batch", "top"]) {
        const q = await make("Q", a.node_id);
        const { card, node_id } = await make(mode, mode === "top" ? undefined : q.node_id);
        const id = card.id;
        if (mode === "batch") {
          await executeBatchOp(null, { moves: [{ node_id, new_parent_node_id: b.node_id }],
            updates: [{ card_id: id, content: "carried" }] }, owner);
        } else {
          await updateCard(null, id, { content: "carried" }, 1, owner);
          const whole = mode === "parent" || mode === "expired move";
          await moveNode(whole ? q.node_id : node_id, { parent_node_id: b.node_id }, owner);
          if (mode === "Q") await moveNode(q.node_id, { parent_node_id: b.node_id }, owner);
          if (mode === "expired move") await db.query(
            "UPDATE card_revisions SET created_at = $1 WHERE card_id = $2 AND kind = 'move'",
            ["2000-01-01T00:00:00.000Z", q.card.id]);
        }
        await updateCard(null, id, { content: "shared" }, 2, shared);
        const history = cardVersions(id, shared);
        const list = await history.list();
        expect(list.hidden).toBe(true);
        expect(list.items.map(item => item.version)).toEqual([2]);
        expect(JSON.stringify(list)).not.toMatch(/Private A|ancestor_ids|home_node_id|had_own_grants/);
        expect(await history.open(2)).toMatchObject({ content: "carried" });
        await expect(history.open(1)).rejects.toMatchObject({ statusCode: 404 });
        await expect(history.compare(1, 2)).rejects.toMatchObject({ statusCode: 404 });
        await expect(history.restore(1, 3)).rejects.toMatchObject({ statusCode: 404 });
        await expect(cardVersions(id, reader).list()).rejects.toMatchObject({ statusCode: 403 });
        for (const subject of ["user", "key"] as const) {
          await expect(cardVersions(id, { ...owner, subject, canWrite: false }).list()).rejects.toMatchObject({ statusCode: 403 });
        }
        if (mode === "top") continue;
        const full = cardVersions(id, both);
        expect((await full.list()).hidden).toBe(false);
        expect(await full.open(1)).toMatchObject({ content: "private" });
        await full.restore(1, 3);
        expect((await full.list()).items[0]).toMatchObject({ restored: true, reverted_to_version: 1 });
        expect((await history.list()).items[0]).toMatchObject({ restored: true, reverted_to_version: null });
        if (mode === "direct") {
          await db.query("DELETE FROM tree_nodes WHERE id = $1", [q.node_id]);
          await expect(full.open(1)).rejects.toMatchObject({ statusCode: 404 });
          expect((await cardVersions(id, owner).open(1)).content).toBe("private");
        }
      }
    });
  });
});
