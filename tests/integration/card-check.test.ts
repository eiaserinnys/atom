import { eventBus, type AtomEvent } from "../../src/events/eventBus.js";
import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { setDb } from "../../src/db/client.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { createCard, deleteCard, getCard, updateCard } from "../../src/services/card.service.js";
import { cardVersions } from "../../src/services/history/card-versions.js";
import { restoreCard } from "../../src/services/history/deleted-cards.js";
import { searchCards } from "../../src/services/search.service.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("card checks on %s", backend => {
  test("upgrade preserves results and checks survive edits and deletion", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      setDb(db);
      const { id } = await ensurePasswordAdminUser(db);
      const owner = { subject: "user", id, accessScope: "all", canWrite: true } as const;
      const make = (title: string) => createCard({ title, card_type: "knowledge" }, undefined, owner);
      const first = await make("orchard");
      await updateCard(null, first.card.id, { title: "orchard" }, 1, owner);
      await make("orchard");
      await make("orchards");
      const search = () => searchCards({ query: "orchard" });
      const scoped = () => searchCards({ query: "orchard" }, { ...owner, accessScope: "branches" });
      for (const hit of await search()) {
        await db.query("INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1, $2, $3, 'write')",
          [randomUUID(), hit.node_id, id]);
      }
      const original = await scoped();
      const before = await search();
      expect(before).toHaveLength(3);
      await upgrade();
      expect(await search()).toEqual(before);
      expect(await scoped()).toEqual(original);
      const cardId = before[0].card_id;
      const card = (await getCard(cardId))!;
      expect(card.may_be_out_of_date).toBe(false);
      const app = Fastify();
      app.addHook("preHandler", async req => { req.mutationCaller = owner; });
      app.register(cardRoutes);
      const mark = (state: string, expected_version = card.version) => app.inject({
        url: "/cards/" + cardId + "/check", method: "POST", payload: { state, expected_version },
      });
      const events: AtomEvent[] = [];
      const capture = (event: AtomEvent) => events.push(event);
      eventBus.onAtomEvent(capture);
      const previous = process.env.HISTORY_DAYS;
      process.env.HISTORY_DAYS = "7";
      try {
        const revisions = () => db.query("SELECT id FROM card_revisions WHERE card_id = $1", [cardId]);
        const originalCount = (await revisions()).rows.length;
        const stale = await mark("checked", 0);
        expect(stale.statusCode).toBe(409);
        expect(stale.json()).toMatchObject({ error: "VERSION_CONFLICT", code: "VERSION_CONFLICT", current_version: card.version });
        const checked = (await mark("checked")).json();
        expect(checked.last_checked_at).toBeTruthy();
        expect((await mark("disputed")).statusCode).toBe(200);
        expect((await revisions()).rows).toHaveLength(originalCount);
        expect(events).toMatchObject([
          { type: "card:updated", cardId, data: { may_be_out_of_date: false } },
          { type: "card:updated", cardId, data: { may_be_out_of_date: true } },
        ]);
        expect((await db.query("SELECT action FROM history_entries WHERE user_id = $1 ORDER BY action", [id])).rows)
          .toEqual([{ action: "check_card" }, { action: "dispute_card" }]);
        expect((await db.query("SELECT last_checked_by_user_id FROM cards WHERE id = $1", [cardId])).rows[0])
          .toEqual({ last_checked_by_user_id: id });
        expect(await getCard(cardId)).toMatchObject({ ...card, last_checked_at: checked.last_checked_at,
          dispute_state: "disputed", may_be_out_of_date: true });
        expect((await search()).map(r => r.card_id)).toEqual([before[1].card_id, cardId, before[2].card_id]);
        expect((await search())[1].may_be_out_of_date).toBe(true);
        for (const read of [search, scoped]) {
          expect((await read()).map(r => r.card_id)).toEqual([before[1].card_id, cardId, before[2].card_id]);
        }
        await db.query("UPDATE cards SET dispute_state = NULL, last_checked_at = $1 WHERE id = $2",
          ["2000-01-01T00:00:00.000Z", cardId]);
        for (const read of [search, scoped]) {
          expect((await read())[1]).toMatchObject({ card_id: cardId, may_be_out_of_date: true });
        }
        await db.query("UPDATE cards SET dispute_state = 'disputed', last_checked_at = $1 WHERE id = $2",
          [checked.last_checked_at, cardId]);
        await expect(updateCard(null, cardId, { edit_reason: "alone" }, card.version, owner)).rejects.toThrow();
        await expect(updateCard(null, cardId, { content: "new", edit_reason: "x".repeat(501) }, card.version, owner))
          .rejects.toMatchObject({ statusCode: 400 });
        await updateCard(null, cardId, { content: "new", edit_reason: "correction" }, card.version, owner);
        expect((await cardVersions(cardId, owner).list()).items[0].edit_reason).toBe("correction");
        await deleteCard(cardId, owner);
        await restoreCard(cardId, owner);
        expect(await getCard(cardId)).toMatchObject({ last_checked_at: checked.last_checked_at, dispute_state: "disputed" });
        expect((await mark("checked", card.version + 1)).json().may_be_out_of_date).toBe(false);
      } finally {
        eventBus.offAtomEvent(capture);
        if (previous === undefined) delete process.env.HISTORY_DAYS;
        else process.env.HISTORY_DAYS = previous;
        await app.close();
      }
    }, "026");
  });
});
