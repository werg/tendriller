/**
 * Unified `chronolog-tool/v1` auto-discovery and branch-preview invocation for humans and agents.
 * Re-exported from `contract/sandbox-tools.mjs` so browser, Node, local MCP, and hosted Cloud MCP
 * share one implementation.
 */
export {
  CHRONOLOG_TOOL_FORMAT,
  discoverLogTools,
  invokeLogTool,
} from '../contract/sandbox-tools.mjs';
