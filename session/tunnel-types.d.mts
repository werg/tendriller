// The types of session/tunnel.ts, which exports each of them under the same name.
import type { LogApplicationSession } from '@chronolog/peer-session/log-service';
import type { KeyEnvelope } from '../contract/key-envelope.ts';
import type { LogSignal } from './page-session.ts';

/** A signal as the tunnel reads it. Chronolog names no expiry on a received one: an announcement then lives 25 s. */
export type TunnelSignal = Pick<LogSignal, 'payload' | 'authorId'> & { readonly expiresAtMs?: number; readonly ttlMs?: number };
/** A direct peer DataChannel stream (`PeerDataStream` from Chronolog's WebRTC transport). */
export interface TunnelDataStream {
  readonly label: string;
  readonly readyState: string;
  readonly bufferedAmount?: number;
  readonly signal?: AbortSignal;
  send(data: Uint8Array | string): void;
  messages(signal?: AbortSignal): AsyncIterable<Uint8Array | string>;
  close(): void;
}
/** A direct authenticated peer handle (`NativeLogPeerHandle` / browser peer handle). */
export interface TunnelPeerHandle {
  readonly peerId: string;
  readonly streams?: {
    readonly available?: boolean;
    open(label: string, options?: { readonly ordered?: boolean }): TunnelDataStream;
    onStream(listener: (stream: TunnelDataStream) => void): () => void;
  };
  readonly signal?: AbortSignal;
}
/** Direct peer mesh handle (`owner.rtc` / `tabLogPeers`), enabling WebRTC DataChannel fast paths. */
export interface TunnelPeers {
  peers(): readonly TunnelPeerHandle[];
  onPeer?(listener: (event: { readonly type: 'connected' | 'disconnected'; readonly peer: TunnelPeerHandle }) => void): () => void;
}
/** What a tunnel needs of a session: a page session, or the log session itself. */
export interface TunnelSession {
  readonly signals: {
    send(topic: string, payload: unknown, options?: { readonly ttlMs?: number; readonly signal?: AbortSignal; readonly to?: string }): Promise<unknown>;
    subscribe(options: { readonly topics: readonly string[]; readonly signal?: AbortSignal }): AsyncIterable<TunnelSignal>;
    join?(topic: string): (() => void) | Promise<(() => void) | void> | void;
  };
  readonly peers?: {
    list(): readonly { readonly peer: string; readonly session: string }[];
    connection?(peer: string, session?: string): { readonly session?: { readonly streams?: TunnelPeerHandle['streams'] }; readonly signal?: AbortSignal } | undefined;
    onChange?(listener: () => void): () => void;
  };
  readonly signal?: AbortSignal;
  readonly applicationId?: string;
  readonly identity?: { readonly publicKey?: string };
  readonly publicKeyHex?: string;
  can?(...query: Parameters<LogApplicationSession['can']>): boolean | Promise<boolean>;
}

export interface LoopbackTarget {
  readonly host: string;
  readonly port: number;
  readonly protocol: 'http' | 'https';
  readonly httpOrigin: string;
  readonly wsOrigin: string;
}

/** Headers in any form `fetch` takes them. */
export type TunnelHeaders = Headers | readonly (readonly [string, string])[] | Readonly<Record<string, string>>;

/** What a tunnel's host announces of it. */
export interface TunnelAnnouncement {
  readonly relayKey: string;
  readonly tunnelId: string;
  readonly title: string;
  readonly port: number;
  readonly protocol: 'http' | 'https';
  readonly basePath: string;
  readonly wsSupported: boolean;
  readonly allowReaders: boolean;
  readonly machineId?: string;
  readonly hostname?: string;
  readonly handle?: string;
  readonly sessionId?: string;
  readonly startedAt: number;
  readonly status: 'online' | 'offline';
  readonly updatedAt: number;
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

/** A served request, for `onRequest`. */
export interface TunnelRequestInfo {
  readonly method: string;
  readonly path: string;
  readonly status: number;
  readonly bytes?: number;
  readonly error?: string;
  readonly durationMs: number;
  readonly authorId: string;
}
export interface ServeLocalTunnelOptions {
  readonly tunnelId?: string;
  readonly port: number;
  readonly host?: string;
  readonly protocol?: 'http' | 'https';
  readonly title?: string;
  readonly basePath?: string;
  readonly allowReaders?: boolean;
  /**
   * Name a lowercase `x-…` request header the tunnel sets to the authenticated requester's author id
   * on every proxied HTTP request and WebSocket open, replacing any value the client sent. The local
   * server can then serve each participant their own view. WebSocket opens use the init form
   * `new WebSocketImpl(url, { protocols, headers })`, which Node's WebSocket accepts.
   */
  readonly authorHeader?: string | null;
  readonly handle?: string | null;
  readonly sessionId?: string | null;
  readonly machineId?: string | null;
  readonly hostname?: string | null;
  readonly maxRequestBytes?: number;
  readonly maxResponseBytes?: number;
  readonly requestTimeoutMs?: number;
  readonly announceIntervalMs?: number;
  readonly announceTtlMs?: number;
  readonly fetchImpl?: typeof fetch;
  readonly WebSocketImpl?: typeof WebSocket;
  readonly peers?: TunnelPeers | null;
  readonly signal?: AbortSignal;
  readonly onRequest?: (info: TunnelRequestInfo) => void;
}
export interface ServedLocalTunnel {
  readonly tunnelId: string;
  readonly target: LoopbackTarget;
  close(): Promise<void>;
  readonly done: Promise<unknown>;
}

export interface TunneledRequest {
  readonly method?: string;
  readonly path?: string;
  readonly headers?: TunnelHeaders;
  readonly body?: Uint8Array | ArrayBuffer | string | null;
  readonly signal?: AbortSignal;
}
export interface TunneledResponse {
  readonly status: number;
  readonly headers: readonly (readonly [string, string])[];
  readonly body: Uint8Array;
  readonly error?: string;
  readonly transport: 'webrtc' | 'signals';
  readonly latencyMs: number;
}
export interface TunnelWebSocketHandlers {
  readonly onOpen?: (info: { protocol: string }) => void;
  readonly onMessage?: (message: { data: string | Uint8Array; binary: boolean }) => void;
  readonly onClose?: (info: { code: number; reason: string }) => void;
  readonly onError?: (message: string) => void;
}
export interface TunnelWebSocketHandle {
  readonly id: string;
  send(data: string | Uint8Array | ArrayBuffer): Promise<void>;
  close(code?: number, reason?: string): Promise<void>;
}
export interface TunnelClientOptions {
  readonly tunnelId?: string;
  readonly peer?: string | null;
  readonly relayKey?: string | null;
  readonly peers?: TunnelPeers | null;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
export interface TunnelClient {
  readonly tunnelId: string;
  readonly peer: string | null;
  fetch(request?: TunneledRequest): Promise<TunneledResponse>;
  openWebSocket(path: string, protocols?: readonly string[], handlers?: TunnelWebSocketHandlers): TunnelWebSocketHandle;
  stats(): { transport: 'webrtc' | 'signals'; latencyMs: number | null; openWebSockets: number; inFlightHttp: number };
  close(): void;
  readonly done: Promise<unknown>;
}
export interface WatchTunnelsOptions {
  readonly onChange?: (tunnels: TunnelDescriptor[]) => void;
  readonly signal?: AbortSignal;
  readonly tunnelId?: string | null;
  readonly peer?: string | null;
}
export interface TunnelWatcher {
  list(): TunnelDescriptor[];
  get(tunnelId: string): TunnelDescriptor | null;
  close(): void;
  readonly done: Promise<unknown>;
}

/**
 * The header of a tunnel frame, its body beside it: a slice (`i` of `n`) of a request or a
 * response, or a WebSocket event (`t`) one way (`dir`).
 */
export interface TunnelFrameHeader {
  readonly kind?: 'req' | 'res' | 'ws';
  readonly id?: string;
  readonly tid?: string;
  readonly i?: number;
  readonly n?: number;
  /** Base64 ephemeral 32-byte AES-256-GCM transfer key carried on chunk 0 when `n > 1`. */
  readonly k?: string;
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Exclude<TunnelHeaders, Headers>;
  readonly status?: number;
  readonly error?: string;
  readonly dir?: 'c2h' | 'h2c';
  /** `ping`: a relayed WebSocket's client is still there. */
  readonly t?: 'open' | 'opened' | 'msg' | 'ping' | 'error' | 'close';
  readonly protocols?: readonly string[];
  readonly protocol?: string;
  /** A message: `bin` bytes, `textBin` text as UTF-8 bytes, or the text itself; `b` is base64. */
  readonly bin?: boolean;
  readonly textBin?: boolean;
  readonly text?: string;
  readonly b?: string;
  readonly message?: string;
  readonly code?: number;
  readonly reason?: string;
}
/** A sealed frame on a signal: `to` and `toKey` are fingerprints, `fromKey` the sender's endpoint key. */
export interface TunnelPacket {
  readonly v: 1;
  readonly tid: string;
  readonly to: string;
  readonly fromKey: string;
  readonly toKey: string;
  readonly envelope: KeyEnvelope;
}
/** A continuation chunk (`i >= 1`) encrypted with the transfer's AES-256-GCM key sealed in chunk 0. */
export interface TunnelStreamPacket {
  readonly v: 2;
  readonly tid: string;
  readonly to: string;
  readonly id: string;
  readonly i: number;
  readonly n: number;
  readonly ct: string;
}
