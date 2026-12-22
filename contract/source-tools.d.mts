/** A `createSourceRepo(session)` repository (`@tendriller/core/source`). */
export type SourceRepoLike = object;

export interface SourceToolContext {
  readonly author?: { readonly name: string; readonly email: string; readonly timestampSec: number; readonly tzOffset: string };
  /** Load a changed reducer module in a sandbox; throws when it does not load. */
  readonly dryRunReducer?: (path: string, source: string) => Promise<void>;
  /** How the upstream tools reach other pages (default: this runtime's `fetch`). */
  readonly upstreams?: import('./source-upstreams.mjs').UpstreamContext;
}
export interface SourceTool {
  readonly name: string;
  readonly scope: 'read' | 'write';
  readonly description: string;
  readonly inputSchema: { readonly type: 'object'; readonly properties: Readonly<Record<string, unknown>>; readonly required?: readonly string[]; readonly additionalProperties: false };
  run(repo: SourceRepoLike, args: Record<string, unknown>, context?: SourceToolContext): Promise<unknown>;
}
export declare const SOURCE_TOOLS: readonly SourceTool[];
export declare const SOURCE_TOOL_NAMES: readonly string[];
export declare function sourceTool(name: string): SourceTool | null;
export declare function sourceToolDescriptors(selector: Readonly<Record<string, unknown>>, required?: readonly string[]): readonly { readonly name: string; readonly description: string; readonly inputSchema: SourceTool['inputSchema'] }[];
export declare function runSourceTool(name: string, repo: SourceRepoLike, args: Record<string, unknown>, context?: SourceToolContext): Promise<unknown>;
export declare function checkReducerModule(options: { readonly specifier: string; readonly source: string; readonly exportName?: string; readonly sandbox?: import('@chronolog/peer-session/log-service').QuickJsSandbox }):
  Promise<{ readonly ok: true } | { readonly ok: false; readonly code: string; readonly error: string }>;
