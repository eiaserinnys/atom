import { cardCheckDays } from "../services/card-freshness.js";
import { startRevisionExpiry } from "../services/history/card-revision-expiry.js";
import { explainDisabledWriteTools } from "./tool-scope.js";
import { createHistoryQueue, historyDays } from "../services/history/writer.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { fileURLToPath } from "url";
import path from "path";
import { registerAllTools } from "./register-tools.js";
import { runMigrations, getDb } from "../db/client.js";
import { loadConfig } from "../config/load-env.js";
import { loadAdapters } from "../unfurl/loader.js";
import { adapterRegistry } from "../unfurl/registry.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
// stdout carries the MCP protocol, so the startup line goes to stderr.
console.error(loadConfig().description);

async function main(): Promise<void> {
  cardCheckDays();
  const db = getDb();
  const migrationsDir = db.dbType === 'sqlite'
    ? path.join(__dirname, "../db/migrations-sqlite")
    : path.join(__dirname, "../db/migrations");
  await runMigrations(migrationsDir);
  await loadAdapters(adapterRegistry);

  const server = new McpServer({
    name: "atom",
    version: "0.1.0",
  });

  const agentId = process.env['MCP_AGENT_ID'] ?? 'stdio-agent';
  registerAllTools(server, { agentId, neighbors: null });
  const days = historyDays();
  const stopExpiry = startRevisionExpiry(db);
  const onError = (error: unknown) => console.error("History write failed:", error);
  const history = days === undefined ? undefined : createHistoryQueue(db, days, onError);
  if (history) explainDisabledWriteTools(server, "write", history);
  server.server.onclose = async () => {
    await Promise.all([stopExpiry(), history?.close().catch(onError)]);
  };

  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
