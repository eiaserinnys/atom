/**
 * Agent key verification cache through the real routes — Postgres.
 *
 * /api/* (card API preHandler) and /mcp share one verifier: bcrypt runs once
 * per key, later requests only re-read the active agents. Rotation and
 * deactivation through /api/config/agents take effect immediately.
 *
 * Requires TEST_DATABASE_URL to point to a test PostgreSQL database.
 */
import Fastify, { type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { jest } from "@jest/globals";

import { getIntegrationTestPool, setupIntegrationTestDb } from "./integration-harness.js";
import { agentKeyVerifier } from "../../src/api/agent-key-auth.js";
import { cardApiRoutes } from "../../src/api/routes/card_api.js";
import { configRoutes } from "../../src/api/routes/config.js";
import { mcpRoutes } from "../../src/api/routes/mcp.js";
import { moveRequestRoutes } from "../../src/api/routes/move-requests.js";
import type { NeighborService } from "../../src/services/embeddings/neighbors.js";
import { insertAgent, type Agent } from "../../src/db/queries/agents.js";

setupIntegrationTestDb();

// Production cost, so the cold/warm latency gap below is the real one.
const BCRYPT_COST = 10;
const SECRET = "agent-key-cache-secret";

let app: FastifyInstance;
let agent: Agent;
let compareSpy: ReturnType<typeof jest.spyOn>;

beforeEach(async () => {
  agentKeyVerifier.clear();
  agent = await insertAgent(getIntegrationTestPool(), {
    agent_id: "cache-test",
    secret_hash: await bcrypt.hash(SECRET, BCRYPT_COST),
  });
  app = Fastify({ logger: false });
  // Stand-in for authMiddleware: config routes only need an admin jwtUser.
  app.addHook("preHandler", async (req) => {
    req.jwtUser = { id: "bypass", email: "bypass@local", name: "Test Admin", role: "admin" };
  });
  await app.register(cardApiRoutes);
  await app.register(moveRequestRoutes);
  await app.register(configRoutes);
  const neighbors: NeighborService = {
    get: async () => ({ statusCode: 503, body: { error: { code: "INDEX_UNAVAILABLE" } } }),
    waitForLoad: async () => undefined,
  };
  await app.register(mcpRoutes, { neighborService: neighbors });
  // /mcp runs over a real socket: the MCP transport drains the raw request
  // stream and, under inject's fake socket, leaves a timer that crashes later.
  await app.listen({ port: 0, host: "127.0.0.1" });
  compareSpy = jest.spyOn(bcrypt, "compare");
});

afterEach(async () => {
  compareSpy.mockRestore();
  await app.close();
});

function getTree(key: string) {
  return app.inject({ method: "GET", url: "/api/tree", headers: { "x-api-key": key } });
}

async function postMcp(key: string | null, method = "initialize"): Promise<{ statusCode: number; body: string }> {
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("server is not listening on TCP");
  const res = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: "POST",
    headers: {
      ...(key ? { "x-api-key": key } : {}),
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method,
      params: method === "initialize" ? {
        protocolVersion: "2025-03-26",
        capabilities: {},
        clientInfo: { name: "cache-test", version: "0" },
      } : {},
    }),
  });
  const body = await res.text();
  return { statusCode: res.status, body };
}

function readRpcBody(body: string): any {
  const dataLine = body.split("\n").find(line => line.startsWith("data: "));
  return JSON.parse(dataLine ? dataLine.slice(6) : body);
}

async function postMcpRpc(key: string, method: string, id: number, params?: Record<string, unknown>) {
  const address = app.server.address();
  if (address === null || typeof address === "string") throw new Error("server is not listening on TCP");
  const res = await fetch(`http://127.0.0.1:${address.port}/mcp`, {
    method: "POST",
    headers: {
      "x-api-key": key,
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-03-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, ...(params ? { params } : {}) }),
  });
  const body = await res.text();
  const eventData = body.split("\n").find((line) => line.startsWith("data:"));
  const payload = eventData ? eventData.slice("data:".length).trim() : body;
  return { statusCode: res.status, response: JSON.parse(payload) as { result?: { tools?: Array<{ name: string }> } } };
}

async function listMcpTools(key: string): Promise<string[]> {
  const initialized = await postMcpRpc(key, "initialize", 1, {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "scope-test", version: "0" },
  });
  expect(initialized.statusCode).toBe(200);
  const listed = await postMcpRpc(key, "tools/list", 2);
  expect(listed.statusCode).toBe(200);
  return (listed.response.result?.tools ?? []).map((tool) => tool.name);
}

describe("agent key verification cache", () => {
  it("runs bcrypt on the first request only", async () => {
    expect((await getTree(SECRET)).statusCode).toBe(200);
    expect(compareSpy).toHaveBeenCalledTimes(1);

    compareSpy.mockClear();
    expect((await getTree(SECRET)).statusCode).toBe(200);
    expect(compareSpy).toHaveBeenCalledTimes(0);
  });

  it("shares the verified key with the MCP endpoint", async () => {
    expect((await postMcp(SECRET)).statusCode).toBe(200);
    expect(compareSpy).toHaveBeenCalledTimes(1);

    compareSpy.mockClear();
    expect((await getTree(SECRET)).statusCode).toBe(200);
    expect((await postMcp(SECRET)).statusCode).toBe(200);
    expect(compareSpy).toHaveBeenCalledTimes(0);
  });

  it("lists all 17 MCP tools through the HTTP transport and rejects a missing key", async () => {
    const response = await postMcp(SECRET, "tools/list");
    expect(response.statusCode).toBe(200);
    const tools = readRpcBody(response.body).result.tools as Array<{ name: string }>;
    expect(tools).toHaveLength(20);
    expect(tools.map(tool => tool.name)).toEqual(expect.arrayContaining(["get_card_neighbors", "evaluate_cards", "request_node_move"]));
    expect((await postMcp(null, "tools/list")).statusCode).toBe(401);
  });

  it("rejects a wrong key every time and never caches it", async () => {
    expect((await getTree("wrong-secret")).statusCode).toBe(401);
    expect((await postMcp("wrong-secret")).statusCode).toBe(401);
    expect(compareSpy).toHaveBeenCalledTimes(2);

    compareSpy.mockClear();
    expect((await getTree("wrong-secret")).statusCode).toBe(401);
    expect(compareSpy).toHaveBeenCalledTimes(1);
  });

  it("rejects the old key after reissue and accepts the new one", async () => {
    expect((await getTree(SECRET)).statusCode).toBe(200);

    const clearSpy = jest.spyOn(agentKeyVerifier, "clear");
    const reissue = await app.inject({
      method: "POST",
      url: `/api/config/agents/${agent.id}/reissue`,
    });
    expect(reissue.statusCode).toBe(200);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    clearSpy.mockRestore();
    const newSecret = reissue.json<{ secret: string }>().secret;

    expect((await getTree(SECRET)).statusCode).toBe(401);
    expect((await postMcp(SECRET)).statusCode).toBe(401);
    expect((await getTree(newSecret)).statusCode).toBe(200);

    compareSpy.mockClear();
    expect((await getTree(newSecret)).statusCode).toBe(200);
    expect(compareSpy).toHaveBeenCalledTimes(0);
  });

  it("rejects a cached key once the agent is deactivated", async () => {
    expect((await getTree(SECRET)).statusCode).toBe(200);

    const clearSpy = jest.spyOn(agentKeyVerifier, "clear");
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/config/agents/${agent.id}`,
      payload: { is_active: false },
    });
    expect(patch.statusCode).toBe(200);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    clearSpy.mockRestore();

    expect((await getTree(SECRET)).statusCode).toBe(401);
    expect((await postMcp(SECRET)).statusCode).toBe(401);
  });

  it("rejects a cached key deactivated behind the API's back (DB cross-check)", async () => {
    expect((await getTree(SECRET)).statusCode).toBe(200);
    await getIntegrationTestPool().query(`UPDATE agents SET is_active = false WHERE id = $1`, [agent.id]);
    expect((await getTree(SECRET)).statusCode).toBe(401);
  });

  it("clears the cache when an agent is created", async () => {
    const clearSpy = jest.spyOn(agentKeyVerifier, "clear");
    const created = await app.inject({
      method: "POST",
      url: "/api/config/agents",
      payload: { agent_id: "cache-test-2" },
    });
    expect(created.statusCode).toBe(201);
    expect(clearSpy).toHaveBeenCalledTimes(1);
    clearSpy.mockRestore();
    expect((await getTree(created.json<{ secret: string }>().secret)).statusCode).toBe(200);
  });

  it("limits tree writes for read keys across MCP and REST", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/config/agents",
      payload: { agent_id: "read-only-agent", scope: "read" },
    });
    expect(created.statusCode).toBe(201);
    expect(created.json<{ scope: string }>().scope).toBe("read");
    const { id, secret: readSecret } = created.json<{ id: string; secret: string }>();

    const tools = await listMcpTools(readSecret);
    expect(tools.sort()).toEqual([
      "compile_subtree",
      "evaluate_cards",
      "get_backlinks",
      "get_card",
      "get_card_neighbors",
      "get_node",
      "get_tree",
      "list_cards_to_check",
      "list_children",
      "request_node_move",
      "search_cards",
    ]);

    const create = await app.inject({
      method: "POST",
      url: "/api/cards",
      headers: { "x-api-key": readSecret },
      payload: { card_type: "knowledge", title: "Read key cannot create" },
    });
    expect(create.statusCode).toBe(403);
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/cards/${agent.id}`,
      headers: { "x-api-key": readSecret },
      payload: { title: "Read key cannot update" },
    });
    expect(patch.statusCode).toBe(403);
    expect((await app.inject({
      method: "GET",
      url: "/api/tree",
      headers: { "x-api-key": readSecret },
    })).statusCode).toBe(200);

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/config/agents/${id}`,
      payload: { scope: "write" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json<{ scope: string }>().scope).toBe("write");
    expect((await app.inject({
      method: "POST",
      url: "/api/cards",
      headers: { "x-api-key": readSecret },
      payload: { card_type: "knowledge", title: "Read key is now write" },
    })).statusCode).toBe(201);
  });

  it("lets a creator request moves over REST and MCP after its key becomes read-scoped", async () => {
    const headers = { "x-api-key": SECRET };
    const create = async (title: string) => {
      const response = await app.inject({
        method: "POST", url: "/api/cards", headers, payload: { card_type: "knowledge", title },
      });
      expect(response.statusCode).toBe(201);
      return response.json<{ id: string; node_id: string }>();
    };
    const restCard = await create("REST request source");
    const mcpCard = await create("MCP request source");
    const foreignCard = await create("Foreign source");
    const destination = await create("Visible destination");
    const hidden = await create("Hidden destination");

    const db = getIntegrationTestPool();
    await db.query("UPDATE agents SET access_scope = 'branches' WHERE id = $1", [agent.id]);
    await db.query("UPDATE cards SET created_by_key_id = NULL WHERE id = $1", [foreignCard.id]);
    for (const node of [restCard, mcpCard, foreignCard, destination]) {
      await db.query(
        "INSERT INTO branch_grants (id, node_id, key_id, level) VALUES ($1, $2, $3, 'read')",
        [randomUUID(), node.node_id, agent.id],
      );
    }
    const updated = await app.inject({
      method: "PATCH", url: `/api/config/agents/${agent.id}`,
      payload: { scope: "read" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({ scope: "read" });

    const params = (source: typeof restCard, dest = destination) => ({
      node_id: source.node_id, destination_node_id: dest.node_id,
    });
    const rest = (payload: object) => app.inject({
      method: "POST", url: "/api/tree/move-requests", headers, payload,
    });
    const call = async (name: string, args: object) => {
      const rpc = await postMcpRpc(SECRET, "tools/call", 3, { name, arguments: args });
      expect(rpc.statusCode).toBe(200);
      return rpc.response.result as unknown as { isError?: boolean; content: Array<{ text: string }> };
    };

    expect((await rest(params(foreignCard))).statusCode).toBe(403);
    expect((await rest(params(restCard, hidden))).statusCode).toBe(404);
    expect(await call("request_node_move", params(foreignCard))).toMatchObject({ isError: true });
    expect(await call("request_node_move", params(mcpCard, hidden))).toMatchObject({ isError: true });

    const requested = await rest(params(restCard));
    expect(requested.statusCode).toBe(200);
    expect(requested.json()).toMatchObject({ ...params(restCard), status: "pending" });
    const result = await call("request_node_move", params(mcpCard));
    expect(result.isError).not.toBe(true);
    expect(JSON.parse(result.content[0].text)).toMatchObject({ ...params(mcpCard), status: "pending" });

    expect((await call("move_node", { node_id: mcpCard.node_id, parent_node_id: destination.node_id })).content[0].text)
      .toMatch(/read scope/);
    expect((await app.inject({
      method: "POST", url: `/move-requests/${requested.json().id}/approve`, headers,
    })).statusCode).toBe(403);
    expect((await db.query("SELECT parent_node_id FROM tree_nodes WHERE id IN ($1, $2)", [restCard.node_id, mcpCard.node_id])).rows)
      .toEqual([{ parent_node_id: null }, { parent_node_id: null }]);
  });

  it("keeps write keys registered for every current MCP tool", async () => {
    const tools = await listMcpTools(SECRET);
    expect(tools.sort()).toEqual([
      "batch_op",
      "check_card",
      "compile_subtree",
      "create_card",
      "create_symlink",
      "delete_card",
      "delete_node",
      "evaluate_cards",
      "get_backlinks",
      "get_card",
      "get_card_neighbors",
      "get_node",
      "get_tree",
      "list_cards_to_check",
      "list_children",
      "move_node",
      "request_node_move",
      "search_cards",
      "update_card",
      "update_node",
    ]);
  });

  it("keeps warm-key latency under 20ms at p50", async () => {
    const t0 = performance.now();
    expect((await getTree(SECRET)).statusCode).toBe(200);
    const cold = performance.now() - t0;

    const samples: number[] = [];
    for (let i = 0; i < 30; i++) {
      const start = performance.now();
      expect((await getTree(SECRET)).statusCode).toBe(200);
      samples.push(performance.now() - start);
    }
    samples.sort((a, b) => a - b);
    const p50 = samples[Math.floor(samples.length / 2)]!;
    if (process.env["AGENT_KEY_CACHE_TIMING"]) {
      console.log(`agent key cache: cold=${cold.toFixed(1)}ms warm p50=${p50.toFixed(2)}ms max=${samples.at(-1)!.toFixed(2)}ms`);
    }
    expect(p50).toBeLessThan(20);
  });
});
