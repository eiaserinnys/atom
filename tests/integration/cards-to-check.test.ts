import { randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { setDb } from "../../src/db/client.js";
import { registerCardTools } from "../../src/mcp/tools/card_tools.js";
import { createScopedMcpServer } from "../../src/mcp/tool-scope.js";
import { createCard, getCard, updateCard } from "../../src/services/card.service.js";
import { searchCards } from "../../src/services/search.service.js";
import { inspectStartupConfig } from "../../src/api/startup-config.js";
import { checkSaveKeepsStartupValid } from "../../src/api/config/save-guard.js";
import { parseEnvFileContent } from "../../src/config/load-env.js";
import { cardCheckDays } from "../../src/services/card-freshness.js";
import { withMigration017 } from "./migration-018-fixture.js";

test.each(["", "   "])("blank check days %j restore 180 on startup and save", (value) => {
  const envFile = "/tmp/atom-test.env";
  const env = { AUTH_BYPASS: "1", ATOM_ENV_FILE: envFile };
  const content = `CARD_CHECK_DAYS=${value}\nALLOWED_EMAIL=user@example.com`;
  expect(cardCheckDays({ CARD_CHECK_DAYS: value })).toBe(180);
  const startup = { ...env, ...parseEnvFileContent(content) };
  expect(cardCheckDays(startup)).toBe(180);
  expect(inspectStartupConfig(startup, { envFile, envFileFound: true }).errors).toEqual([]);
  expect(checkSaveKeepsStartupValid(envFile, content, env)).toEqual({ ok: true });
});

test.each(["0", "3651", "abc"])("rejects %s on startup and save", (value) => {
  const envFile = "/tmp/atom-test.env";
  const env = { AUTH_BYPASS: "1", ATOM_ENV_FILE: envFile };
  expect(
    inspectStartupConfig({ ...env, CARD_CHECK_DAYS: value }, { envFile, envFileFound: true }).errors,
  ).toContain("CARD_CHECK_DAYS must be an integer from 1 to 3650");
  expect(checkSaveKeepsStartupValid(envFile, "CARD_CHECK_DAYS=" + value, env)).toMatchObject({
    ok: false,
    keys: ["CARD_CHECK_DAYS"],
  });
  expect(checkSaveKeepsStartupValid(envFile, "CARD_CHECK_DAYS=30", env)).toEqual({ ok: true });
});

describe.each(["postgres", "sqlite"] as const)("check queue on %s", (backend) => {
  test("writable reasons, paging, checks and interval", async () => {
    await withMigration017(backend, async (db, upgrade) => {
      await upgrade();
      setDb(db);
      const id = randomUUID();
      await db.query(
        "INSERT INTO agents (id, agent_id, display_name, secret_hash, scope, access_scope) VALUES ($1,'test','test','test','write','branches')",
        [id],
      );
      const connect = async (canWrite: boolean) => {
        const info = { name: "test", version: "1" };
        const server = new McpServer(info);
        const caller = { subject: "key", id, canWrite, accessScope: "branches" } as const;
        registerCardTools(createScopedMcpServer(server, canWrite ? "write" : "read"), "test", caller);
        const client = new Client(info);
        const [a, b] = InMemoryTransport.createLinkedPair();
        await server.connect(a);
        await client.connect(b);
        return client;
      };
      const writer = await connect(true);
      const reader = await connect(false);
      const list = async (args = {}, client = writer) => {
        const result = await client.callTool({ name: "list_cards_to_check", arguments: args });
        expect(result.isError).toBeFalsy();
        return JSON.parse((result.content as { text: string }[])[0].text);
      };
      const ago = (days: number) => new Date(Date.now() - days * 86400000).toISOString();
      const make = async (title: string, edited: number, checked?: number, level = "write") => {
        const { card, node_id } = await createCard({ title, content: "private body", card_type: "knowledge" });
        if (level)
          await db.query("INSERT INTO branch_grants (id,node_id,key_id,level) VALUES ($1,$2,$3,$4)", [
            randomUUID(),
            node_id,
            id,
            level,
          ]);
        await db.query("UPDATE cards SET updated_at=$1,last_checked_at=$2 WHERE id=$3", [
          ago(edited),
          checked ? ago(checked) : null,
          card.id,
        ]);
        return card.id;
      };
      const env = process.env;
      process.env = { ...env };
      delete process.env.CARD_CHECK_DAYS;
      try {
        if (backend === "postgres") await db.query("ALTER TABLE cards DISABLE TRIGGER cards_updated_at");
        const disputed = await make("disputed", 1, 250);
        await db.query("UPDATE cards SET dispute_state='disputed' WHERE id=$1", [disputed]);
        const changed = await make("changed", 1, 250);
        const old = await make("old", 300, 220);
        const older = await make("older", 300, 270);
        await make("not yet overdue", 190, 179);
        const recent = await make("recent", 2);
        const never = await make("never", 5);
        const fresh = await make("orchard", 60, 40);
        await make("read", 2, undefined, "read");
        await make("hidden", 2, undefined, "");
        if (backend === "postgres") await db.query("ALTER TABLE cards ENABLE TRIGGER cards_updated_at");
        const structure = await createCard({ title: "structure", card_type: "structure" });
        await db.query("INSERT INTO branch_grants (id,node_id,key_id,level) VALUES ($1,$2,$3,'write')", [
          randomUUID(),
          structure.node_id,
          id,
        ]);
        const expected = [disputed, changed, older, old, recent, never];
        const rows = (await list()).cards;
        expect(rows.map((r: any) => r.card_id)).toEqual(expected);
        const excluded = await list({ exclude_card_ids: [disputed.toUpperCase()] });
        expect(excluded.cards).toEqual(rows.slice(1));
        expect(rows.map((r: any) => r.reason)).toEqual([
          "disputed",
          "changed",
          "overdue",
          "overdue",
          "never_checked",
          "never_checked",
        ]);
        expect(Object.keys(rows[0]).sort()).toEqual([
          "card_id",
          "last_checked_at",
          "reason",
          "title",
          "updated_at",
          "version",
        ]);
        const first = await list({ limit: 3 });
        const rest = await list({ cursor: first.next_cursor });
        expect([...first.cards, ...rest.cards]).toEqual(rows);
        expect(rest.next_cursor).toBeNull();
        const paged: string[] = [];
        let cursor;
        do {
          const page = await list({ limit: 2, cursor, exclude_card_ids: [changed, ...paged] });
          paged.push(...page.cards.map((r: any) => r.card_id));
          cursor = page.next_cursor;
        } while (cursor && paged.length <= expected.length);
        expect(paged).toEqual(expected.filter((x) => x !== changed));
        const before = await getCard(disputed);
        expect(await list({}, reader)).toEqual({ cards: [], next_cursor: null });
        expect(await getCard(disputed)).toEqual(before);
        const mark = async (state: string, expected_version: number) => {
          const result = await writer.callTool({
            name: "check_card",
            arguments: { card_id: disputed, state, expected_version },
          });
          expect(result.isError).toBeFalsy();
        };
        await mark("checked", 1);
        expect((await list()).cards).toHaveLength(5);
        await new Promise((resolve) => setTimeout(resolve, 5)); // Ensure the edit is later even on a millisecond clock.
        await updateCard(null, disputed, { title: "edited" }, 1);
        expect((await list()).cards).toContainEqual(
          expect.objectContaining({ card_id: disputed, reason: "changed" }),
        );
        await mark("disputed", 2);
        expect((await list()).cards[0]).toMatchObject({ card_id: disputed, reason: "disputed" });
        for (const stale of [false, true]) {
          if (stale) process.env.CARD_CHECK_DAYS = "30";
          expect((await getCard(fresh))?.may_be_out_of_date).toBe(stale);
          expect((await searchCards({ query: "orchard" }))[0].may_be_out_of_date).toBe(stale);
          expect((await list()).cards.some((r: any) => r.card_id === fresh)).toBe(stale);
        }
      } finally {
        process.env = env;
        await writer.close();
        await reader.close();
      }
    });
  });
});
