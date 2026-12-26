import type { DatabaseAdapter, Queryable } from "../../src/db/adapter.js";
import {
  migrateSqliteToPostgres,
  type ConfigMigrationServiceDeps,
} from "../../src/api/config/migration-service.js";

const sqlitePath = "/tmp/atom-service-migration-test.db";
const deprecatedPath = sqlitePath + ".deprecated";

type FakeDb = DatabaseAdapter & {
  transactionCalls: number;
};

type InsertCall = {
  table: string;
  values: unknown[] | undefined;
};

const operationLog: string[] = [];
const insertCalls: InsertCall[] = [];
let rowsBySql: Record<string, Record<string, unknown>[]> = {};
const selectSqlByTable = {
  users: "SELECT * FROM users ORDER BY created_at",
  agents: "SELECT * FROM agents ORDER BY created_at",
  cards: "SELECT * FROM cards ORDER BY card_timestamp",
  tree_nodes: "SELECT * FROM tree_nodes ORDER BY created_at",
};

function tableFromInsert(queryText: string): string {
  const match = queryText.match(/INSERT INTO ([a-z_]+)/);
  if (!match) throw new Error(`Unexpected query: ${queryText}`);
  return match[1];
}

function makeFakeDb(txQuery: Queryable["query"] = async () => ({ rows: [], rowCount: 0, command: "", oid: 0, fields: [] })): FakeDb {
  const db = {
    dbType: "postgres",
    transactionCalls: 0,
    async query() {
      return { rows: [], rowCount: 0, command: "", oid: 0, fields: [] };
    },
    async transaction<T>(fn: (client: Queryable) => Promise<T>): Promise<T> {
      db.transactionCalls += 1;
      operationLog.push("pg.begin");
      try {
        const result = await fn({
          async query(sql, values) {
            if (sql === "SET LOCAL TIME ZONE 'UTC'") {
              return { rows: [], rowCount: null, command: "SET", oid: 0, fields: [] };
            }
            return txQuery(sql, values);
          },
        });
        operationLog.push("pg.commit");
        return result;
      } catch (err) {
        operationLog.push("pg.rollback");
        throw err;
      }
    },
    async close() {},
    async runMigrations() {},
  } satisfies FakeDb;
  return db;
}

function makeDeps(db: DatabaseAdapter): ConfigMigrationServiceDeps {
  return {
    db,
    getSqlitePath: () => sqlitePath,
    existsSync: (target) => target === sqlitePath,
    checkpointSqlite: () => ({ busy: 0 }),
    openSqliteReadonly: (filename) => {
      operationLog.push(`sqlite.open:${filename}:readonly`);
      return {
        prepare: (sql) => {
          operationLog.push(`sqlite.prepare:${sql}`);
          return {
            all: () => {
              operationLog.push(`sqlite.all:${sql}`);
              const countMatch = sql.match(/^SELECT COUNT\(\*\) AS count FROM ([a-z_]+)$/i);
              if (countMatch) {
                const table = countMatch[1] as keyof typeof selectSqlByTable;
                return [{ count: rowsBySql[selectSqlByTable[table]]?.length ?? 0 }];
              }
              return rowsBySql[sql] ?? [];
            },
          };
        },
        close: () => {
          operationLog.push("sqlite.close");
        },
      };
    },
    renameSync: (from, to) => {
      operationLog.push(`fs.rename:${from}:${to}`);
    },
  };
}

describe("migrateSqliteToPostgres", () => {
  beforeEach(() => {
    operationLog.length = 0;
    insertCalls.length = 0;
    rowsBySql = {};
  });

  it("copies non-empty SQLite rows into PostgreSQL with parsing, key conversion, and BFS node order", async () => {
    rowsBySql = {
      "SELECT * FROM users ORDER BY created_at": [
        {
          id: "user-1",
          email: "admin@example.test",
          display_name: "Admin",
          role: "admin",
          is_active: 1,
          created_at: "2026-05-24T00:00:00.000Z",
        },
      ],
      "SELECT * FROM agents ORDER BY created_at": [
        {
          id: "agent-row-1",
          agent_id: "agent-1",
          secret_hash: "hash",
          display_name: "Agent One",
          is_active: 1,
          scope: "read",
          created_by: "user-1",
          created_at: "2026-05-24T00:01:00.000Z",
        },
        {
          id: "agent-row-2",
          agent_id: "agent-2",
          secret_hash: "hash-2",
          display_name: "Legacy Agent",
          is_active: 1,
          created_by: "user-1",
          created_at: "2026-05-24T00:01:30.000Z",
        },
      ],
      "SELECT * FROM cards ORDER BY card_timestamp": [
        {
          id: "card-parent",
          card_type: "knowledge",
          title: "Parent",
          content: "body",
          references: '["ref-1","ref-2"]',
          tags: '["tag-a","tag-b"]',
          card_timestamp: "2026-05-24T00:02:00.000Z",
          updated_at: "2026-05-24T00:03:00.000Z",
        },
        {
          id: "card-child",
          card_type: "knowledge",
          title: "Child",
          content: null,
          references: "[]",
          tags: "[]",
          card_timestamp: "2026-05-24T00:04:00.000Z",
          updated_at: "2026-05-24T00:05:00.000Z",
        },
      ],
      "SELECT * FROM tree_nodes ORDER BY created_at": [
        {
          id: "node-child",
          card_id: "card-child",
          parent_node_id: "node-parent",
          position: 20,
          is_symlink: 0,
          created_at: "2026-05-24T00:07:00.000Z",
        },
        {
          id: "node-parent",
          card_id: "card-parent",
          parent_node_id: null,
          position: 10,
          is_symlink: 0,
          created_at: "2026-05-24T00:08:00.000Z",
        },
      ],
    };

    const txQuery: Queryable["query"] = async (queryText, values) => {
      if (queryText.startsWith("SELECT id FROM users")) {
        return { rows: [], rowCount: 0, command: "SELECT", oid: 0, fields: [] };
      }
      insertCalls.push({ table: tableFromInsert(queryText), values });
      return { rows: [], rowCount: 1, command: "INSERT", oid: 0, fields: [] };
    };
    const db = makeFakeDb(txQuery);

    const result = await migrateSqliteToPostgres(makeDeps(db));

    expect(result).toEqual({ ok: true });
    expect(db.transactionCalls).toBe(1);
    expect(insertCalls.map((call) => call.table)).toEqual([
      "users",
      "agents",
      "agents",
      "cards",
      "cards",
      "tree_nodes",
      "tree_nodes",
    ]);
    expect(insertCalls[3].values?.[4]).toEqual(["ref-1", "ref-2"]);
    expect(insertCalls[3].values?.[5]).toEqual(["tag-a", "tag-b"]);
    expect(insertCalls[1].values?.[7]).toBe("read");
    expect(insertCalls[2].values?.[7]).toBe("write");
    expect(insertCalls[5].values?.[0]).toBe("node-parent");
    expect(insertCalls[5].values?.[3]).toBe("0000000010");
    expect(insertCalls[6].values?.[0]).toBe("node-child");
    expect(insertCalls[6].values?.[2]).toBe("node-parent");
    expect(insertCalls[6].values?.[3]).toBe("0000000020");
    expect(operationLog.indexOf("pg.commit")).toBeLessThan(operationLog.indexOf("sqlite.close"));
    expect(operationLog.indexOf("sqlite.close")).toBeLessThan(
      operationLog.indexOf(`fs.rename:${sqlitePath}:${deprecatedPath}`),
    );
    expect(operationLog.indexOf(`fs.rename:${sqlitePath}:${deprecatedPath}`)).toBeLessThan(
      operationLog.indexOf(`sqlite.open:${deprecatedPath}:readonly`),
    );
  });
});
