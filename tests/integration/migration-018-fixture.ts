import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { DatabaseAdapter } from "../../src/db/adapter.js";
import { PostgresAdapter } from "../../src/db/adapters/postgres.js";
import { SqliteAdapter } from "../../src/db/adapters/sqlite.js";
import { assertSafeTestDatabaseUrl } from "./integration-harness.js";

const root = fileURLToPath(new URL("../../src/db/", import.meta.url));

export async function withMigration017(
  backend: "postgres" | "sqlite",
  test: (db: DatabaseAdapter, upgrade: () => Promise<void>) => Promise<void>,
  firstUpgrade = "018",
) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atom-migration-017-"));
  const migrations = path.join(root, backend === "postgres" ? "migrations" : "migrations-sqlite");
  let db: DatabaseAdapter | undefined;
  let controller: PostgresAdapter | undefined;
  let createdDatabase: string | undefined;
  try {
    for (const file of fs.readdirSync(migrations).filter((name) => /^\d{3}_.+\.sql$/.test(name) && name < firstUpgrade)) {
      fs.copyFileSync(path.join(migrations, file), path.join(dir, file));
    }

    if (backend === "postgres") {
      const url = process.env["TEST_DATABASE_URL"];
      if (!url) throw new Error("TEST_DATABASE_URL is required");
      assertSafeTestDatabaseUrl(url);
      // Prior migrations inspect database-wide trigger names. Use a fresh
      // database so the full integration suite can run in either order.
      const name = "atom_test_017_" + randomUUID().replaceAll("-", "");
      controller = new PostgresAdapter(url);
      await controller.query(`CREATE DATABASE ${name}`);
      createdDatabase = name;
      const isolated = new URL(url);
      isolated.pathname = "/" + name;
      db = new PostgresAdapter(isolated.toString());
    } else {
      db = new SqliteAdapter(":memory:");
    }

    const database = db;
    await database.runMigrations(dir);
    await test(database, () => database.runMigrations(migrations));
  } finally {
    await db?.close();
    try {
      if (createdDatabase) await controller?.query(`DROP DATABASE ${createdDatabase}`);
    } finally {
      await controller?.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
