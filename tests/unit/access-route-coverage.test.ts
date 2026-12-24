import cors from "@fastify/cors";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import Fastify from "fastify";
import { registerRoutes } from "../../src/api/register-routes.js";
import { createOpenAIConfigRoutes } from "../../src/api/routes/openai-config.js";
import { SqliteAdapter } from "../../src/db/adapters/sqlite.js";
import { createEmbeddingSync } from "../../src/services/embeddings/sync.js";
import { FlatEmbeddingIndex } from "../../src/services/embeddings/flat-index.js";
import { createPageAccessCorsOptions } from "../../src/api/page_access.js";
import { registerAllTools } from "../../src/mcp/register-tools.js";
import { createScopedMcpServer } from "../../src/mcp/tool-scope.js";

function server() {
  const app = Fastify();
  const db = new SqliteAdapter(":memory:");
  app.addHook("onClose", () => db.close());
  app.register(cors, createPageAccessCorsOptions(undefined));
  registerRoutes(app, {
    neighborService: {
      get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
      waitForLoad: async () => undefined,
    },
    queryNeighbors: { expand: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }) },
    openAI: createOpenAIConfigRoutes({ db, sync: createEmbeddingSync({ db, index: new FlatEmbeddingIndex() }) }),
    dashboardDir: "dashboard",
  });
  return app;
}

test("every registered REST route has a declared access rule", async () => {
  const app = server();
  try {
    await expect(app.ready()).resolves.toBe(app);
  } finally {
    await app.close();
  }
});

test("rejects a newly registered REST route without a rule", async () => {
  const app = server();
  try {
    expect(() => app.post("/tree/undeclared-write", async () => null))
      .toThrow("REST route is missing an access rule: POST /tree/undeclared-write");
  } finally {
    await app.close().catch(() => undefined);
  }
});

test("every registered MCP tool has a declared rule and an unknown tool fails", async () => {
  const raw = new McpServer({ name: "atom-test", version: "0.0.0" });
  try {
    const scoped = createScopedMcpServer(raw, "write");
    expect(() => registerAllTools(scoped, { agentId: "test", neighbors: null })).not.toThrow();
    expect(() => scoped.tool("unclassified_write", async () => ({ content: [] })))
      .toThrow("MCP tool is missing a scope classification: unclassified_write");
  } finally {
    await raw.close();
  }
});
