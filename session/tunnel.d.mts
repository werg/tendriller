export declare const TUNNEL_ANNOUNCE_TOPIC: 'tendril/tunnel/announce';
export declare const TUNNEL_REQ_TOPIC: 'tendril/tunnel/req';
export declare const TUNNEL_RES_TOPIC: 'tendril/tunnel/res';
export declare const TUNNEL_WS_TOPIC: 'tendril/tunnel/ws';

export interface LoopbackTarget {
  readonly host: string;
  readonly port: number;
  readonly protocol: 'http' | 'https';
  readonly httpOrigin: string;
  readonly wsOrigin: string;
}

export interface TunnelDescriptor {
  readonly key: string;
  readonly relayKey: string | null;
  readonly tunnelId: string;
  readonly peer: string;
  readonly title: string;
  readonly port: number | null;
  readonly protocol: 'http' | 'https';
  readonly basePath: string;
  readonly wsSupported: boolean;
  readonly allowReaders: boolean;
  readonly machineId: string | null;
  readonly hostname: string | null;
  readonly handle: string | null;
  readonly sessionId: string | null;
  readonly startedAt: number;
  readonly updatedAt: number;
  readonly expiresAt: number;
}

export interface ServeLocalTunnelOptions {
  tunnelId?: string;
  port: number;
  host?: string;
  protocol?: 'http' | 'https';
  title?: string;
  basePath?: string;
  allowReaders?: boolean;
  /**
   * Name a lowercase `x-…` request header the tunnel sets to the authenticated requester's author id
   * on every proxied HTTP request and WebSocket open, replacing any value the client sent. The local
   * server can then serve each participant their own view. WebSocket opens use the init form
   * `new WebSocketImpl(url, { protocols, headers })`, which Node's WebSocket accepts.
   */
  authorHeader?: string | null;
  handle?: string | null;
  sessionId?: string | null;
  machineId?: string | null;
  hostname?: string | null;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  requestTimeoutMs?: number;
  announceIntervalMs?: number;
  announceTtlMs?: number;
  fetchImpl?: typeof fetch;
  WebSocketImpl?: typeof WebSocket;
  signal?: AbortSignal;
  onRequest?: (info: { method: string; path: string; status: number; bytes?: number; error?: string; durationMs: number; authorId: string }) => void;
}

export interface ServedLocalTunnel {
  readonly tunnelId: string;
  readonly target: LoopbackTarget;
  close(): Promise<void>;
  readonly done: Promise<unknown>;
}

export interface TunneledResponse {
  readonly status: number;
  readonly headers: Array<[string, string]>;
  readonly body: Uint8Array;
  readonly error?: string;
  readonly transport: 'signals';
  readonly latencyMs: number;
}

export interface TunnelWebSocketHandle {
  readonly id: string;
  send(data: string | Uint8Array | ArrayBuffer): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
}

export interface TunnelClient {
  readonly tunnelId: string;
  readonly peer: string | null;
  fetch(request: { method?: string; path?: string; headers?: Headers | Array<[string, string]> | Record<string, string>; body?: Uint8Array | ArrayBuffer | string | null; signal?: AbortSignal }): Promise<TunneledResponse>;
  openWebSocket(path: string, protocols?: string[], handlers?: {
    onOpen?: (info: { protocol: string }) => void;
    onMessage?: (msg: { data: string | Uint8Array; binary: boolean }) => void;
    onClose?: (info: { code: number; reason: string }) => void;
    onError?: (message: string) => void;
  }): TunnelWebSocketHandle;
  stats(): { transport: 'signals'; latencyMs: number | null; openWebSockets: number; inFlightHttp: number };
  close(): void;
  readonly done: Promise<unknown>;
}

export interface TunnelWatcher {
  list(): TunnelDescriptor[];
  get(tunnelId: string): TunnelDescriptor | null;
  close(): void;
  readonly done: Promise<unknown>;
}

export declare function encodeTunnelBinaryFrame(header: Record<string, unknown>, payload?: Uint8Array | ArrayBuffer | null): Uint8Array;
export declare function decodeTunnelBinaryFrame(raw: Uint8Array | ArrayBuffer): { header: Record<string, unknown>; body: Uint8Array };
export declare function assertLoopbackTarget(target?: { host?: string; port?: number; protocol?: string }): LoopbackTarget;
export declare function sanitizeTunnelPath(rawPath: string): string;
export declare function normalizeTunnelId(raw?: string): string;
export declare function previewOriginForTunnel(tunnelId?: string, options?: { locationLike?: { protocol?: string; hostname?: string; port?: string } | null; previewOrigin?: string | null; instanceId?: string | null }): string;
export declare function sanitizeResponseHeaders(headersInput: Headers | Array<[string, string]> | Record<string, string>, target: LoopbackTarget): Array<[string, string]>;
export declare function serveLocalTunnel(session: unknown, options: ServeLocalTunnelOptions): ServedLocalTunnel;
export declare function createTunnelClient(session: unknown, options?: { tunnelId?: string; peer?: string | null; relayKey?: string | null; timeoutMs?: number; signal?: AbortSignal }): TunnelClient;
export declare function watchTunnels(session: unknown, options?: { onChange?: (tunnels: TunnelDescriptor[]) => void; signal?: AbortSignal; tunnelId?: string | null; peer?: string | null }): TunnelWatcher;
