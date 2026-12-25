import { randomUUID } from "node:crypto";
import { explainNodeAccess, nodeAccessLevel } from "../../src/services/access/branch-access.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("grant source precedence on %s", (backend) => {
  test("inherits manual denial on a tie and prefers a nearer grant", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      const user = randomUUID();
      await db.query("INSERT INTO users (id, email) VALUES ($1, 'precedence@example.test')", [user]);
      async function place(parent: string | null) {
        const card = randomUUID();
        const node = randomUUID();
        await db.query("INSERT INTO cards (id, card_type, title) VALUES ($1, 'knowledge', 'Branch')", [card]);
        await db.query("INSERT INTO tree_nodes (id, card_id, parent_node_id) VALUES ($1, $2, $3)", [node, card, parent]);
        return node;
      }
      const root = await place(null);
      const child = await place(root);
      const grandchild = await place(child);
      for (const [node, level, source] of [[root, "write", "api"], [root, "none", "manual"], [grandchild, "read", "api"]]) {
        await db.query("INSERT INTO branch_grants (id, node_id, user_id, level, source) VALUES ($1, $2, $3, $4, $5)",
          [randomUUID(), node, user, level, source]);
      }
      const caller = { subject: "user", id: user, accessScope: "branches", canWrite: true } as const;
      for (const [node, level] of [[root, "none"], [child, "none"], [grandchild, "read"]] as const) {
        expect(await nodeAccessLevel(db, caller, node)).toBe(level);
        expect((await explainNodeAccess(db, caller, node)).level).toBe(level);
      }
    });
  });
});
