import type { BranchCaller } from "../services/access/branch-access.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { runConfiguredJevEvaluation } from "../services/jev-search/evaluate.js";
import type { ExpansionToolDependencies } from "./tools/expansion_tools.js";
import type { AgentScope } from "../shared/types.js";
import { registerCardTools } from "./tools/card_tools.js";
import { registerTreeTools } from "./tools/tree_tools.js";
import { registerSearchTools } from "./tools/search_tools.js";
import { registerBatchTools } from "./tools/batch_tools.js";
import { registerExpansionTools } from "./tools/expansion_tools.js";

export interface RegisterAllToolsOptions {
  agentId: string;
  caller?: BranchCaller;
  mutationCaller?: BranchCaller;
  scope?: AgentScope;
  neighbors: ExpansionToolDependencies["neighbors"];
}

export function registerAllTools(
  server: McpServer,
  { agentId, scope, neighbors, caller, mutationCaller = caller }: RegisterAllToolsOptions
): void {
  registerCardTools(server, agentId, caller, mutationCaller);
  registerTreeTools(server, scope, caller, mutationCaller);
  registerSearchTools(server, {}, caller);
  registerBatchTools(server, agentId, mutationCaller);
  registerExpansionTools(server, { neighbors, evaluate: (input, signal) => runConfiguredJevEvaluation(input, signal, caller) }, caller);
}
