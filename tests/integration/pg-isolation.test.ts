import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { getDb } from "../../src/db/client.js";
import { createIsolatedPostgresTestDb, setupIntegrationTestDb } from "./integration-harness.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const migrations = path.join(root, "src/db/migrations");

setupIntegrationTestDb();

function baseDatabaseUrl(): string {
  const url = process.env["TEST_DATABASE_URL"];
  if (!url) {
    throw new Error("TEST_DATABASE_URL is required for isolation tests");
  }
  return url;
}

function configuredDatabaseName(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  return decodeURIComponent(parsed.pathname.replace(/^\//, ""));
}

async function publicSchemaSnapshot(baseUrl: string): Promise<{ tables: string[]; functions: string[] }> {
  const pool = new pg.Pool({ connectionString: baseUrl });
  try {
    const tables = await pool.query(
      "SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename"
    );
    const functions = await pool.query(
      `SELECT p.proname FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
       WHERE n.nspname = 'public'
       ORDER BY p.proname`
    );
    return {
      tables: tables.rows.map((row) => String(row.tablename)),
      functions: functions.rows.map((row) => String(row.proname)),
    };
  } finally {
    await pool.end();
  }
}

describe("PostgreSQL integration suite isolation", () => {
  it("runs the suite in a temporary database and leaves the configured database untouched", async () => {
    const baseUrl = baseDatabaseUrl();
    const current = await getDb().query("SELECT current_database() AS name");
    expect(current.rows[0].name).not.toBe(configuredDatabaseName(baseUrl));

    expect(await publicSchemaSnapshot(baseUrl)).toEqual({ tables: [], functions: [] });
  });

  it("drops a temporary database after migrations and keeps the configured public schema empty", async () => {
    const baseUrl = baseDatabaseUrl();
    const isolated = await createIsolatedPostgresTestDb(baseUrl);
    try {
      await isolated.db.runMigrations(migrations);
      const current = await isolated.db.query("SELECT current_database() AS name");
      expect(current.rows[0].name).toBe(isolated.name);
    } finally {
      await isolated.cleanup();
    }

    const verifier = new pg.Pool({ connectionString: baseUrl });
    try {
      const remaining = await verifier.query("SELECT datname FROM pg_database WHERE datname = $1", [isolated.name]);
      expect(remaining.rows).toHaveLength(0);
    } finally {
      await verifier.end();
    }

    expect(await publicSchemaSnapshot(baseUrl)).toEqual({ tables: [], functions: [] });
  });
});
