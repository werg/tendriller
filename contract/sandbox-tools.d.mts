export declare const CHRONOLOG_TOOL_FORMAT = 'chronolog-tool/v1';
export declare const SANDBOX_BUILD_PROTOCOL = 'tendriller-page-build/v3-wasm';
export declare const SOURCE_CHECK_FORMAT = 'tendriller-source-check/v1';
export declare const DEFAULT_SDK_IMPORTMAP_PATH = '/pkg/tendriller-sdk/lib/importmap.json';
export declare function publicationMediaType(path: string): string;
export declare function decodeBase64Bytes(b64: string): Uint8Array;
export declare function encodeBase64Bytes(bytes: Uint8Array): string;
export declare function toVfsPath(osPath: string): string;
export declare function shellQuote(arg: string): string;
export declare function resolveSandboxDomain(session: unknown, explicitDomain?: string | null, topic?: string | null): string;
export declare function isChronologVirtualPath(path: unknown): boolean;
export declare function inferChronologWriteTopics(cmd?: string | null, argv?: readonly unknown[] | null, cwd?: string | null, availableTopics?: readonly string[] | null): string[];
export declare function likelyMutatingShellCommand(cmd?: string | null, argv?: readonly unknown[] | null): boolean;
export declare function discoverLogTools(session: unknown): Promise<any[]>;
export declare function findOsTopic(session: unknown, explicitTopic?: string | null): Promise<string | null>;
export declare function invokeLogTool(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function execOsSandbox(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function editVfsFile(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function pageFsOp(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function extractCodeSymbols(source: string, path?: string): Array<{ name: string; kind: string; line: number; signature: string }>;
export declare function searchSandboxCode(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function forkAndTestSandbox(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function notebookSandboxOp(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function desktopSnapshot(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function desktopOpenApp(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function desktopDrawExcalidraw(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function desktopNotebookRun(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function pageEnvApply(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function pagePackageInstall(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function inspectPageAstOnSandbox(session: unknown, options: { topic?: string; domain?: string; path: string }): Promise<any>;
export declare function runSourceCheck(session: unknown, options?: Record<string, unknown>, hooks?: { prepareEntries?: unknown; dryRunReducer?: ((path: string, source: string) => Promise<void>) | null }): Promise<any>;
export declare function runSandboxPageBuild(
  session: unknown,
  options?: Record<string, unknown>,
  hooks?: {
    prepareEntries: (entries: Array<{ path: string; bytes: Uint8Array; type: string }>) => Promise<{
      files: Array<{ path: string; hash: string; size: number; type: string }>;
      assets: Array<{ hash: string; bytes: string }>;
      treeRoot: string;
      tree: { readonly bytes: Uint8Array; readonly links: readonly string[] };
      blobs: Uint8Array[];
    }>;
    persistCas?: ((pub: any) => Promise<void>) | null;
    readBranchRefs?: ((target: any, wanted?: { blobHashes?: string[]; treeRefs?: any[] }) => Promise<any>) | null;
  },
): Promise<any>;
export declare function execOsCmd(target: any, options: { topic?: string; domain?: string; drive?: string; cmd?: string; argv?: readonly unknown[]; isBranch?: boolean; applyDrive?: boolean }): Promise<any>;
export declare function createIncrementalHmrSession(session: any, options?: { topic?: string; domain?: string | null; drive?: string; pageDir?: string; outDir?: string; importmapPath?: string; minify?: boolean }, callbacks?: any): any;
