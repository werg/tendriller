export interface DevBoxMcpToolSpec {
  readonly name: string;
  readonly description: string;
  readonly scope: 'applications:read' | 'applications:write';
  readonly readOnly: boolean;
  readonly properties: Record<string, Record<string, unknown>>;
  readonly required: readonly string[];
}
export declare const SANDBOX_MCP_TOOL_NAMES: ReadonlySet<string>;
export declare const DEVBOX_MCP_TOOL_SPECS: readonly DevBoxMcpToolSpec[];
export declare function isSandboxMcpTool(name: string): boolean;
export declare function sandboxMcpToolAccess(name: string, params?: Record<string, unknown>): 'read' | 'write';
export declare function dispatchSandboxMcpTool(
  session: unknown,
  name: string,
  params?: Record<string, unknown>,
  options?: { deviceKey?: string | null },
): Promise<Record<string, unknown>>;
