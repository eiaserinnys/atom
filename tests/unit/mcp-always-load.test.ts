import Fastify, { type FastifyInstance } from "fastify";

import { mcpRoutes } from "../../src/api/routes/mcp.js";
import type { SqliteAdapter } from "../../src/db/adapters/sqlite.js";
import { openMemoryDb, READ_HEADERS, WRITE_HEADERS } from "./sqlite-app-harness.js";

let db: SqliteAdapter;
let app: FastifyInstance;

beforeAll(async () => {
  db = await openMemoryDb();
  app = Fastify({ logger: false });
  await app.register(mcpRoutes, {
    neighborService: {
      get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
      waitForLoad: async () => undefined,
    },
  });
  // The MCP transport reads the raw request stream, so it needs a real socket.
  await app.listen({ port: 0, host: "127.0.0.1" });
});

afterAll(async () => {
  await app.close();
  await db.close();
});

interface ListedTool {
  name: string;
  _meta?: Record<string, unknown>;
}

async function listTools(headers: Record<string, string>): Promise<ListedTool[]> {
  const address = app.server.address();
  if (!address || typeof address === "string") throw new Error("server is not listening");
  const response = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  });
  expect(response.status).toBe(200);
  const body = await response.text();
  const data = body.split("\n").find((line) => line.startsWith("data:"));
  const rpc = JSON.parse(data ? data.slice(5).trim() : body);
  expect(rpc.error).toBeUndefined();
  return rpc.result.tools;
}

const alwaysLoaded = (tools: ListedTool[]) =>
  tools.filter((tool) => tool._meta?.["anthropic/alwaysLoad"] === true).map((tool) => tool.name);

it("marks only the tools named in the header", async () => {
  const tools = await listTools({ ...WRITE_HEADERS, "x-mcp-always-load": "compile_subtree" });

  expect(tools.length).toBeGreaterThan(1);
  expect(alwaysLoaded(tools)).toEqual(["compile_subtree"]);
});

it("marks no tool without the header", async () => {
  const tools = await listTools(WRITE_HEADERS);

  expect(tools.length).toBeGreaterThan(1);
  expect(alwaysLoaded(tools)).toEqual([]);
});

it("does not expose a write tool to a read key that names it", async () => {
  const tools = await listTools({ ...READ_HEADERS, "x-mcp-always-load": "create_card,compile_subtree" });

  expect(tools.map((tool) => tool.name)).not.toContain("create_card");
  expect(alwaysLoaded(tools)).toEqual(["compile_subtree"]);
});
