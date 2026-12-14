declare module '*.wasm' {
  const mod: WebAssembly.Module;
  export default mod;
}

declare module '@jitl/quickjs-ng-wasmfile-release-sync/wasm' {
  const mod: WebAssembly.Module;
  export default mod;
}

declare module '@chronolog/peer-session/sqlite-cas.wasm' {
  const mod: WebAssembly.Module;
  export default mod;
}

declare module '@chronolog/peer-session/mldsa65.wasm' {
  const mod: WebAssembly.Module;
  export default mod;
}

declare module '@chronolog/authority/mldsa65.wasm' {
  const mod: WebAssembly.Module;
  export default mod;
}

declare module '*node-service.mjs' {
  import type { LogServiceHost } from '@chronolog/peer-session/log-service';
  export function nodeServiceCapabilities(): { readonly v: 2; readonly tier: 'node-service'; readonly methods: readonly string[]; readonly hosting: 'persistent' };
  export function createNodeLogServiceHandler(options?: {
    readonly dbPath?: string;
    readonly now?: () => number;
  }): Promise<{
    readonly handle: (req: Request) => Promise<Response>;
    readonly host: LogServiceHost;
    close(): void;
  }>;
  export function createNodeLogServiceServer(options?: {
    readonly port?: number;
    readonly host?: string;
    readonly dbPath?: string;
    readonly now?: () => number;
  }): Promise<{
    readonly url: string;
    readonly port: number;
    readonly handler: (req: Request) => Promise<Response>;
    readonly host: LogServiceHost;
    close(): Promise<void>;
  }>;
}
