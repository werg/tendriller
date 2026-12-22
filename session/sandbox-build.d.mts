export declare const DEFAULT_SDK_IMPORTMAP_PATH: string;
export declare const SANDBOX_BUILD_PROTOCOL: string;
export declare const STANDARD_SANDBOX_TOOLS: readonly Readonly<{ name: string; description: string; replace?: boolean }>[];
export declare const STANDARD_SANDBOX_SPEC: Readonly<Record<string, unknown>>;

export declare function defaultRuntimeImportmap(options?: {
  baseUrl?: string;
  extraImports?: Record<string, string>;
  integrity?: Record<string, string> | null;
  sdkTreeRoot?: string | null;
}): {
  imports: Record<string, string>;
  integrity?: Record<string, string>;
  sdkTreeRoot?: string;
};

export declare function generateEncryptedPublicShell(options?: {
  configuration?: Record<string, unknown>;
  baseUrl?: string;
  publicBranding?: boolean | Record<string, unknown>;
  paranoid?: boolean;
  extraImports?: Record<string, string>;
  publicAssets?: Array<{ path: string; bytes: Uint8Array }>;
}): Map<string, Uint8Array>;

export declare function packageEncryptedSandboxBuild(built: Record<string, unknown>, options?: {
  configuration?: Record<string, unknown>;
  params?: Record<string, unknown>;
  pageName?: string;
  publication?: Record<string, unknown>;
  paranoid?: boolean;
  baseUrl?: string;
  sourceDerivation?: string | null;
  rawHtml?: string | null;
  entry?: string;
  extraEncryptedFiles?: Array<{ path: string; bytes: Uint8Array; type?: string }>;
  externalBlobs?: Array<{ path: string; bytes: Uint8Array; type?: string }>;
}): Promise<{
  receipt: Record<string, unknown>;
  publicFiles: Map<string, Uint8Array>;
  encryptedFiles: Array<{ path: string; bytes: Uint8Array; type?: string }>;
  externalBlobs: Array<{ path: string; bytes: Uint8Array; type?: string }>;
  entry: string;
  css: string[];
  encryptedParams: Record<string, unknown>;
}>;

/** One file of a build or a preview: its path, size and content hash. */
export interface SandboxBuildFile { readonly path: string; readonly size: number; readonly hash: string }
/**
 * What a page build reports (`runSandboxPageBuild`): `ok` with the built `files` and their `treeRoot`,
 * or the `stage` that failed with its `stdout`, `stderr` and `lint` result.
 */
export interface SandboxBuildResult {
  ok: boolean;
  protocol?: string;
  stage?: 'lint' | 'build';
  topic?: string;
  pageDir?: string;
  outDir?: string;
  preview?: boolean;
  buildMs?: number;
  rejectionCode?: string | null;
  exitCode?: number;
  stdout?: string;
  stderr?: string;
  lint?: unknown;
  totalBytes?: number;
  entry?: string;
  html?: string;
  treeRoot?: string;
  files?: readonly SandboxBuildFile[];
  assets?: unknown;
  entries?: unknown;
  report?: unknown;
  /** Set on a staged shell preview (`handleOsPreview`) the page marks itself. */
  shell?: boolean;
}
/** The tree a branch's preview holds, as `handleOsPreview` reports it (`published` once released). */
export interface OsPreviewSummary {
  readonly branch: string;
  readonly osName: string;
  readonly treeRoot: string;
  readonly files: readonly SandboxBuildFile[];
  readonly encrypted: boolean;
  readonly published?: boolean;
  readonly [key: string]: unknown;
}
export declare function buildPageOnSandbox(session: unknown, options?: Record<string, unknown>): Promise<SandboxBuildResult>;
export declare function publishSandboxBuild(options: Record<string, unknown>): Promise<any>;
export declare function inspectPageAst(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function installSandboxBuilder(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function installTendrillerSdkPackage(session: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function prepareSandboxBuilder(cas: unknown, options?: Record<string, unknown>): Promise<string>;
export declare function prepareTendrillerSdkPackage(cas: unknown, options?: Record<string, unknown>): Promise<any>;
export declare function interpolateHtml(text: string, params?: Record<string, unknown>, pageName?: string): string;
export declare function handleOsPreview(session: unknown, options?: Record<string, unknown>): Promise<OsPreviewSummary>;
export { auditPageBuild, verifyPageBuild } from './page-compute.mjs';
export declare function proposeUiBranch(session: any, options?: Record<string, any>): Promise<any>;
export declare function verifyReleaseBuild(session: any, options?: { readonly branch?: string; readonly group?: string; readonly topic?: string; readonly domain?: string | null; readonly ref?: string | null }): Promise<any>;
