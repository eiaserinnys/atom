import { randomUUID } from "node:crypto";
import path from "path";
import { fileURLToPath } from "url";

import { closeDb, runMigrations, setDb } from "../../src/db/client.js";
import { PostgresAdapter } from "../../src/db/adapters/postgres.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../../src/db/migrations");

let pool: PostgresAdapter | null = null;

export function getIntegrationTestPool(): PostgresAdapter {
  if (!pool) {
    throw new Error("Integration test pool was not initialized");
  }

  return pool;
}

export function assertSafeTestDatabaseUrl(databaseUrl: string): void {
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(databaseUrl);
  } catch {
    throw new Error(
      "TEST_DATABASE_URL is invalid (database: unavailable, host: unavailable)"
    );
  }

  const host = parsedUrl.host || "unavailable";
  const encodedDatabaseName = parsedUrl.pathname.startsWith("/")
    ? parsedUrl.pathname.slice(1)
    : parsedUrl.pathname;
  let databaseName: string;
  try {
    databaseName = decodeURIComponent(encodedDatabaseName);
  } catch {
    throw new Error(
      `TEST_DATABASE_URL has an invalid database name (database: "${encodedDatabaseName || "(empty)"}", host: "${host}")`
    );
  }

  if (!databaseName) {
    throw new Error(
      `TEST_DATABASE_URL must include a database name (database: "(empty)", host: "${host}")`
    );
  }

  if (!databaseName.toLowerCase().includes("test")) {
    throw new Error(
      `TEST_DATABASE_URL must target a test database (database: "${databaseName}", host: "${host}")`
    );
  }
}

export interface IsolatedPostgresTestDb {
  name: string;
  url: string;
  db: PostgresAdapter;
  cleanup(): Promise<void>;
}

async function dropTestDatabase(controller: PostgresAdapter, name: string): Promise<void> {
  try {
    await controller.query(`DROP DATABASE IF EXISTS "${name}"`);
  } catch {
    await controller.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
  }
}

export async function createIsolatedPostgresTestDb(
  baseUrl?: string
): Promise<IsolatedPostgresTestDb> {
  const databaseUrl = baseUrl ?? process.env["TEST_DATABASE_URL"];
  if (!databaseUrl) {
    throw new Error(
      "TEST_DATABASE_URL is required for integration tests.\n" +
        "Set it to an empty PostgreSQL test database, e.g. postgresql://postgres:test@127.0.0.1:5433/atom_test"
    );
  }

  assertSafeTestDatabaseUrl(databaseUrl);

  const name = "atom_test_" + randomUUID().replaceAll("-", "");
  const controller = new PostgresAdapter(databaseUrl);
  let created = false;
  try {
    await controller.query(`CREATE DATABASE "${name}"`);
    created = true;
    const isolatedUrl = new URL(databaseUrl);
    isolatedUrl.pathname = "/" + name;
    const url = isolatedUrl.toString();
    const adapter = new PostgresAdapter(url);
    let closed = false;
    const closeAdapter = adapter.close.bind(adapter);
    adapter.close = async () => {
      if (closed) return;
      closed = true;
      await closeAdapter();
    };

    let cleanupPromise: Promise<void> | null = null;
    const cleanup = (): Promise<void> => {
      if (!cleanupPromise) {
        cleanupPromise = (async () => {
          try {
            await adapter.close();
          } finally {
            try {
              await dropTestDatabase(controller, name);
            } finally {
              await controller.close();
            }
          }
        })();
      }
      return cleanupPromise;
    };

    return { name, url, db: adapter, cleanup };
  } catch (error) {
    if (created) {
      await dropTestDatabase(controller, name).catch(() => undefined);
    }
    await controller.close().catch(() => undefined);
    throw error;
  }
}

export function setupIntegrationTestDb(): void {
  let isolated: IsolatedPostgresTestDb | null = null;

  beforeAll(async () => {
    try {
      isolated = await createIsolatedPostgresTestDb();
      pool = isolated.db;
      setDb(pool);
      await runMigrations(MIGRATIONS_DIR);
    } catch (error) {
      if (pool) {
        await closeDb().catch(() => undefined);
        pool = null;
      }
      if (isolated) {
        await isolated.cleanup().catch(() => undefined);
        isolated = null;
      }
      throw error;
    }
  }, 30000);

  afterEach(async () => {
    if (!pool) {
      throw new Error("Integration test pool was not initialized");
    }

    await pool.query("DELETE FROM tree_nodes");
    await pool.query("DELETE FROM cards");
    await pool.query("DELETE FROM agents");
    await pool.query("DELETE FROM users");
  });

  afterAll(async () => {
    await closeDb();
    if (isolated) {
      await isolated.cleanup();
      isolated = null;
    }
    pool = null;
  }, 10000);
}
