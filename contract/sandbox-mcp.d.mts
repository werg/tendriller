export declare const SANDBOX_MCP_TOOL_NAMES: ReadonlySet<string>;
export declare function isSandboxMcpTool(name: string): boolean;
export declare function sandboxMcpToolAccess(name: string, params?: Record<string, unknown>): 'read' | 'write';
export declare function dispatchSandboxMcpTool(
  session: unknown,
  name: string,
  params?: Record<string, unknown>,
  options?: { deviceKey?: string | null },
): Promise<Record<string, unknown>>;
