import { startRevisionExpiry } from "../services/history/card-revision-expiry.js";
import { rejectAdminKeyOutsideApi } from "./admin-key-auth.js";
import { registerHistory } from "./history.js";
import { registerRoutes } from "./register-routes.js";
import Fastify from "fastify";
import { fileURLToPath } from "url";
import path from "path";
import { createQueryNeighborService } from "../services/embeddings/query-neighbors.js";
import cookie from "@fastify/cookie";
import cors from "@fastify/cors";
import { createPageAccessCorsOptions } from "./page_access.js";
import { runMigrations, getDb, closeDb } from "../db/client.js";
import { loadConfig } from "../config/load-env.js";
import { loadAdapters } from "../unfurl/loader.js";
import { adapterRegistry } from "../unfurl/registry.js";
import { ensurePasswordAdminUser } from "../db/queries/users.js";
import { seedAllowedAdmin } from "../db/seed-admin.js";
import { FlatEmbeddingIndex } from "../services/embeddings/flat-index.js";
import { createEmbeddingSync } from "../services/embeddings/sync.js";
import { createNeighborService } from "../services/embeddings/neighbors.js";
import { createOpenAIConfigRoutes } from "./routes/openai-config.js";
import { inspectStartupConfig } from "./startup-config.js";
import { isAuthBypassEnabled, passwordLoginEnabled } from "./auth-mode.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const loadedConfig = loadConfig();
console.log(loadedConfig.description);

const startupConfig = inspectStartupConfig(process.env, loadedConfig);
if (startupConfig.errors.length > 0) {
  console.error(startupConfig.errors.join("\n"));
  process.exit(1);
}

const db = getDb();
const embeddingIndex = new FlatEmbeddingIndex();
const embeddingSync = createEmbeddingSync({ db, index: embeddingIndex });
const neighborService = createNeighborService(db, embeddingIndex);

const app = Fastify({ logger: true });

const frontendUrl = process.env["FRONTEND_URL"];
app.addHook("onRequest", rejectAdminKeyOutsideApi);
app.register(cors, createPageAccessCorsOptions(frontendUrl));
app.register(cookie);

const history = registerHistory(app, db);
registerRoutes(app, {
  history,
  neighborService,
  queryNeighbors: createQueryNeighborService({ db, index: embeddingIndex }),
  openAI: createOpenAIConfigRoutes({ db, sync: embeddingSync }),
  dashboardDir: process.env["DASHBOARD_DIR"]?.trim(),
});
let stopExpiry: ReturnType<typeof startRevisionExpiry> | undefined;
app.addHook("onClose", async () => {
  await stopExpiry?.();
  await embeddingSync.stop();
  await neighborService.waitForLoad();
  await closeDb();
});

const port = parseInt(process.env["API_PORT"] ?? "");
if (isNaN(port)) {
  throw new Error("API_PORT environment variable is required");
}

async function seedMigration(): Promise<void> {
  const db = getDb();
  if (passwordLoginEnabled()) await ensurePasswordAdminUser(db);

  await seedAllowedAdmin(db, process.env["ALLOWED_EMAIL"], {
    info: (message) => console.log(message),
    warn: (message) => app.log.warn(message),
  });
}

const start = async (): Promise<void> => {
  if (startupConfig.warning) {
    app.log.warn(startupConfig.warning);
  }

  const db = getDb();
  const migrationsDir = db.dbType === 'sqlite'
    ? path.join(__dirname, "../db/migrations-sqlite")
    : path.join(__dirname, "../db/migrations");
  await runMigrations(migrationsDir);
  await seedMigration();
  await loadAdapters(adapterRegistry);
  await app.listen({ port, host: process.env["API_HOST"]?.trim() || (isAuthBypassEnabled() ? "127.0.0.1" : "0.0.0.0") });
  embeddingSync.start();
  stopExpiry = startRevisionExpiry(db);
};

start().catch((err) => {
  console.error(err);
  process.exit(1);
});
