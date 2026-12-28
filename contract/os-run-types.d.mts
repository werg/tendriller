/**
 * The loader of Chronolog OS's commands, for who bundles against it (the command line). Who calls it
 * installs Chronolog OS and takes the types from `@chronolog/wasm-os`; these name none of it, so that
 * the SDK's types stand without.
 */
export declare function submitRun(app: unknown, write: { readonly operationId: string; readonly updates: readonly unknown[] }, options?: { readonly preview?: boolean }): Promise<{
  readonly operationId: string;
  readonly outcome: string;
  readonly rejectionCode: string | null;
  readonly record?: { readonly result?: unknown };
}>;
export declare function runOnOs(app: unknown, options: Readonly<Record<string, unknown>>): Promise<unknown>;
export declare function osWriteCapability(app: unknown, topic: string, writes?: readonly string[] | null): Promise<string[]>;
