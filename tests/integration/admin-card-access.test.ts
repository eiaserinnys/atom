import { randomUUID } from "node:crypto";
import Fastify from "fastify";
import { SignJWT } from "jose";
import { registerHistory } from "../../src/api/history.js";
import { assertRouteAccessRule } from "../../src/api/route-access.js";
import { adminRoutes } from "../../src/api/routes/admin.js";
import { cardRoutes } from "../../src/api/routes/cards.js";
import { authMiddleware } from "../../src/api/middleware/auth.js";
import { setDb } from "../../src/db/client.js";
import { createAdminKey } from "../../src/db/queries/admin-keys.js";
import { insertUser } from "../../src/db/queries/users.js";
import { insertNode } from "../../src/db/queries/tree.js";
import { createCard } from "../../src/services/card.service.js";
import { withMigration017 } from "./migration-018-fixture.js";

describe.each(["postgres", "sqlite"] as const)("admin card access on %s", (backend) => {
  test("matches each authenticated card read and check, including secondary homes", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const env = process.env;
      const secret = randomUUID();
      process.env = { ...env, JWT_SECRET: secret, HISTORY_DAYS: "7", GOOGLE_CLIENT_ID: "fixture" };
      delete process.env.AUTH_BYPASS;
      const app = Fastify();
      const history = registerHistory(app, db)!;
      app.addHook("onRoute", assertRouteAccessRule);
      app.addHook("preHandler", authMiddleware);
      app.register(adminRoutes, { prefix: "/api/admin/v1" });
      app.register(cardRoutes);
      try {
        const make = (title: string) => createCard({ title, card_type: "knowledge", content: "private body" });
        const first = await make("private title");
        const second = await make("other title");
        const elsewhere = await make("elsewhere");
        await insertNode(db, first.card.id, elsewhere.node_id, undefined);
        await insertNode(db, second.card.id, elsewhere.node_id, undefined, true);
        const people = [];
        for (const name of ["admin", "editor", "viewer", "member", "secondary", "none", "disabled"]) {
          const role = name === "admin" || name === "viewer" ? name : "editor";
          const { id } = await insertUser(db, { email: name + "@example.test", role });
          await db.query("UPDATE users SET access_scope='branches', is_active=$1 WHERE id=$2", [
            name !== "disabled",
            id,
          ]);
          await db.query(
            "INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ('issuer',$1,$2,TRUE),('pending',$3,$4,FALSE)",
            [name, id, name, id],
          );
          const token = await new SignJWT({ id })
            .setProtectedHeader({ alg: "HS256" })
            .setExpirationTime("1h")
            .sign(new TextEncoder().encode(secret));
          people.push({ id, name, headers: { authorization: "Bearer " + token } });
          if (name === "none" || name === "admin") continue;
          const group = name === "member";
          const target = group ? randomUUID() : id;
          if (group) {
            await db.query("INSERT INTO groups (id,name) VALUES ($1,'group')", [target]);
            await db.query("INSERT INTO group_members (group_id,user_id) VALUES ($1,$2)", [target, id]);
          }
          for (const node of name === "secondary" ? [elsewhere] : [first, second]) {
            await db.query(
              `INSERT INTO branch_grants (id,node_id,${group ? "group_id" : "user_id"},level) VALUES ($1,$2,$3,$4)`,
              [randomUUID(), node.node_id, target, group ? "read" : "write"],
            );
          }
        }
        const key = await createAdminKey(db, "test", null);
        const request = (card_ids: string[], headers: Record<string, string> = { authorization: "Bearer " + key.secret }) =>
          app.inject({ method: "POST", url: "/api/admin/v1/card-access", headers, payload: { card_ids } });
        const ids = [first.card.id, second.card.id];
        expect((await request(ids, {})).statusCode).toBe(401);
        const personal = await app.inject({
          method: "POST", url: "/api/admin/v1/keys",
          headers: { authorization: "Bearer " + key.secret },
          payload: { agent_id: "personal", name: "Personal", scope: "write", owner_user_id: people[0].id },
        });
        expect(personal.statusCode).toBe(201);
        expect((await request(ids, { "x-api-key": personal.json().secret })).statusCode).toBe(403);
        expect((await request(ids, people[0].headers)).statusCode).toBe(401);
        expect((await request([])).statusCode).toBe(400);
        expect((await request(Array(21).fill(ids[0]))).statusCode).toBe(400);
        const response = await request(ids);
        expect(response.statusCode).toBe(200);
        expect(response.body).not.toMatch(/title|body|email|@|pending/);
        await history.flush();
        const reads = await db.query(
          "SELECT * FROM history_entries WHERE action = $1 AND kind = 'read'",
          ["POST /api/admin/v1/card-access"],
        );
        expect(reads.rows).toEqual([expect.objectContaining({ key_id: key.id, result: "ok" })]);
        expect(JSON.stringify(reads.rows)).not.toMatch(/private title|other title|private body/);
        const result = response.json();
        type Person = { id: string; identities: { issuer: string; subject: string }[] };
        const expected: { card_id: string; found: boolean; readers: Person[]; writers: Person[] }[] = [];
        for (const id of ids) {
          const readers = [],
            writers = [];
          for (const { id: userId, name, headers } of people) {
            const person = { id: userId, identities: [{ issuer: "issuer", subject: name }] };
            const url = "/cards/" + id;
            const read = await app.inject({ url, headers });
            const write = await app.inject({
              method: "POST",
              url: url + "/check",
              headers,
              payload: { state: "checked", expected_version: 1 },
            });
            expect(read.statusCode).toBe(
              name === "disabled" ? 401 : name === "none" || (name === "secondary" && id === ids[1]) ? 404 : 200,
            );
            expect([200, 401, 403, 404]).toContain(write.statusCode);
            if (read.statusCode === 200) readers.push(person);
            if (write.statusCode === 200) writers.push(person);
          }
          const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id);
          expected.push({ card_id: id, found: true, readers: readers.sort(byId), writers: writers.sort(byId) });
        }
        expect(result.cards).toEqual(expected);
        for (const field of ["readers", "writers"] as const) {
          expect(result[field]).toEqual(
            expected[0][field].filter((p) => expected[1][field].some((q) => q.id === p.id)),
          );
        }
        const unknown = randomUUID();
        const missing = (await request([...ids, unknown])).json();
        expect(missing.cards[2]).toEqual({ card_id: unknown, found: false, readers: [], writers: [] });
        expect(missing.readers).toEqual([]);
        expect(missing.writers).toEqual([]);
      } finally {
        await app.close();
        process.env = env;
      }
    });
  });
});
