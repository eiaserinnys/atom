import path from "path";
import { fileURLToPath } from "url";

import { closeDb, getDb, runMigrations, setDb } from "../../src/db/client.js";
import { SqliteAdapter } from "../../src/db/adapters/sqlite.js";
import { insertCard, rowToCard, selectCardById } from "../../src/db/queries/cards.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../../src/db/migrations-sqlite");

beforeEach(async () => {
  setDb(new SqliteAdapter(":memory:"));
  await runMigrations(MIGRATIONS_DIR);
});

afterEach(async () => {
  await closeDb();
});

describe("insertCard on SQLite", () => {
  it("applies the full schema without retired card fields", async () => {
    const names = (await getDb().query(`SELECT name FROM pragma_table_info('cards')`)).rows
      .map((row) => row["name"] as string);

    expect(names).not.toEqual(expect.arrayContaining([
      "stale" + "ness",
      "source_" + "checksum",
      "source_" + "checked_at",
    ]));
    expect(names).toContain("source_snapshot");
  });

  it("stores the actor as both creator and updater", async () => {
    const card = await insertCard(
      getDb(),
      { card_type: "knowledge", title: "SQLite card" },
      "agent-123"
    );

    expect(card.created_by).toBe("agent-123");
    expect(card.updated_by).toBe("agent-123");
  });

  it("stores null creator and updater when no actor is provided", async () => {
    const card = await insertCard(getDb(), {
      card_type: "knowledge",
      title: "SQLite card without actor",
    });

    expect(card.created_by).toBeNull();
    expect(card.updated_by).toBeNull();
  });
});

describe("card times on SQLite", () => {
  it("marks stored UTC times as UTC so clients in any zone read the same instant", async () => {
    const db = getDb();
    const { id } = await insertCard(db, { card_type: "knowledge", title: "Timed card" });
    await db.query(
      "UPDATE cards SET card_timestamp = $1, content_timestamp = $2, updated_at = $3 WHERE id = $4",
      ["2026-12-25 23:10:05", "2026-12-26 08:00:00", "2026-12-26 09:37:00", id],
    );

    const card = (await selectCardById(db, id))!;

    expect(card.card_timestamp).toBe("2026-12-25T23:10:05Z");
    expect(card.content_timestamp).toBe("2026-12-26T08:00:00Z");
    expect(card.updated_at).toBe("2026-12-26T09:37:00Z");
    expect(new Date(card.updated_at).toLocaleString("en-US", { timeZone: "Asia/Seoul", timeStyle: "short" }))
      .toMatch(/^6:37\sPM$/);
  });

  it("marks times returned by a create", async () => {
    const card = await insertCard(getDb(), { card_type: "knowledge", title: "New card" });
    expect(card.updated_at).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    expect(Math.abs(Date.now() - Date.parse(card.updated_at))).toBeLessThan(60_000);
  });

  it("keeps caller-supplied content times and PostgreSQL dates as they are", async () => {
    for (const time of ["2026-12-26", "2026-12-26T18:00:00+09:00", "2026-12-26T09:00:00.123Z"]) {
      const card = await insertCard(getDb(), { card_type: "knowledge", title: time, content_timestamp: time });
      expect(card.content_timestamp).toBe(time);
    }
    const date = new Date("2026-12-26T09:37:00.123Z");
    const card = rowToCard({ card_timestamp: date, content_timestamp: date, updated_at: date });
    expect([card.card_timestamp, card.content_timestamp, card.updated_at].every(time => (time as unknown) === date)).toBe(true);
  });
});
