import { cardRoutes } from "../../src/api/routes/cards.js";
import cookie from "@fastify/cookie";
import bcrypt from "bcryptjs";
import Fastify from "fastify";
import { randomUUID } from "node:crypto";
import { agentKeyVerifier } from "../../src/api/agent-key-auth.js";
import { authMiddleware } from "../../src/api/middleware/auth.js";
import { authRoutes } from "../../src/api/routes/auth.js";
import { mcpRoutes } from "../../src/api/routes/mcp.js";
import { passwordLoginRoutes } from "../../src/api/routes/password_login.js";
import { searchRoutes } from "../../src/api/routes/search.js";
import { treeRoutes } from "../../src/api/routes/tree.js";
import { setDb } from "../../src/db/client.js";
import { insertAgent } from "../../src/db/queries/agents.js";
import { ensurePasswordAdminUser } from "../../src/db/queries/users.js";
import { passwordStatusServer } from "../setup/password-status.js";
import { withMigration017 } from "./migration-018-fixture.js";

const orch = passwordStatusServer();
const password = "migration-fixture-password";
const readKey = "migration-read-key";
const writeKey = "migration-write-key";
const originalEnv = process.env;

afterEach(() => {
  process.env = originalEnv;
  agentKeyVerifier.clear();
});

// Cover both the standalone install and the existing Soulstream password gate.
describe.each(["postgres", "sqlite"] as const)("single-user upgrade on %s", (backend) => {
  it.each([false, true])("preserves legacy API behavior (Soulstream configured: %s)", async (connected) => {
    process.env = { ...originalEnv };
    for (const name of ["AUTH_BYPASS", "GOOGLE_CLIENT_ID", "SLACK_CLIENT_ID", "SOULSTREAM_ORCH_URL"]) {
      delete process.env[name];
    }
    Object.assign(process.env, {
      JWT_SECRET: "single-user-upgrade-test-session-secret",
      DASHBOARD_ADMIN_PASSWORD: password,
      ...(connected ? orch.env : {}),
    });

    await withMigration017(backend, async (db, upgrade) => {
      setDb(db);
      const owner = await ensurePasswordAdminUser(db);
      await insertAgent(db, { agent_id: "reader", secret_hash: await bcrypt.hash(readKey, 4), scope: "read" });
      await insertAgent(db, { agent_id: "writer", secret_hash: await bcrypt.hash(writeKey, 4), scope: "write" });

      const folder = randomUUID();
      const card = randomUUID();
      const writableCard = randomUUID();
      const root = randomUUID();
      const home = randomUUID();
      const alias = randomUUID();
      await db.query(
        "INSERT INTO cards (id, card_type, title, content, created_by) VALUES ($1, 'structure', 'Legacy folder', NULL, 'writer'), ($2, 'knowledge', 'Legacy quokka', 'quokkamarker', 'writer'), ($3, 'knowledge', 'Writable fixture', NULL, 'writer')",
        [folder, card, writableCard],
      );
      await db.query(
        "INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink) VALUES ($1, $2, NULL, '0000000001', FALSE), ($3, $4, $5, '0000000001', FALSE), ($6, $7, NULL, '0000000002', TRUE)",
        [root, folder, home, card, root, alias, card],
      );

      async function observe() {
        agentKeyVerifier.clear();
        const app = Fastify({ logger: false });
        await app.register(cookie);
        await app.register(authRoutes);
        await app.register(passwordLoginRoutes);
        app.addHook("preHandler", authMiddleware);
        await app.register(treeRoutes);
        await app.register(searchRoutes);
        await app.register(mcpRoutes, {
          neighborService: {
            get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
            waitForLoad: async () => undefined,
          },
        });
        const address = await app.listen({ port: 0, host: "127.0.0.1" });

        async function callTool(key: string, name: string, args: Record<string, unknown>) {
          const response = await fetch(address + "/mcp", {
            method: "POST",
            headers: {
              "x-api-key": key,
              "content-type": "application/json",
              accept: "application/json, text/event-stream",
              "mcp-protocol-version": "2025-03-26",
            },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
          });
          const body = await response.text();
          expect(response.status).toBe(200);
          const data = body.split("\n").find((line) => line.startsWith("data: "));
          return JSON.parse(data ? data.slice(6) : body);
        }

        try {
          const login = await app.inject({ method: "POST", url: "/api/auth/password-login", payload: { password } });
          expect(login.statusCode).toBe(200);
          expect(login.cookies.map(({ name }) => name)).toContain("atom_auth");
          const headers = { cookie: login.headers["set-cookie"]!.toString().split(";")[0] };
          const status = await app.inject({ url: "/api/auth/status", headers });
          const tree = await app.inject({ url: "/tree", headers });
          const search = await app.inject({ url: "/search?q=quokkamarker", headers });
          for (const response of [status, tree, search]) expect(response.statusCode).toBe(200);
          expect(status.json()).toMatchObject({ authenticated: true, role: "admin", id: owner.id });
          expect(tree.body).toContain(alias);
          expect(search.body).toContain(card);
          const read = await callTool(readKey, "get_card", { card_id: card });
          expect(JSON.parse(read.result.content[0].text)).toMatchObject({ id: card, title: "Legacy quokka" });
          const previous = await db.query("SELECT version FROM cards WHERE id = $1", [writableCard]);
          const version = previous.rows[0].version;
          const writeArgs = { card_id: writableCard, title: "Written by MCP", expected_version: version };
          const denied = await callTool(readKey, "update_card", writeArgs);
          expect(denied.result).toMatchObject({ isError: true });
          const written = await callTool(writeKey, "update_card", writeArgs);
          expect(JSON.parse(written.result.content[0].text)).toMatchObject({ id: writableCard, title: writeArgs.title });
          expect((await db.query("SELECT title, version FROM cards WHERE id = $1", [writableCard])).rows)
            .toEqual([{ title: writeArgs.title, version: version + 1 }]);
          return { status: status.json(), tree: tree.json(), search: search.json(), read, denied };
        } finally {
          await app.close();
        }
      }

      const before = await observe();
      await upgrade();
      const versionsApp = Fastify();
      await versionsApp.register(cardRoutes);
      try {
        const url = "/api/cards/" + card + "/versions";
        const result = await versionsApp.inject({ url, headers: { "x-api-key": writeKey } });
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({ items: [], hidden: false });
        expect((await versionsApp.inject({ url, headers: { "x-api-key": readKey } })).statusCode).toBe(403);
      } finally { await versionsApp.close(); }
      expect(await observe()).toEqual(before);
      if (connected) expect(orch.status.calls).toBe(2);
    });
  });
});
