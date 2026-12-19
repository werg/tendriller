/**
 * Unified `chronolog-tool/v1` auto-discovery and branch-preview invocation for humans and agents.
 * Re-exported from `contract/sandbox-tools.mjs` so browser, Node, local MCP, and hosted Cloud MCP
 * share one implementation.
 */
export {
  CHRONOLOG_TOOL_FORMAT,
  desktopDrawExcalidraw,
  desktopNotebookRun,
  desktopOpenApp,
  desktopSnapshot,
  discoverLogTools,
  editVfsFile,
  execOsSandbox,
  extractCodeSymbols,
  forkAndTestSandbox,
  invokeLogTool,
  notebookSandboxOp,
  pageEnvApply,
  pageFsOp,
  pagePackageInstall,
  searchSandboxCode,
} from '../contract/sandbox-tools.mjs';
