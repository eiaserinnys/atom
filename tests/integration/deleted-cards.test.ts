import Fastify from "fastify";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { listEmbeddingCandidates } from "../../src/db/queries/embeddings.js";
import { eventBus, type AtomEvent } from "../../src/events/eventBus.js";
import { randomUUID } from "node:crypto";
import { setDb } from "../../src/db/client.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { createCard, getCard, updateCard } from "../../src/services/card.service.js";
import { createSymlink, deleteNode, moveNode } from "../../src/services/tree.service.js";
import { searchCards } from "../../src/services/search.service.js";
import { cardVersions } from "../../src/services/history/card-versions.js";
import { deletedCards, restoreCard, eraseVersions } from "../../src/services/history/deleted-cards.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("deleted cards on %s", backend => {
  test("pages the dashboard list and requires confirmation before erasing", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const { id } = await ensurePasswordAdminUser(db);
      const owner = { subject: "user", id, accessScope: "all", canWrite: true } as const;
      const app = Fastify();
      app.addHook("preHandler", async req => { req.mutationCaller = owner; });
      app.register(cardRoutes);
      try {
        const root = await createCard({ title: "Root", card_type: "structure" });
        for (let i = 0; i < 21; i++) {
          await createCard({ title: "Draft " + i, card_type: "knowledge", parent_node_id: root.node_id });
        }
        await deleteNode(root.node_id, owner);
        const list = async (page: number) => (await app.inject("/cards/deleted?title=draft&page=" + page)).json();
        const first = await list(1);
        expect(first.items).toHaveLength(20);
        expect(first.more).toBe(true);
        const last = await list(2);
        expect(last.more).toBe(false);
        expect(last.items).toHaveLength(1);
        expect(new Set([...first.items, ...last.items].map(row => row.id)).size).toBe(21);
        const [item] = last.items;
        expect(item).toMatchObject({ missing: true, place: "Root" });
        expect(JSON.stringify(item)).not.toContain(root.node_id);
        expect(item).not.toHaveProperty("had_own_grants");
        const url = "/cards/" + item.id;
        expect((await app.inject({ method: "POST", url: url + "/versions/erase" })).statusCode).toBe(400);
        const erase = (deleted?: unknown) => app.inject({ method: "POST", url: url + "/versions/erase", payload: { confirm: true, deleted } });
        expect((await erase()).statusCode).toBe(400);
        expect((await erase("true")).statusCode).toBe(400);
        expect((await erase(false)).statusCode).toBe(409);
        expect((await app.inject({ method: "POST", url: url + "/restore", payload: { parent_node_id: null } })).statusCode).toBe(200);
        expect((await erase(true)).statusCode).toBe(409);
        expect((await app.inject(url + "/versions")).json().items.map((r: { kind: string }) => r.kind)).toContain("delete");
        expect((await erase(false)).statusCode).toBe(200);
        const versions = (await app.inject(url + "/versions")).json();
        expect(versions.items.map((row: { kind: string }) => row.kind)).toEqual(["erase", "restore", "create"]);
      } finally {
        await app.close();
      }
    });
  });
  test("restores identity, metadata, search and history repeatedly until expiry or erasure", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const { id } = await ensurePasswordAdminUser(db);
      const owner = { subject: "user", id, accessScope: "all", canWrite: true } as const;
      const { card, node_id } = await createCard({ title: "quokka", card_type: "knowledge", content: "first" }, undefined, owner);
      await updateCard(null, card.id, { content: "second", tags: ["mars"] }, 1, owner);
      await db.query("UPDATE tree_nodes SET journal_limit = 7 WHERE id = $1", [node_id]);
      const snapshot = async () => (await db.query(`SELECT c.version, c.content, c.tags, c.card_timestamp,
        c.created_by_user_id, c.updated_by_user_id, c.updated_at, n.id, n.created_at, n.journal_limit
        FROM cards c JOIN tree_nodes n ON n.card_id = c.id WHERE c.id = $1`, [card.id])).rows;
      const before = await snapshot();
      for (let i = 0; i < 2; i++) {
        await deleteNode(node_id, owner);
        expect((await deletedCards(owner, "uokk")).items).toMatchObject([{ id: card.id, title: "quokka" }]);
        const events: AtomEvent[] = [];
        const capture = (event: AtomEvent) => events.push(event);
        eventBus.onAtomEvent(capture);
        try { await restoreCard(card.id, owner); } finally { eventBus.offAtomEvent(capture); }
        expect(events).toMatchObject([{ type: "card:created", cardId: card.id }]);
        expect(await listEmbeddingCandidates(db, null)).toMatchObject([{ card_id: card.id }]);
        expect(await snapshot()).toEqual(before);
        expect((await searchCards({ query: "quokka" })).map(r => r.card_id)).toContain(card.id);
        expect(await cardVersions(card.id, owner).open(1)).toMatchObject({ content: "first" });
        expect((await cardVersions(card.id, owner).list()).items.map(r => r.kind).slice(0, 2)).toEqual(["restore", "delete"]);
        await expect(restoreCard(card.id, owner)).rejects.toMatchObject({ statusCode: 404 });
      }
      expect((await db.query(`SELECT r.actor_user_id FROM card_revisions r JOIN card_revisions d
        ON d.deletion_id = r.deletion_id WHERE d.kind = 'delete' AND r.kind = 'restore'`)).rows)
        .toEqual([{ actor_user_id: id }, { actor_user_id: id }]);
      await eraseVersions(card.id, false, owner);
      expect(await snapshot()).toEqual(before);
      expect((await db.query("SELECT kind FROM card_revisions ORDER BY seq")).rows.map(r => r.kind))
        .toEqual(["create", "restore", "restore", "erase"]);
      await updateCard(null, card.id, { content: "third" }, 2, owner);
      await deleteNode(node_id, owner);
      await eraseVersions(card.id, true, owner);
      await expect(restoreCard(card.id, owner)).rejects.toMatchObject({ statusCode: 404 });
      expect((await db.query("SELECT * FROM card_revisions WHERE content IS NOT NULL OR title IS NOT NULL")).rows).toEqual([]);
      expect((await db.query("SELECT actor_user_id, deletion_id FROM card_revisions WHERE kind='erase'")).rows)
        .toEqual(Array(2).fill({ actor_user_id: id, deletion_id: null }));
      expect((await db.query("SELECT * FROM deleted_nodes")).rows).toHaveLength(3);
      const old = await createCard({ title: "Expired", card_type: "knowledge" });
      await deleteNode(old.node_id);
      await db.query("UPDATE card_revisions SET created_at = $1 WHERE kind='delete'", ["2000-01-01T00:00:00.000Z"]);
      expect((await deletedCards(owner)).items).toEqual([]);
      await expect(restoreCard(old.card.id, owner)).rejects.toMatchObject({ statusCode: 404 });
      expect(await getCard(old.card.id)).toBeNull();
    });
  });

  test("checks surviving parents, removed rules and saved grants for both list and restore", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const { id } = await ensurePasswordAdminUser(db);
      const owner = { subject: "user", id, accessScope: "all", canWrite: true } as const;
      const editor = { ...owner, id: randomUUID(), accessScope: "branches" } as const;
      await db.query("INSERT INTO users (id,email,role,access_scope) VALUES ($1,'editor@example.org','editor','branches')", [editor.id]);
      const make = (title: string, parent_node_id?: string) => createCard({ title, parent_node_id, card_type: "structure" });
      const grant = (node: string) => db.query("INSERT INTO branch_grants (id,node_id,user_id,level) VALUES ($1,$2,$3,'write')",
        [randomUUID(), node, editor.id]);
      const shared = await make("Shared");
      const privateHome = await make("Private");
      await grant(shared.node_id);
      const link = await createSymlink(privateHome.card.id, shared.node_id);
      await deleteNode(link.id, owner);
      expect((await deletedCards(owner)).items).toEqual([]);
      const hidden = async ({ card }: Awaited<ReturnType<typeof make>>) => {
        for (const term of ["", card.title]) expect((await deletedCards(editor, term)).items.map(r => r.id)).not.toContain(card.id);
        await expect(restoreCard(card.id, editor)).rejects.toMatchObject({ statusCode: 404 });
      };
      const visible = async ({ card }: Awaited<ReturnType<typeof make>>) => {
        expect((await deletedCards(editor, card.title)).items.map(r => r.id)).toContain(card.id);
        await restoreCard(card.id, editor);
      };
      const parent = await make("Restricted", shared.node_id);
      const separate = await make("Separate", parent.node_id);
      await db.query("INSERT INTO branch_grants (id,node_id,user_id,level) VALUES ($1,$2,$3,'none')",
        [randomUUID(), parent.node_id, editor.id]);
      await deleteNode(separate.node_id, owner);
      await deleteNode(parent.node_id, owner);
      await restoreCard(parent.card.id, owner);
      await hidden(separate);
      expect((await deletedCards(owner, "Separate")).items).toMatchObject([{ warning: true }]);

      const branch = await make("Branch", shared.node_id);
      const child = await make("Child", branch.node_id);
      await deleteNode(branch.node_id, owner);
      await hidden(child);
      await expect(restoreCard(child.card.id, owner)).rejects.toMatchObject({ statusCode: 400 });
      await restoreCard(child.card.id, owner, shared.node_id);
      await visible(branch);
      const locked = await make("Locked", shared.node_id);
      await grant(locked.node_id);
      const nested = await make("Nested", locked.node_id);
      await deleteNode(locked.node_id, owner);
      await hidden(locked);
      expect((await deletedCards(owner, "Locked")).items).toMatchObject([{ warning: true }]);
      await restoreCard(locked.card.id, owner);
      await hidden(nested);
      expect((await deletedCards(owner, "Nested")).items).toMatchObject([{ warning: true }]);
      await expect(eraseVersions(nested.card.id, true, editor)).rejects.toMatchObject({ statusCode: 403 });
      const deeper = await make("Deeper", shared.node_id);
      for (const scenario of ["deeper", "direct", "removed", "inherited", "denied"]) {
        const p = await make("P", scenario === "deeper" ? shared.node_id : privateHome.node_id);
        if (scenario === "direct" || scenario === "removed") await grant(p.node_id);
        if (scenario === "denied") {
          const group = randomUUID();
          await db.query("INSERT INTO groups (id,name) VALUES ($1,'readers')", [group]);
          await db.query("INSERT INTO group_members (group_id,user_id) VALUES ($1,$2)", [group, editor.id]);
          for (const [node, level] of [[privateHome.node_id, "read"], [p.node_id, "none"]]) {
            await db.query("INSERT INTO branch_grants (id,node_id,group_id,level) VALUES ($1,$2,$3,$4)", [randomUUID(), node, group, level]);
          }
        }
        const leaf = await make(scenario, p.node_id);
        await deleteNode(leaf.node_id, owner);
        if (scenario === "inherited") await hidden(leaf);
        await moveNode(p.node_id, { parent_node_id: deeper.node_id }, owner);
        if (scenario === "removed") await db.query("DELETE FROM branch_grants WHERE node_id=$1", [p.node_id]);
        if (scenario === "deeper" || scenario === "direct") await visible(leaf);
        else await hidden(leaf);
      }
      const secluded = await make("Unshared");
      const moved = await make("Moved", secluded.node_id);
      await updateCard(null, moved.card.id, { content: "public" }, 1, owner);
      await moveNode(moved.node_id, { parent_node_id: shared.node_id }, owner);
      await deleteNode(moved.node_id, owner);
      await visible(moved);
      await expect(cardVersions(moved.card.id, editor).open(1)).rejects.toMatchObject({ statusCode: 404 });
    });
  });
});
