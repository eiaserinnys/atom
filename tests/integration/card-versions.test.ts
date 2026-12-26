import { nearestSavedGrant } from "../../src/services/access/branch-access.js";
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
            updates: [{ card_id: id, content: "carried", edit_reason: "prior path reason" }] }, owner);
        } else {
          await updateCard(null, id, { content: "carried", edit_reason: "prior path reason" }, 1, owner);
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
        expect(JSON.stringify(list)).not.toContain("prior path reason");
        expect((await cardVersions(id, owner).list()).items.some(r => r.edit_reason === "prior path reason")).toBe(true);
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

  test("a group denial on the saved path survives a former parent's move", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const user = await ensurePasswordAdminUser(db);
      const caller = { subject: "user", id: user.id, accessScope: "branches", canWrite: true } as const;
      const group = randomUUID();
      await db.query("INSERT INTO groups (id, name) VALUES ($1, 'readers')", [group]);
      await db.query("INSERT INTO group_members (group_id, user_id) VALUES ($1, $2)", [group, user.id]);
      const folder = async (title: string, parent_node_id?: string) =>
        (await createCard({ title, parent_node_id, card_type: "structure" })).node_id;
      const a = await folder("A");
      const q = await folder("Q", a);
      const b = await folder("B");
      await db.query("INSERT INTO branch_grants (id, node_id, group_id, level) VALUES ($1,$2,$3,'read'), ($4,$5,$6,'none')",
        [randomUUID(), a, group, randomUUID(), q, group]);
      await db.query("INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1,$2,$3,'write')", [randomUUID(), b, user.id]);
      const child = await createCard({ title: "Child", content: "secret", parent_node_id: q, card_type: "knowledge" });
      await updateCard(child.card.id, { content: "public" });
      await moveNode(child.node_id, { parent_node_id: b });
      await moveNode(q, { parent_node_id: b });
      const history = cardVersions(child.card.id, caller);
      await expect(history.open(1)).rejects.toMatchObject({ statusCode: 404 });
      expect((await history.list()).items).toEqual([]);
    });
  });

  test("deeper and reordered paths respect grants on the saved folders", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const folder = async (title: string, parent_node_id?: string) =>
        (await createCard({ title, parent_node_id, card_type: "structure" })).node_id;
      const grant = async (id: string, node: string, level = "write") => {
        await db.query("INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1,$2,$3,$4)",
          [randomUUID(), node, id, level]);
      };
      const editor = async (node: string) => {
        const id = randomUUID();
        await db.query("INSERT INTO users (id, email, role, access_scope) VALUES ($1,$2,'editor','branches')",
          [id, id + "@example.org"]);
        await grant(id, node);
        return { subject: "user", id, accessScope: "branches", canWrite: true } as const;
      };
      const edit = async (parent_node_id: string) => {
        const { card, node_id } = await createCard({ title: "Child", content: "before", parent_node_id, card_type: "knowledge" });
        await updateCard(card.id, { content: "after" });
        return { id: card.id, node: node_id };
      };
      const b = await folder("Original shared folder");
      const q = await folder("Q", b);
      const broad = await editor(b);
      const narrow = await editor(q);
      for (const parent of [b, await folder("Parent", b)]) {
        const child = await edit(parent);
        await moveNode(parent === b ? child.node : parent, { parent_node_id: q });
        const open = cardVersions(child.id, broad);
        const closed = cardVersions(child.id, narrow);
        expect((await open.list()).items.some(row => row.kind === "edit")).toBe(true);
        expect((await open.open(1)).content).toBe("before");
        expect((await open.compare(1, 2)).changed).toEqual(["content"]);
        expect(JSON.stringify(await closed.list())).not.toContain("Original shared folder");
        await expect(closed.open(1)).rejects.toMatchObject({ statusCode: 404 });
        await expect(closed.restore(1, 2)).rejects.toMatchObject({ statusCode: 404 });
        await open.restore(1, 2);
        expect((await getCard(child.id))?.content).toBe("before");
      }

      const outside = await folder("Outside");
      const inherited = await editor(outside);
      const original = await edit(b);
      await moveNode(b, { parent_node_id: outside });
      expect((await cardVersions(original.id, broad).open(1)).content).toBe("before");
      await expect(cardVersions(original.id, inherited).open(1)).rejects.toMatchObject({ statusCode: 404 });

      const inside = await folder("Inside", outside);
      const nested = await edit(b);
      await moveNode(b, { parent_node_id: inside });
      expect((await cardVersions(nested.id, broad).open(1)).content).toBe("before");

      const project = await folder("Project", outside);
      const member = await editor(project);
      const projectCard = await edit(project);
      const sub = await folder("Subfolder", project);
      const nestedCard = await edit(sub);
      const archive = await folder("Archive");
      const archiveReader = await editor(archive);
      await moveNode(project, { parent_node_id: archive });
      const memberHistory = cardVersions(projectCard.id, member);
      expect((await memberHistory.open(1)).content).toBe("before");
      expect((await cardVersions(nestedCard.id, member).open(1)).content).toBe("before");
      await expect(cardVersions(projectCard.id, inherited).open(1)).rejects.toMatchObject({ statusCode: 404 });
      await db.query("DELETE FROM branch_grants WHERE user_id = $1 AND node_id = $2", [member.id, project]);
      await expect(memberHistory.open(1)).rejects.toMatchObject({ statusCode: 404 });
      await expect(memberHistory.restore(1, 2)).rejects.toMatchObject({ statusCode: 404 });
      const newlyShared = await editor(project);
      expect((await cardVersions(projectCard.id, newlyShared).open(1)).content).toBe("before");

      // Keep current card write access so these denials exercise the saved path.
      await grant(member.id, outside);
      await grant(member.id, project, "none");
      await grant(member.id, projectCard.node);
      await expect(memberHistory.open(1)).rejects.toMatchObject({ statusCode: 404 });
      await grant(newlyShared.id, sub, "none");
      await grant(newlyShared.id, nestedCard.node);
      await expect(cardVersions(nestedCard.id, newlyShared).open(1)).rejects.toMatchObject({ statusCode: 404 });
      await expect(cardVersions(projectCard.id, archiveReader).open(1)).rejects.toMatchObject({ statusCode: 404 });

      await grant(member.id, archive);
      await db.query("DELETE FROM branch_grants WHERE user_id = $1 AND node_id IN ($2, $3, $4)",
        [member.id, project, projectCard.node, outside]);
      await expect(memberHistory.open(1)).rejects.toMatchObject({ statusCode: 404 });

      const old = await folder("Old");
      const shared = await folder("Shared", old);
      const retained = await edit(shared);
      const direct = await editor(shared);
      const mixed = await editor(old);
      const group = randomUUID();
      await db.query("INSERT INTO groups (id, name) VALUES ($1, 'Project readers')", [group]);
      await db.query("INSERT INTO group_members (group_id, user_id) VALUES ($1,$2)", [group, mixed.id]);
      await db.query("INSERT INTO branch_grants (id,node_id,group_id,level) VALUES ($1,$2,$3,'read')",
        [randomUUID(), shared, group]);
      const privateParent = await folder("Private");
      await moveNode(shared, { parent_node_id: privateParent });
      await grant(mixed.id, privateParent);
      // The nearer group read beats the more distant personal write.
      expect(await nearestSavedGrant(db, mixed, retained.node, [shared, old])).toBe(0);
      expect((await cardVersions(retained.id, mixed).open(1)).content).toBe("before");
      await db.query("DELETE FROM tree_nodes WHERE id = $1", [old]);
      expect((await cardVersions(retained.id, direct).open(1)).content).toBe("before");
      expect((await cardVersions(retained.id, mixed).open(1)).content).toBe("before");
      await grant(mixed.id, retained.node, "none");
      await db.query("INSERT INTO branch_grants (id,node_id,everyone,level) VALUES ($1,$2,TRUE,'write')",
        [randomUUID(), retained.node]);
      await db.query("INSERT INTO branch_grants (id,node_id,group_id,level) VALUES ($1,$2,$3,'none')",
        [randomUUID(), retained.node, group]);
      await expect(cardVersions(retained.id, mixed).open(1)).rejects.toMatchObject({ statusCode: 404 });

      const top = await folder("New top");
      const newcomer = await editor(top);
      const reordered = await edit(q);
      await moveNode(q, { parent_node_id: top });
      await moveNode(outside, { parent_node_id: q });
      await moveNode(reordered.node, { parent_node_id: b });
      expect((await cardVersions(reordered.id, narrow).open(1)).content).toBe("before");
      // B still grants write on the card, but no longer gives read on Q, the nearest saved folder.
      await expect(cardVersions(reordered.id, broad).open(1)).rejects.toMatchObject({ statusCode: 404 });
      await expect(cardVersions(reordered.id, newcomer).open(1)).rejects.toMatchObject({ statusCode: 404 });

      const blocked = await folder("Blocked", top);
      const allowed = await folder("Allowed", blocked);
      await grant(newcomer.id, blocked, "none");
      await grant(newcomer.id, allowed);
      const restricted = await edit(blocked);
      await moveNode(restricted.node, { parent_node_id: allowed });
      const history = cardVersions(restricted.id, newcomer);
      await expect(history.open(1)).rejects.toMatchObject({ statusCode: 404 });
      await moveNode(blocked, { parent_node_id: outside });
      await expect(history.open(1)).rejects.toMatchObject({ statusCode: 404 });
    });
  });
});
