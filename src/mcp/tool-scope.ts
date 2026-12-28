import { isUuid } from "../shared/uuid.js";
import type { createHistoryQueue } from "../services/history/writer.js";
import type { BranchCaller } from "../services/access/branch-access.js";
import type { McpServer, RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { AgentScope } from "../shared/types.js";

export const READ_ONLY_MCP_TOOLS = [
  "get_card",
  "list_cards_to_check",
  "get_backlinks",
  "get_node",
  "list_children",
  "get_tree",
  "compile_subtree",
  "search_cards",
  "get_card_neighbors",
  "evaluate_cards",
] as const;

export const WRITE_MCP_TOOLS = [
  "create_card",
  "update_card",
  "check_card",
  "delete_card",
  "create_symlink",
  "move_node",
  "update_node",
  "delete_node",
  "batch_op",
] as const;

const READ_ONLY_TOOL_NAMES = new Set<string>(READ_ONLY_MCP_TOOLS);
// Requests can be submitted by eligible creators at either scope. Only approval moves the node.
const TOOLS_AVAILABLE_AT_EITHER_SCOPE = new Set<string>([...READ_ONLY_MCP_TOOLS, "request_node_move"]);
const WRITE_TOOL_NAMES = new Set<string>(WRITE_MCP_TOOLS);

export function createScopedMcpServer(
  server: McpServer,
  scope: AgentScope,
  alwaysLoad: ReadonlySet<string> = new Set()
): McpServer {
  const registerTool = server.tool.bind(server) as unknown as (name: string, ...args: unknown[]) => RegisteredTool;
  return new Proxy(server, {
    get(target, property, receiver) {
      if (property !== "tool") return Reflect.get(target, property, receiver);
      return (name: string, ...args: unknown[]) => {
        if (!TOOLS_AVAILABLE_AT_EITHER_SCOPE.has(name) && !WRITE_TOOL_NAMES.has(name)) {
          throw new Error(`MCP tool is missing a scope classification: ${name}`);
        }
        if (scope === "read" && WRITE_TOOL_NAMES.has(name)) return undefined;
        const registered = registerTool(name, ...args);
        if (alwaysLoad.has(name)) {
          registered.update({ _meta: { ...registered._meta, "anthropic/alwaysLoad": true } });
        }
        return registered;
      };
    },
  });
}

type ToolCallHandler = (request: { params: { name: string; arguments?: Record<string, unknown> } }, extra: unknown) => Promise<unknown>;

export function writeToolDisabledMessage(toolName: string): string {
  return `This API key has read scope, so write tools are disabled (${toolName}). Use an API key with write scope.`;
}

/**
 * A read key's tools/list leaves out the write tools. Calling one by name would then read
 * as "Tool x not found", so answer it with the real reason. Other names are left to the SDK.
 * Call after the tools are registered.
 */
export function explainDisabledWriteTools(
  server: McpServer,
  scope: AgentScope,
  history?: ReturnType<typeof createHistoryQueue>,
  caller?: BranchCaller,
): void {
  if (scope !== "read" && !history) return;
  const handlers = (server.server as unknown as { _requestHandlers: Map<string, ToolCallHandler> })._requestHandlers;
  const sdkHandler = handlers.get(CallToolRequestSchema.shape.method.value);
  if (!sdkHandler) throw new Error("MCP tools/call handler is not registered; register the tools first");
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
    const { name, arguments: args } = request.params;
    const disabled = scope === "read" && WRITE_TOOL_NAMES.has(name);
    const result = disabled
      ? { isError: true, content: [{ type: "text" as const, text: writeToolDisabledMessage(name) }] }
      : await sdkHandler(request, extra) as { isError?: boolean; content?: Array<{ text?: string }> };
    if (history && (TOOLS_AVAILABLE_AT_EITHER_SCOPE.has(name) || WRITE_TOOL_NAMES.has(name))) {
      const node = args?.node_id ?? args?.root_node_id ?? args?.parent_node_id;
      const nodeId = isUuid(node) ? node : undefined;
      const refused = disabled || (result.isError && result.content?.some(item =>
        /forbidden|permission denied|access denied|write access/i.test(item.text ?? "") ||
        (caller?.accessScope === "branches" && /not found/i.test(item.text ?? ""))));
      if (refused || (READ_ONLY_TOOL_NAMES.has(name) && !result.isError)) {
        history.enqueue({ caller, nodeId, action: name,
          cardId: isUuid(args?.card_id) ? args.card_id : undefined,
          kind: refused ? "refused" : "read", result: refused ? "denied" : "ok" }, args);
      }
    }
    return result as never;
  });
}
