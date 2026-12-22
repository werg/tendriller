export declare const BUILD_ATTESTATION_FORMAT: 'tendriller-build-attestation/v1';
export declare const STANDARD_SANDBOX_TOOLS: readonly Readonly<{ name: string; description: string; replace?: boolean }>[];
export declare const STANDARD_SANDBOX_SPEC: Readonly<Record<string, unknown>>;

export declare function createBuildAttestation(built: Record<string, unknown>, options?: {
  branch?: string;
  sourceCommit?: string | null;
  sourceTreeHash?: string | null;
  compilerRef?: string | null;
  osTopic?: string | null;
  builderKey?: string | null;
  builtAtMs?: number;
}): Record<string, unknown>;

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

export declare function interpolateHtml(text: string, params?: Record<string, unknown>, pageName?: string): string;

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
  buildAttestation?: unknown;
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
