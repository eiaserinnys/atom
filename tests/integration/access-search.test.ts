import { randomUUID } from "node:crypto";
import { setDb } from "../../src/db/client.js";
import { searchCards } from "../../src/services/search.service.js";
import { nodeAccessLevel } from "../../src/services/access/branch-access.js";
import { readDatabase } from "../../src/services/access/read-database.js";
import type { JevMeaningPayload, JevMeaningResponse } from "../../src/shared/jev-search.js";
import { searchWithJev } from "../../src/services/jev-search/service.js";
import { getNode, getTreeOutline, listChildren } from "../../src/services/tree.service.js";
import { evaluateJevCards, loadEvaluationCandidates } from "../../src/services/jev-search/evaluate.js";
import { FlatEmbeddingIndex } from "../../src/services/embeddings/flat-index.js";
import { serializeEmbedding } from "../../src/services/embeddings/binary.js";
import { EMBEDDING_POLICY } from "../../src/services/embeddings/policy.js";
import { createNeighborService } from "../../src/services/embeddings/neighbors.js";
import { createQueryNeighborService } from "../../src/services/embeddings/query-neighbors.js";
import { saveOpenAIKey } from "../../src/db/queries/openai-settings.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("branch search on %s", backend => {
  test("filters placements and candidates before limiting or ranking", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const caller = { subject: "key", id: randomUUID(), accessScope: "branches", canWrite: false } as const;
      async function card(title: string, content = title, id = randomUUID()) {
        await db.query("INSERT INTO cards (id, title, content, card_type) VALUES ($1, $2, $3, 'knowledge')", [id, title, content]);
        return id;
      }
      async function place(cardId: string, parent: string | null, symlink = false) {
        const id = randomUUID();
        await db.query(
          "INSERT INTO tree_nodes (id, card_id, parent_node_id, is_symlink, position) VALUES ($1, $2, $3, $4, '0000000001')",
          [id, cardId, parent, symlink],
        );
        return id;
      }

      const hiddenRoot = await place(await card("private parent"), null);
      const root = await place(await card("visible parent"), hiddenRoot);
      const hidden = await card("quokka quokka quokka", "private body");
      await place(hidden, hiddenRoot);
      const first = await card("quokka");
      await place(first, hiddenRoot);
      const visibleFirst = await place(first, root);
      const second = await card("quokkamarker");
      const visibleSecond = await place(second, root);
      await db.query("INSERT INTO branch_grants (id, node_id, everyone, level) VALUES ($1, $2, TRUE, 'read')",
        [randomUUID(), root]);

      const found = await searchCards({ query: "quokka", limit: 2 }, caller);
      expect(found.map(result => result.card_id)).toEqual([first, second]);
      expect(found[0]).toMatchObject({ node_id: visibleFirst, node_path: ["visible parent"], is_symlink: false });
      expect((await searchCards({ query: "quokka", root_node_id: root, limit: 2 }, caller))
        .map(result => result.card_id)).toEqual([first, second]);

      const index = new FlatEmbeddingIndex();
      const query = Array<number>(EMBEDDING_POLICY.dimensions).fill(0);
      query[0] = 1;
      index.loadRows([first, hidden, second].map(cardId => ({
        cardId, version: 1,
        embedding: serializeEmbedding(cardId === second ? query.map(value => value * 0.5) : query),
      })));
      const neighbors = createNeighborService(db, index);
      expect(await neighbors.get(hidden, 1, caller)).toMatchObject({ statusCode: 404 });
      expect(await neighbors.get(first, 1, caller)).toMatchObject({
        statusCode: 200,
        body: { index: { indexed_cards: 2 }, neighbors: [{ card_id: second }] },
      });

      await saveOpenAIKey(db, "fake-embedding-key", new Date().toISOString());
      const requests: string[] = [];
      const fetcher: typeof fetch = async (_url, init) => {
        requests.push(String(init?.body));
        return Response.json({ data: [{ index: 0, embedding: query }] });
      };
      const expansion = createQueryNeighborService({ db, index, fetcher });
      expect(await expansion.expand({ query: "quokka", limit: 2, exclude_card_ids: [] }, new AbortController().signal, caller)).toMatchObject({
        statusCode: 200,
        body: { index: { indexed_cards: 2 }, neighbors: [{ card_id: first }, { card_id: second }] },
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]).not.toContain(hidden);

      const loaded = await loadEvaluationCandidates([first, hidden], new AbortController().signal, caller);
      expect(loaded.candidates.map(candidate => candidate.cardId)).toEqual([first]);
      expect(loaded.skipped).toEqual([{ card_id: hidden, reason: "CARD_NOT_FOUND" }]);

      const modelRequests: JevMeaningPayload[] = [];
      async function judge(payload: JevMeaningPayload): Promise<JevMeaningResponse> {
        modelRequests.push(payload);
        return {
          model: "jev-latest",
          answers: Object.fromEntries(Object.keys(payload.questions).map(key => [key, { type: "noul", noul: 0.9 }])),
          usage: { input_tokens: 10, output_tokens: 1 },
        };
      }

      const scopedDb = readDatabase(db, caller);
      const jev = await searchWithJev({ query: "quokka", limit: 2 }, {
        getNode: id => getNode(id, scopedDb),
        getTreeOutline: (id, depth, excerptChars) => getTreeOutline(id, depth, excerptChars, scopedDb),
        searchCards: filters => searchCards(filters, caller),
        judge,
      });
      const evaluation = await evaluateJevCards({ query: "quokka", card_ids: [first, hidden] }, {
        loadCandidates: (ids, signal) => loadEvaluationCandidates(ids, signal, caller),
        judge,
      });
      expect(jev.results.map(result => result.card_id)).toContain(first);
      expect(evaluation.results.map(result => result.card_id)).toEqual([first]);
      expect(modelRequests.length).toBeGreaterThan(1);
      const wire = JSON.stringify({ modelRequests, trace: jev.trace, audit: evaluation.audit });
      for (const privateValue of [hidden, hiddenRoot, "private parent", "private body", "quokka quokka quokka"]) {
        expect(wire).not.toContain(privateValue);
      }

      const alias = await place(first, root, true);
      const readableOther = await place(first, root);
      const ordered = [visibleSecond, visibleFirst, alias, readableOther];
      for (const [index, id] of ordered.entries()) {
        await db.query("UPDATE tree_nodes SET position = $1 WHERE id = $2", [String(index + 1).padStart(10, "0"), id]);
      }
      expect((await listChildren(root, scopedDb)).map(node => node.id)).toEqual(ordered);
      expect((await getTreeOutline(root, 1, 32, scopedDb))?.nodes.map(node => node.id)).toEqual(ordered);
      expect((await searchCards({ query: "quokka", limit: 5 }, caller)).map(result => result.card_id))
        .toEqual([first, second]);

      await db.query("UPDATE tree_nodes SET parent_node_id = $1 WHERE id = $2", [visibleFirst, root]);
      expect(await nodeAccessLevel(db, caller, visibleFirst)).toBe("read");
      expect(await nodeAccessLevel(db, caller, hiddenRoot)).toBe("none");

      const weaker = await card("Release notes", "Deploy. " + "Other topics. ".repeat(100),
        "00000000-0000-4000-8000-000000000001");
      const guide = await card("Deploy guide", "Deploy the service.",
        "00000000-0000-4000-8000-000000000002");
      await place(weaker, root);
      await place(guide, root);
      const searchDeploy = () => searchCards({ query: "deploy", limit: 1 }, caller);
      expect((await searchDeploy()).map(result => result.card_id)).toEqual([guide]);
      await db.query("UPDATE cards SET title = $1, content = $2 WHERE id = $3",
        ["Deploy", "Deploy guide. ".repeat(100), hidden]);
      expect((await searchDeploy()).map(result => result.card_id)).toEqual([guide]);
    });
  });
});
