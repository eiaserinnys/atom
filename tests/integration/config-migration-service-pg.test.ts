import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteAdapter } from "../../src/db/adapters/sqlite.js";
import { migrateSqliteToPostgres } from "../../src/api/config/migration-service.js";
import { getIntegrationTestPool, setupIntegrationTestDb } from "./integration-harness.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const sourceUser = "10000000-0000-4000-8000-000000000001";
const seedUser = "10000000-0000-4000-8000-000000000002";
const agentId = "20000000-0000-4000-8000-000000000001";
const cardId = "30000000-0000-4000-8000-000000000001";
const nodeId = "40000000-0000-4000-8000-000000000001";
const email = "migration@example.test";
let temp: string;
let sqlitePath: string;
setupIntegrationTestDb();

beforeEach(async () => {
  temp = fs.mkdtempSync(path.join(os.tmpdir(), "atom-pg-migration-"));
  sqlitePath = path.join(temp, "source.db");
  const source = new SqliteAdapter(sqlitePath);
  try {
    await source.runMigrations(path.join(root, "src/db/migrations-sqlite"));
    await source.query("INSERT INTO users (id, email, display_name, role, is_active) VALUES ($1, $2, 'Source admin', 'admin', 0)", [sourceUser, email]);
    await source.query("INSERT INTO agents (id, agent_id, secret_hash, created_by) VALUES ($1, 'source-agent', 'hash', $2)", [agentId, sourceUser]);
    await source.query("INSERT INTO cards (id, card_type, title) VALUES ($1, 'knowledge', 'Source card')", [cardId]);
    await source.query("INSERT INTO tree_nodes (id, card_id, position) VALUES ($1, $2, '0000000001')", [nodeId, cardId]);
  } finally {
    await source.close();
  }
  const pg = getIntegrationTestPool();
  await pg.query("INSERT INTO users (id, email, display_name, role) VALUES ($1, $2, 'Seed admin', 'admin')", [seedUser, email]);
});

afterEach(() => {
  fs.rmSync(temp, { recursive: true, force: true });
});

it("preserves SQLite timestamps in a non-UTC PostgreSQL session", async () => {
  const source = new Database(sqlitePath);
  try {
    source.prepare("UPDATE cards SET card_timestamp = ?, updated_at = ? WHERE id = ?")
      .run("2026-05-24 00:09:00", "2026-05-24T05:40:00+05:30", cardId);
  } finally {
    source.close();
  }

  const pg = getIntegrationTestPool();
  await pg.query("SET TIME ZONE 'Asia/Seoul'");
  try {
    expect(await migrate()).toEqual({ ok: true });
    const result = await pg.query(
      "SELECT card_timestamp, updated_at, current_setting('TimeZone') AS timezone FROM cards WHERE id = $1",
      [cardId]
    );
    expect(result.rows).toEqual([{
      card_timestamp: new Date("2026-05-24T00:09:00Z"),
      updated_at: new Date("2026-05-24T00:10:00Z"),
      timezone: "Asia/Seoul",
    }]);
  } finally {
    await pg.query("RESET TIME ZONE");
  }
});

function migrate() {
  const deps = {
    db: getIntegrationTestPool(),
    getSqlitePath: () => sqlitePath,
    existsSync: fs.existsSync,
    checkpointSqlite,
    openSqliteReadonly: (filename: string) => new Database(filename, { readonly: true }),
    renameSync: fs.renameSync,
  };
  return migrateSqliteToPostgres(deps as unknown as Parameters<typeof migrateSqliteToPostgres>[0]);
}

function checkpointSqlite(filename: string): { busy: number } {
  const source = new Database(filename);
  try {
    const rows = source.pragma("wal_checkpoint(TRUNCATE)") as Array<{ busy: number }>;
    return { busy: Number(rows[0]?.busy ?? 0) };
  } finally {
    source.close();
  }
}

it("rejects a rootless cycle and orphan without changing PostgreSQL or renaming SQLite", async () => {
  const cycleA = "40000000-0000-4000-8000-000000000002";
  const cycleB = "40000000-0000-4000-8000-000000000003";
  const orphan = "40000000-0000-4000-8000-000000000004";
  const source = new Database(sqlitePath);
  try {
    source.pragma("foreign_keys = OFF");
    const insert = source.prepare(
      "INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at) VALUES (?, ?, ?, ?, 0, ?)"
    );
    insert.run(cycleA, cardId, cycleB, "0000000002", "2026-05-24T00:09:00.000Z");
    insert.run(cycleB, cardId, cycleA, "0000000003", "2026-05-24T00:10:00.000Z");
    insert.run(orphan, cardId, "40000000-0000-4000-8000-000000000005", "0000000004", "2026-05-24T00:11:00.000Z");
  } finally {
    source.close();
  }

  const pg = getIntegrationTestPool();
  const result = await migrate();

  expect(result).toMatchObject({ ok: false, statusCode: 400 });
  if (!result.ok) {
    expect(result.error).toContain("3");
    expect(result.error).toContain(cycleA);
    expect(result.error).toContain(cycleB);
    expect(result.error).toContain(orphan);
  }
  expect((await pg.query("SELECT id FROM users")).rows).toEqual([{ id: seedUser }]);
  expect((await pg.query("SELECT id FROM agents")).rows).toEqual([]);
  expect((await pg.query("SELECT id FROM cards")).rows).toEqual([]);
  expect((await pg.query("SELECT id FROM tree_nodes")).rows).toEqual([]);
  expect(fs.existsSync(sqlitePath)).toBe(true);
  expect(fs.existsSync(sqlitePath + ".deprecated")).toBe(false);
});

it("rejects a lone orphan and preserves the source", async () => {
  const orphan = "40000000-0000-4000-8000-000000000006";
  const source = new Database(sqlitePath);
  try {
    source.pragma("foreign_keys = OFF");
    source.prepare(
      "INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at) VALUES (?, ?, ?, ?, 0, ?)"
    ).run(orphan, cardId, "40000000-0000-4000-8000-000000000007", "0000000002", "2026-05-24T00:09:00.000Z");
  } finally {
    source.close();
  }

  const result = await migrate();

  expect(result).toMatchObject({ ok: false, statusCode: 400 });
  if (!result.ok) {
    expect(result.error).toContain("1");
    expect(result.error).toContain(orphan);
  }
  expect((await getIntegrationTestPool().query("SELECT id FROM tree_nodes")).rows).toEqual([]);
  expect(fs.existsSync(sqlitePath)).toBe(true);
  expect(fs.existsSync(sqlitePath + ".deprecated")).toBe(false);
});

it("copies every node from a source with multiple roots", async () => {
  const secondRoot = "40000000-0000-4000-8000-000000000008";
  const child = "40000000-0000-4000-8000-000000000009";
  const source = new Database(sqlitePath);
  try {
    source.prepare(
      "INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at) VALUES (?, ?, NULL, ?, 0, ?)"
    ).run(secondRoot, cardId, "0000000002", "2026-05-24T00:09:00.000Z");
    source.prepare(
      "INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at) VALUES (?, ?, ?, ?, 0, ?)"
    ).run(child, cardId, secondRoot, "0000000001", "2026-05-24T00:10:00.000Z");
  } finally {
    source.close();
  }

  expect(await migrate()).toEqual({ ok: true });
  expect((await getIntegrationTestPool().query("SELECT id, parent_node_id FROM tree_nodes ORDER BY id")).rows).toEqual([
    { id: nodeId, parent_node_id: null },
    { id: secondRoot, parent_node_id: null },
    { id: child, parent_node_id: secondRoot },
  ]);
});

it("preserves null, zero, and positive journal limits including on aliases", async () => {
  const zeroNode = "40000000-0000-4000-8000-000000000010";
  const aliasNode = "40000000-0000-4000-8000-000000000011";
  const positiveNode = "40000000-0000-4000-8000-000000000012";
  const source = new Database(sqlitePath);
  try {
    const insert = source.prepare(
      "INSERT INTO tree_nodes (id, card_id, parent_node_id, position, is_symlink, created_at, journal_limit) VALUES (?, ?, ?, ?, ?, ?, ?)"
    );
    insert.run(zeroNode, cardId, nodeId, "0000000001", 0, "2026-05-24T00:09:00.000Z", 0);
    insert.run(aliasNode, cardId, nodeId, "0000000002", 1, "2026-05-24T00:10:00.000Z", 7);
    insert.run(positiveNode, cardId, nodeId, "0000000003", 0, "2026-05-24T00:11:00.000Z", 7);
  } finally {
    source.close();
  }

  expect(await migrate()).toEqual({ ok: true });
  expect((await getIntegrationTestPool().query(
    "SELECT id, journal_limit, is_symlink FROM tree_nodes ORDER BY id"
  )).rows).toEqual([
    { id: nodeId, journal_limit: null, is_symlink: false },
    { id: zeroNode, journal_limit: 0, is_symlink: false },
    { id: aliasNode, journal_limit: 7, is_symlink: true },
    { id: positiveNode, journal_limit: 7, is_symlink: false },
  ]);
});

it("checkpoints a WAL-only commit and keeps it in the renamed backup", async () => {
  const latestCard = "30000000-0000-4000-8000-000000000002";
  const snapshotPath = path.join(temp, "main-file-only.db");
  const writer = new Database(sqlitePath);
  let walExisted = false;
  let shmExisted = false;
  try {
    writer.pragma("journal_mode = WAL");
    writer.prepare("INSERT INTO cards (id, card_type, title) VALUES (?, 'knowledge', 'WAL latest card')").run(latestCard);
    walExisted = fs.existsSync(sqlitePath + "-wal");
    shmExisted = fs.existsSync(sqlitePath + "-shm");
    expect(fs.statSync(sqlitePath + "-wal").size).toBeGreaterThan(0);
    fs.copyFileSync(sqlitePath, snapshotPath);
    const mainOnly = new Database(snapshotPath, { readonly: true });
    try {
      expect(mainOnly.prepare("SELECT id FROM cards WHERE id = ?").get(latestCard)).toBeUndefined();
    } finally {
      mainOnly.close();
    }

    expect(await migrate()).toEqual({ ok: true });
    expect(fs.existsSync(sqlitePath)).toBe(false);
    expect(fs.existsSync(sqlitePath + ".deprecated")).toBe(true);
    expect(fs.existsSync(sqlitePath + "-wal")).toBe(false);
    expect(fs.existsSync(sqlitePath + "-shm")).toBe(false);
    if (walExisted) expect(fs.existsSync(sqlitePath + ".deprecated-wal")).toBe(true);
    if (shmExisted) expect(fs.existsSync(sqlitePath + ".deprecated-shm")).toBe(true);
  } finally {
    writer.close();
  }

  const backup = new Database(sqlitePath + ".deprecated", { readonly: true });
  try {
    expect(backup.prepare("SELECT id FROM cards WHERE id = ?").get(latestCard)).toEqual({ id: latestCard });
    for (const table of ["users", "agents", "cards", "tree_nodes"]) {
      const expected = backup.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number };
      const copied = await getIntegrationTestPool().query(`SELECT count(*) AS count FROM ${table}`);
      expect(Number(copied.rows[0]["count"])).toBe(expected.count);
    }
  } finally {
    backup.close();
  }
});

it("returns 409 and leaves both databases unchanged while another SQLite writer holds the file", async () => {
  const pg = getIntegrationTestPool();
  const writer = new Database(sqlitePath);
  writer.pragma("journal_mode = WAL");
  writer.exec("BEGIN IMMEDIATE");
  try {
    const result = await migrate();
    expect(result).toMatchObject({ ok: false, statusCode: 409 });
    if (!result.ok) expect(result.error).toContain("in use");
    expect((await pg.query("SELECT id FROM users")).rows).toEqual([{ id: seedUser }]);
    expect((await pg.query("SELECT id FROM agents")).rows).toEqual([]);
    expect((await pg.query("SELECT id FROM cards")).rows).toEqual([]);
    expect((await pg.query("SELECT id FROM tree_nodes")).rows).toEqual([]);
    expect(fs.existsSync(sqlitePath)).toBe(true);
    expect(fs.existsSync(sqlitePath + ".deprecated")).toBe(false);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

it("replaces a same-email seed with the SQLite user and preserves existing permission references", async () => {
  const pg = getIntegrationTestPool();
  await pg.query("INSERT INTO cards (id, card_type, title, last_checked_by_user_id) VALUES ($1, 'knowledge', 'Seed card', $2)", [cardId, seedUser]);
  await pg.query("INSERT INTO tree_nodes (id, card_id) VALUES ($1, $2)", [nodeId, cardId]);
  await pg.query("INSERT INTO groups (id, name) VALUES ($1, 'Seed group')", [seedUser]);
  await pg.query("INSERT INTO group_members (group_id, user_id) VALUES ($1, $1)", [seedUser]);
  await pg.query("INSERT INTO branch_grants (id, node_id, user_id, level) VALUES ($1, $2, $1, 'read')", [seedUser, nodeId]);
  await pg.query("INSERT INTO user_identities (issuer, subject, user_id) VALUES ('seed', 'admin', $1)", [seedUser]);
  // The copied agent already exists in PG and refers to the seed user.
  await pg.query("INSERT INTO agents (id, agent_id, secret_hash, created_by, owner_user_id) VALUES ($1, 'source-agent', 'hash', $2, $2)", [agentId, seedUser]);
  expect(await migrate()).toEqual({ ok: true });
  expect(fs.existsSync(sqlitePath)).toBe(false);
  expect(fs.existsSync(sqlitePath + ".deprecated")).toBe(true);
  const source = new Database(sqlitePath + ".deprecated", { readonly: true });
  try {
    for (const table of ["users", "agents", "cards", "tree_nodes"]) {
      const expected = source.prepare(`SELECT count(*) AS count FROM ${table}`).get() as { count: number };
      const result = await pg.query(`SELECT count(*) AS count FROM ${table}`);
      expect(Number(result.rows[0]["count"])).toBe(expected.count);
    }
  } finally {
    source.close();
  }
  expect((await pg.query("SELECT id, display_name, is_active FROM users")).rows)
    .toEqual([{ id: sourceUser, display_name: "Source admin", is_active: false }]);
  expect((await pg.query("SELECT created_by FROM agents")).rows).toEqual([{ created_by: sourceUser }]);
  expect((await pg.query("SELECT owner_user_id FROM agents")).rows).toEqual([{ owner_user_id: sourceUser }]);
  expect((await pg.query('SELECT last_checked_by_user_id FROM cards')).rows).toEqual([{ last_checked_by_user_id: sourceUser }]);
  expect((await pg.query("SELECT id, card_id FROM tree_nodes")).rows).toEqual([{ id: nodeId, card_id: cardId }]);
  for (const table of ["branch_grants", "group_members", "user_identities"]) {
    expect((await pg.query(`SELECT user_id FROM ${table} WHERE user_id = $1`, [sourceUser])).rows)
      .toEqual([{ user_id: sourceUser }]);
  }
  await pg.query("DELETE FROM groups WHERE id = $1", [seedUser]);
});

it("rolls back the seed replacement and all copies when a later row fails", async () => {
  const source = new Database(sqlitePath);
  try {
    source.prepare("INSERT INTO cards (id, card_type, title) VALUES ('invalid-pg-uuid', 'knowledge', 'Invalid card')").run();
  } finally {
    source.close();
  }
  const pg = getIntegrationTestPool();
  await pg.query("INSERT INTO agents (id, agent_id, secret_hash, created_by) VALUES ($1, 'source-agent', 'hash', $2)", [agentId, seedUser]);
  expect(await migrate()).toEqual({ ok: false, statusCode: 500, error: expect.stringContaining("invalid input syntax for type uuid") });
  expect((await pg.query("SELECT id, display_name FROM users")).rows).toEqual([{ id: seedUser, display_name: "Seed admin" }]);
  expect((await pg.query("SELECT created_by FROM agents")).rows).toEqual([{ created_by: seedUser }]);
  expect((await pg.query("SELECT id FROM cards")).rows).toEqual([]);
  expect((await pg.query("SELECT id FROM tree_nodes")).rows).toEqual([]);
  expect(fs.existsSync(sqlitePath)).toBe(true);
  expect(fs.existsSync(sqlitePath + ".deprecated")).toBe(false);
});

it("carries branch permissions, identities, creators, move requests and history", async () => {
  const id = "50000000-0000-4000-8000-000000000001";
  const source = new Database(sqlitePath);
  try {
    source.prepare("UPDATE users SET api_managed = 1 WHERE id = ?").run(sourceUser);
    source.prepare("INSERT INTO admin_keys (id, name, secret_hash, is_active, created_by, created_at, last_used_at) VALUES (?, 'Sync', 'fixture-admin-hash', 0, ?, '2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z')").run(id, sourceUser);
    source.prepare("UPDATE agents SET api_managed = 1, access_scope = 'branches' WHERE id = ?").run(agentId);
    source.prepare("INSERT INTO groups (id, name) VALUES (?, 'Editors')").run(id);
    source.prepare("INSERT INTO group_members (group_id, user_id) VALUES (?, ?)").run(id, sourceUser);
    source.prepare("INSERT INTO branch_grants (id, node_id, key_id, level, source) VALUES (?, ?, ?, 'write', 'api')").run(id, nodeId, agentId);
    source.prepare("INSERT INTO user_identities (issuer, subject, user_id, confirmed) VALUES ('test', 'account', ?, 1)").run(sourceUser);
    source.prepare("UPDATE cards SET created_by_user_id = ?, created_by_key_id = ? WHERE id = ?").run(sourceUser, agentId, cardId);
    source.prepare("INSERT INTO move_requests (id, node_id, requested_by_key_id) VALUES (?, ?, ?)").run(id, nodeId, agentId);
    source.prepare("INSERT INTO history_entries (id, kind, action, result, user_id, user_name, key_id, key_name, node_id, detail) VALUES (?, 'permission', 'grant', 'ok', ?, 'Source admin', ?, 'Source key', ?, 'Added write grant')").run(id, sourceUser, agentId, nodeId);
  } finally {
    source.close();
  }

  const pg = getIntegrationTestPool();
  try {
    expect(await migrate()).toEqual({ ok: true });
    expect((await pg.query("SELECT api_managed FROM users WHERE id = $1", [sourceUser])).rows)
      .toEqual([{ api_managed: true }]);
    expect((await pg.query("SELECT access_scope, api_managed FROM agents WHERE id = $1", [agentId])).rows)
      .toEqual([{ access_scope: "branches", api_managed: true }]);
    expect((await pg.query("SELECT * FROM admin_keys WHERE id = $1", [id])).rows)
      .toEqual([{ id, name: "Sync", secret_hash: "fixture-admin-hash", is_active: false, created_by: sourceUser,
        created_at: new Date("2026-01-01T00:00:00Z"), last_used_at: new Date("2026-01-02T00:00:00Z") }]);
    expect((await pg.query("SELECT name, user_id FROM groups JOIN group_members ON group_id = id WHERE id = $1", [id])).rows)
      .toEqual([{ name: "Editors", user_id: sourceUser }]);
    expect((await pg.query("SELECT node_id, key_id, level, everyone, source FROM branch_grants WHERE id = $1", [id])).rows)
      .toEqual([{ node_id: nodeId, key_id: agentId, level: "write", everyone: false, source: "api" }]);
    expect((await pg.query("SELECT user_id, confirmed FROM user_identities WHERE issuer = 'test' AND subject = 'account'")).rows)
      .toEqual([{ user_id: sourceUser, confirmed: true }]);
    expect((await pg.query("SELECT created_by_user_id, created_by_key_id FROM cards WHERE id = $1", [cardId])).rows)
      .toEqual([{ created_by_user_id: sourceUser, created_by_key_id: agentId }]);
    expect((await pg.query("SELECT node_id, requested_by_key_id, status FROM move_requests WHERE id = $1", [id])).rows)
      .toEqual([{ node_id: nodeId, requested_by_key_id: agentId, status: "pending" }]);
    expect((await pg.query("SELECT kind, action, result, user_id, user_name, key_id, key_name, node_id, detail FROM history_entries WHERE id = $1", [id])).rows)
      .toEqual([{ kind: "permission", action: "grant", result: "ok", user_id: sourceUser, user_name: "Source admin",
        key_id: agentId, key_name: "Source key", node_id: nodeId, detail: "Added write grant" }]);
  } finally {
    await pg.query("DELETE FROM admin_keys WHERE id = $1", [id]);
    await pg.query("DELETE FROM groups WHERE id = $1", [id]);
    await pg.query("DELETE FROM history_entries WHERE id = $1", [id]);
  }
});

it("copies last editors, ordered revisions and deleted positions, then continues the sequence", async () => {
  const source = new Database(sqlitePath);
  try {
    source.prepare("UPDATE cards SET updated_by_user_id=?, updated_by_key_id=?").run(sourceUser, agentId);
    source.prepare("INSERT INTO card_revisions (id,seq,card_id,version,kind,written_at) VALUES (?,4,?,1,'create',CURRENT_TIMESTAMP)")
      .run(nodeId, cardId);
    source.prepare(`INSERT INTO card_revisions (id,seq,card_id,version,kind,written_at,deletion_id,tags,"references",had_own_grants)
      VALUES (?,9,?,1,'delete',CURRENT_TIMESTAMP,?,'["sample"]',?,1)`).run(cardId, cardId, nodeId, JSON.stringify([cardId]));
    for (const [id, position] of [[nodeId, "b"], [cardId, "a"]]) {
      source.prepare("INSERT INTO deleted_nodes (deletion_id,node_id,card_id,position,is_symlink) VALUES (?,?,?,?,1)")
        .run(nodeId, id, cardId, position);
    }
  } finally {
    source.close();
  }
  const pg = getIntegrationTestPool();
  try {
    expect(await migrate()).toEqual({ ok: true });
    expect((await pg.query("SELECT updated_by_user_id, updated_by_key_id FROM cards")).rows)
      .toEqual([{ updated_by_user_id: sourceUser, updated_by_key_id: agentId }]);
    await pg.query("INSERT INTO card_revisions (card_id,version,kind,written_at) VALUES ($1,1,'move',NOW())", [cardId]);
    expect((await pg.query("SELECT seq::int, kind FROM card_revisions ORDER BY seq")).rows)
      .toEqual([{ seq: 4, kind: "create" }, { seq: 9, kind: "delete" }, { seq: 10, kind: "move" }]);
    expect((await pg.query('SELECT tags, "references", had_own_grants FROM card_revisions WHERE seq=9')).rows)
      .toEqual([{ tags: ["sample"], references: [cardId], had_own_grants: true }]);
    expect((await pg.query("SELECT node_id, is_symlink FROM deleted_nodes WHERE deletion_id=$1 ORDER BY position", [nodeId])).rows)
      .toEqual([{ node_id: cardId, is_symlink: true }, { node_id: nodeId, is_symlink: true }]);
  } finally {
    await pg.query("DELETE FROM deleted_nodes WHERE deletion_id=$1", [nodeId]);
    await pg.query("DELETE FROM card_revisions WHERE card_id=$1", [cardId]);
  }
});

it("appends restore metadata after overlapping history and remaps the seed creator", async () => {
  const source = new Database(sqlitePath);
  try {
    source.prepare(`INSERT INTO card_revisions (id,seq,card_id,version,kind,written_at,reverted_to_version)
      VALUES (?,4,?,2,'edit',CURRENT_TIMESTAMP,1)`).run(nodeId, cardId);
    source.prepare(`INSERT INTO card_revisions (id,seq,card_id,version,kind,written_at,deletion_id,
      card_created_at,created_by_user_id,created_by_key_id,created_by,updated_by)
      VALUES (?,9,?,2,'delete',CURRENT_TIMESTAMP,?,'2025-01-01',?,?,'creator','editor')`)
      .run(cardId, cardId, nodeId, sourceUser, agentId);
    source.prepare("UPDATE card_revisions SET edit_reason='Fix typo' WHERE kind='edit'").run();
    for (const table of ['cards', 'card_revisions']) {
      const where = table === 'cards' ? '' : "WHERE kind='delete'";
      source.prepare(`UPDATE ${table} SET last_checked_at='2025-01-02T00:00:00Z', last_checked_by_user_id=?,
        last_checked_by_key_id=?, dispute_state='disputed' ${where}`).run(sourceUser, agentId);
    }
    source.prepare(`INSERT INTO deleted_nodes (deletion_id,node_id,card_id,position,node_created_at,journal_limit,deleted_at)
      VALUES (?,?,?,'a','2025-02-01',0,'2025-03-01')`).run(nodeId, nodeId, cardId);
  } finally {
    source.close();
  }
  const pg = getIntegrationTestPool();
  try {
    await pg.query(`INSERT INTO card_revisions (seq,card_id,version,kind,written_at,deletion_id,created_by_user_id,last_checked_by_user_id)
      VALUES (9,$1,1,'delete',NOW(),$2,$3,$3)`, [cardId, seedUser, seedUser]);
    expect(await migrate()).toEqual({ ok: true });
    const fields = 'last_checked_at,last_checked_by_user_id,last_checked_by_key_id,dispute_state';
    const checked = { last_checked_at: new Date('2025-01-02T00:00:00Z'), last_checked_by_user_id: sourceUser,
      last_checked_by_key_id: agentId, dispute_state: 'disputed' };
    expect((await pg.query(`SELECT ${fields} FROM cards`)).rows).toEqual([checked]);
    expect((await pg.query(`SELECT ${fields} FROM card_revisions WHERE seq=18`)).rows).toEqual([checked]);
    expect((await pg.query('SELECT edit_reason FROM card_revisions WHERE seq=13')).rows).toEqual([{ edit_reason: 'Fix typo' }]);
    expect((await pg.query('SELECT last_checked_by_user_id FROM card_revisions WHERE seq=9')).rows)
      .toEqual([{ last_checked_by_user_id: sourceUser }]);
    expect((await pg.query(`SELECT seq::int,created_by_user_id,reverted_to_version FROM card_revisions ORDER BY seq`)).rows)
      .toEqual([
        { seq: 9, created_by_user_id: sourceUser, reverted_to_version: null },
        { seq: 13, created_by_user_id: null, reverted_to_version: 1 },
        { seq: 18, created_by_user_id: sourceUser, reverted_to_version: null },
      ]);
    expect((await pg.query(`SELECT card_created_at='2025-01-01' AS kept,created_by_key_id,created_by,updated_by
      FROM card_revisions WHERE seq=18`)).rows)
      .toEqual([{ kept: true, created_by_key_id: agentId, created_by: "creator", updated_by: "editor" }]);
    expect((await pg.query(`SELECT node_created_at='2025-02-01' AS kept,journal_limit,deleted_at='2025-03-01' AS dated
      FROM deleted_nodes WHERE deletion_id=$1`, [nodeId])).rows).toEqual([{ kept: true, journal_limit: 0, dated: true }]);
  } finally {
    await pg.query("DELETE FROM deleted_nodes WHERE deletion_id=$1", [nodeId]);
    await pg.query("DELETE FROM card_revisions WHERE card_id=$1", [cardId]);
  }
});

it("copies key ownership independently of the creator", async () => {
  const source = new Database(sqlitePath);
  try {
    source.prepare("UPDATE agents SET created_by = NULL, owner_user_id = ? WHERE id = ?").run(sourceUser, agentId);
  } finally {
    source.close();
  }
  expect(await migrate()).toEqual({ ok: true });
  const keys = await getIntegrationTestPool().query("SELECT created_by, owner_user_id FROM agents WHERE id = $1", [agentId]);
  expect(keys.rows).toEqual([{ created_by: null, owner_user_id: sourceUser }]);
});
