import path from "path";
import { fileURLToPath } from "url";
import { setDb, closeDb, runMigrations } from "../../src/db/client.js";
import { executeBatchOp } from "../../src/services/batch.service.js";
import { createIsolatedPostgresTestDb } from "./integration-harness.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../../src/db/migrations");

export function setupRelativePositionIntegrationTest() {
  let pool = null;
  let isolated = null;

  const getDb = () => {
    if (!pool) {
      throw new Error("Postgres test pool has not been initialized");
    }
    return pool;
  };

  beforeAll(async () => {
    isolated = await createIsolatedPostgresTestDb();
    pool = isolated.db;
    setDb(pool);
    await runMigrations(MIGRATIONS_DIR);
  }, 30000);

  afterAll(async () => {
    await closeDb();
    if (isolated) {
      await isolated.cleanup();
      isolated = null;
    }
  }, 10000);

  afterEach(async () => {
    await getDb().query("DELETE FROM tree_nodes");
    await getDb().query("DELETE FROM cards");
  });

  return getDb;
}

export async function createParentWithChildren(childCount, spacing = 100) {
  const creates = [
    { temp_id: "parent", card_type: "structure", title: "Parent" },
    ...Array.from({ length: childCount }, (_, i) => ({
      temp_id: `c${i}`,
      card_type: "knowledge",
      title: `Child ${i}`,
      parent_temp_id: "parent",
      position: (i + 1) * spacing,
    })),
  ];
  const result = await executeBatchOp({ creates });
  const parentNodeId = result.created.find((c) => c.temp_id === "parent").node_id;
  const childNodeIds = Array.from({ length: childCount }, (_, i) =>
    result.created.find((c) => c.temp_id === `c${i}`).node_id
  );
  return { parentNodeId, childNodeIds };
}
