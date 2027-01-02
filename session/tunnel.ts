/**
 * End-to-end encrypted HTTP + WebSocket local webapp tunnel over a page log's live signals.
 *
 * Works for ANY Tendril (home-lab dashboards, Jupyter/ComfyUI, local prototypes, OR coding-agent
 * `npm run dev` servers):
 * - Local host (`serveLocalTunnel`) binds ONLY to explicitly configured loopback targets
 *   (`127.0.0.1` / `::1` / `localhost` + port) — zero SSRF, zero open ports, zero third-party relays.
 * - Remote access is authenticated strictly against the page log's authority (the signal's `authorId` must be a writer).
 * - Every payload uses an ML-KEM-768 envelope inside a signal the page's log service relays and
 *   names the authenticated sender of; the service sees only the envelope.
 */

import { base64ToBytes, bytesToBase64, bytesToHex } from '../contract/codec.ts';
import { sealKeyBytes, openKeyBytes } from '../contract/key-envelope.ts';
import type { Caught } from './log-primitives.ts';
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
  /** This device's principal id, which its signals name as their author. */
  readonly id?: string;
  readonly identity?: { readonly id?: string };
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
  /** How long the local server may take to start its response. */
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
/** A response whose body arrives as the local server sends it. Cancel the body to stop the server's. */
export interface TunneledStream extends Omit<TunneledResponse, 'body'> {
  readonly body: ReadableStream<Uint8Array>;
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
  /** The serving device's principal id. */
  readonly peer?: string | null;
  readonly relayKey?: string | null;
  readonly peers?: TunnelPeers | null;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}
export interface TunnelClient {
  readonly tunnelId: string;
  readonly peer: string | null;
  /** The whole response, within `timeoutMs`. */
  fetch(request?: TunneledRequest): Promise<TunneledResponse>;
  /** A response as soon as it starts, which must be within `timeoutMs`; its body may go on for as long as it likes. */
  stream(request?: TunneledRequest): Promise<TunneledStream>;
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

/** Whether a transfer goes on after a slice: it does (0), that was its last (1), or it broke off and the slice says why (2). */
export type TunnelSliceEnd = 0 | 1 | 2;

/**
 * The header of a transfer's first slice, its bytes beside it. A transfer is a request, a response
 * or a WebSocket event (`t`) one way (`dir`); its later slices carry `id`, `i` and `end` alone.
 */
export interface TunnelFrameHeader {
  readonly kind?: 'req' | 'res' | 'ws';
  /** The transfer's own id; a response has its request's. */
  readonly id?: string;
  readonly i?: number;
  readonly end?: TunnelSliceEnd;
  /** Base64 AES-256-GCM key of the slices to come, when relayed. */
  readonly k?: string;
  /** The WebSocket or request an event is about. */
  readonly of?: string;
  readonly method?: string;
  readonly path?: string;
  readonly headers?: Exclude<TunnelHeaders, Headers>;
  readonly status?: number;
  readonly error?: string;
  readonly dir?: 'c2h' | 'h2c';
  /** `ping`: a relayed client is still there; `cancel`: it wants no more of a response. */
  readonly t?: 'open' | 'opened' | 'msg' | 'ping' | 'cancel' | 'error' | 'close';
  readonly protocols?: readonly string[];
  readonly protocol?: string;
  /** A message of bytes; any other is UTF-8 text. */
  readonly bin?: boolean;
  readonly message?: string;
  readonly code?: number;
  readonly reason?: string;
}
/** A sealed first slice on a signal: `to` and `toKey` are fingerprints, `fromKey` the sender's endpoint key. */
export interface TunnelPacket {
  readonly v: 1;
  readonly tid: string;
  readonly to: string;
  readonly fromKey: string;
  readonly toKey: string;
  readonly envelope: KeyEnvelope;
}
/** A later slice (`i >= 1`) under the AES-256-GCM key its transfer's first slice brought. */
export interface TunnelStreamPacket {
  readonly v: 2;
  readonly tid: string;
  readonly to: string;
  readonly id: string;
  readonly i: number;
  readonly end: TunnelSliceEnd;
  readonly ct: string;
}

/** The authenticated other end: its device and its tunnel endpoint key. */
interface RelayPeer {
  readonly peer: string;
  readonly relayKey: string | null;
}

/** A piece of a transfer, by its place in it. */
interface Slice {
  readonly i: number;
  readonly bytes: Uint8Array;
  readonly end: TunnelSliceEnd;
}
type SliceWriter = (slice: Slice) => Promise<void>;

/** A way to the other end: the log's signal relay, or a direct stream. */
interface TunnelLink {
  /** Tells this client's links apart: its endpoint key, or the direct stream's number. */
  readonly scope: string;
  readonly relayed: boolean;
  /** The most bytes of a transfer's first slice, and of each later one. */
  readonly first: number;
  readonly rest: number;
  /** How many slices may be under way at once. */
  readonly window: number;
  /** Writes one transfer, slice by slice; `header` goes with the first. */
  writer(kind: 'req' | 'res' | 'ws', id: string, header: TunnelFrameHeader): SliceWriter;
}

/** A request waiting for its response, or whose response is arriving. */
interface PendingRequest {
  readonly incoming: Incoming;
  transport: 'webrtc' | 'signals';
  /** The direct stream the whole request went over: its response comes back there or not at all. */
  direct: TunnelDataStream | null;
  broke(error: unknown): void;
}

export const TUNNEL_ANNOUNCE_TOPIC = 'tendril/tunnel/announce';
const TUNNEL_DISCOVER_TOPIC = 'tendril/tunnel/discover';
export const TUNNEL_REQ_TOPIC = 'tendril/tunnel/req';
export const TUNNEL_RES_TOPIC = 'tendril/tunnel/res';
export const TUNNEL_WS_TOPIC = 'tendril/tunnel/ws';
export const TUNNEL_STREAM_PREFIX = 'app:tunnel:';

const TUNNEL_ID_RE = /^[a-z0-9][a-z0-9_-]{0,47}$/u;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);
const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'content-encoding',
]);
const REQ_FORBIDDEN_HEADERS = new Set([
  ...HOP_BY_HOP,
  'host',
  'origin',
  'referer',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
]);

// Stay comfortably inside Chronolog's 16 KiB signed CBOR signal frame cap.
const SIGNAL_RAW_CHUNK_BYTES = 2_048; // A transfer's first slice: ML-KEM-768 encapsulation + endpoint key + headers + ML-DSA-65 proof
const SIGNAL_STREAM_CHUNK_BYTES = 6_144; // Each later one: AES-256-GCM under the key the first brought
const DIRECT_CHUNK_BYTES = 49_152; // 48 KiB binary chunks over ML-KEM-768 + DTLS authenticated WebRTC DataChannel
const DIRECT_HIGH_WATER_BYTES = 512 * 1024;
const SIGNAL_PIPELINE_CONCURRENCY = 6;
const DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_REQUESTS = 32;
const MAX_CONCURRENT_WS = 16;
const MAX_PENDING_TRANSFERS = 64;
/** Whole transfers remembered, so that a repeated frame does nothing. */
const MAX_DONE_TRANSFERS = 1_024;
/** Slices of one transfer held for an earlier one: far more than a sender has under way. */
const MAX_HELD_SLICES = 1_024;
const MAX_WS_MESSAGE_BYTES = 12 * 1024 * 1024;
/** How long the first byte of a slice that is not full waits for more. */
const STREAM_FLUSH_MS = 20;
/** A response that is quiet sends an empty slice this often. */
const STREAM_KEEPALIVE_MS = 10_000;
/** What goes over the relay has no connection whose end the host could see: a client with a WebSocket or a response open says it is there. */
const RELAY_PING_MS = 25_000;
/** Longer than a background tab's timers are held back (one a minute). */
const RELAY_IDLE_MS = 150_000;
/** `WebSocket.close` takes 1000 or 3000–4999 and throws on any other code. */
const WS_GOING_AWAY = 4001;
const TRANSIENT_SIGNAL_ERRORS = new Set(['SIGNAL_ROUTE_UNAVAILABLE', 'SIGNAL_BACKPRESSURE', 'SIGNAL_SEND_TIMEOUT']);

const TOPICS = { req: TUNNEL_REQ_TOPIC, res: TUNNEL_RES_TOPIC, ws: TUNNEL_WS_TOPIC } as const;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fail = (code: string, message: string = code): Error & { code: string } =>
  Object.assign(new Error(message), { code });

function combineSignals(...signals: (AbortSignal | null | undefined)[]): AbortSignal {
  const list = signals.filter((signal): signal is AbortSignal => Boolean(signal));
  if (!list.length) return new AbortController().signal;
  if (list.length === 1 && list[0]) return list[0];
  return AbortSignal.any(list);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  if (!chunks.length) return new Uint8Array(0);
  if (chunks.length === 1 && chunks[0]) return chunks[0];
  let total = 0;
  for (const c of chunks) total += c.byteLength;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const c of chunks) {
    out.set(c, offset);
    offset += c.byteLength;
  }
  return out;
}

/** Encode a binary tunnel plaintext frame: [u32 headerLen][utf8 json header][raw payload]. */
export function encodeTunnelBinaryFrame(header: object, payload: Uint8Array | ArrayBuffer | null = null): Uint8Array {
  const headBytes = encoder.encode(JSON.stringify(header));
  const body = payload instanceof Uint8Array ? payload : payload ? new Uint8Array(payload) : new Uint8Array(0);
  const out = new Uint8Array(4 + headBytes.byteLength + body.byteLength);
  new DataView(out.buffer, out.byteOffset, 4).setUint32(0, headBytes.byteLength, false);
  out.set(headBytes, 4);
  if (body.byteLength) out.set(body, 4 + headBytes.byteLength);
  return out;
}

/** Decode a binary tunnel plaintext frame. */
export function decodeTunnelBinaryFrame(raw: Uint8Array | ArrayBuffer): { readonly header: TunnelFrameHeader; readonly body: Uint8Array } {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < 4) throw fail('TUNNEL_FRAME_INVALID', 'Truncated tunnel frame');
  const headLen = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
  if (4 + headLen > bytes.byteLength || headLen > 64 * 1024) throw fail('TUNNEL_FRAME_INVALID', 'Invalid tunnel frame header length');
  const header = JSON.parse(decoder.decode(bytes.subarray(4, 4 + headLen))) as TunnelFrameHeader;
  const body = bytes.subarray(4 + headLen);
  return { header, body };
}

/**
 * Validate and normalize a local loopback target (`127.0.0.1`, `::1`, or `localhost` + port).
 * Refuses non-loopback hosts, wildcard binds (`0.0.0.0`), and invalid ports to prevent SSRF.
 */
export function assertLoopbackTarget({
  host = '127.0.0.1',
  port,
  protocol = 'http',
}: { host?: string; port?: number | string; protocol?: string } = {}): LoopbackTarget {
  const cleanHost = String(host ?? '127.0.0.1').trim().toLowerCase();
  if (!LOOPBACK_HOSTS.has(cleanHost)) {
    throw fail('TUNNEL_TARGET_NOT_LOOPBACK', `Tunnel target host must be loopback (127.0.0.1, ::1, or localhost); got "${host}".`);
  }
  const numPort = Number(port);
  if (!Number.isInteger(numPort) || numPort < 1 || numPort > 65535) {
    throw fail('TUNNEL_PORT_INVALID', `Tunnel port must be an integer between 1 and 65535; got "${port}".`);
  }
  const cleanProto = protocol === 'https' ? 'https' : 'http';
  const bracketedHost = cleanHost === '::1' ? '[::1]' : cleanHost;
  const wsProto = cleanProto === 'https' ? 'wss' : 'ws';
  return Object.freeze({
    host: cleanHost === '[::1]' ? '::1' : cleanHost,
    port: numPort,
    protocol: cleanProto,
    httpOrigin: `${cleanProto}://${bracketedHost}:${numPort}`,
    wsOrigin: `${wsProto}://${bracketedHost}:${numPort}`,
  });
}

/** Validate a relative request path + query (rejects absolute URLs, `//host`, and CRLF injection). */
export function sanitizeTunnelPath(rawPath: string | null | undefined): string {
  const str = typeof rawPath === 'string' && rawPath.length ? rawPath : '/';
  if (!str.startsWith('/') || str.startsWith('//') || /[\r\n\0]/.test(str)) {
    throw fail('TUNNEL_PATH_INVALID', `Invalid tunnel path: "${str.slice(0, 80)}"`);
  }
  return str;
}

export function normalizeTunnelId(raw?: string): string {
  const id = String(raw ?? 'dev').trim().toLowerCase();
  if (!TUNNEL_ID_RE.test(id)) {
    throw fail('TUNNEL_ID_INVALID', `Invalid tunnel id "${raw}". Use lowercase letters, digits, hyphens, or underscores.`);
  }
  return id;
}

/**
 * Derive an isolated preview sandbox origin (`preview-<token>.<baseDomain>` or
 * `preview-<token>.localhost:<port>`) from a Tendril page's location.
 */
export function previewOriginForTunnel(
  tunnelId: string = 'dev',
  {
    locationLike = typeof location !== 'undefined' ? location : null,
    previewOrigin = null,
    instanceId = null,
  }: {
    readonly locationLike?: { readonly protocol?: string; readonly hostname?: string; readonly port?: string } | null;
    readonly previewOrigin?: string | null;
    readonly instanceId?: string | null;
  } = {},
): string {
  const override = typeof previewOrigin === 'string' && previewOrigin.trim() ? new URL(previewOrigin) : null;
  if (override && !instanceId) return override.origin;
  const source = override ?? locationLike;
  const cleanId = String(tunnelId || 'dev').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'dev';
  if (instanceId !== null && !/^[a-f0-9]{24}$/u.test(instanceId)) throw fail('TUNNEL_PREVIEW_INSTANCE_INVALID');
  const label = `preview-${instanceId ?? cleanId}`;
  if (!source) return `https://${label}.tendriller.site`;
  const protocol = source.protocol === 'http:' ? 'http:' : 'https:';
  const hostname = String(source.hostname || '').toLowerCase();
  const port = source.port ? `:${source.port}` : '';
  if (!hostname || hostname === 'localhost' || hostname === '127.0.0.1' || hostname.endsWith('.localhost')) {
    return `${protocol}//${label}.localhost${port}`;
  }
  const dot = hostname.indexOf('.');
  const domain = dot > 0 ? hostname.slice(dot + 1) : hostname;
  return `${protocol}//${label}.${domain}${port}`;
}

/** Headers as name and value pairs. */
const headerPairs = (input: TunnelHeaders | null | undefined): readonly (readonly [string, string])[] =>
  input instanceof Headers
    ? [...input.entries()]
    : Array.isArray(input)
      ? input
      : Object.entries(input ?? {});

/** Strip framing blockers and rewrite loopback redirects to stay inside the isolated preview origin. */
export function sanitizeResponseHeaders(headersInput: TunnelHeaders, target: Pick<LoopbackTarget, 'port'>): [string, string][] {
  const pairs: [string, string][] = [];
  const entries = headerPairs(headersInput);
  const loopbackPrefix = new RegExp(`^https?://(?:127\\.0\\.0\\.1|localhost|\\[::1\\]):${target.port}(?=/|$)`, 'i');

  for (const [rawName, rawVal] of entries) {
    const name = String(rawName).toLowerCase();
    if (!name || HOP_BY_HOP.has(name) || name === 'x-frame-options') continue;
    let value = String(rawVal ?? '');
    if (name === 'content-security-policy') {
      value = value.replace(/(?:^|;)\s*frame-ancestors\b[^;]*/gi, '').replace(/^;\s*/, '').trim();
      if (!value) continue;
    } else if (name === 'location' && loopbackPrefix.test(value)) {
      value = value.replace(loopbackPrefix, '') || '/';
    }
    pairs.push([name, value]);
  }
  return pairs;
}

function sanitizeRequestHeaders(headersInput: TunnelHeaders | null | undefined): Headers {
  const out = new Headers();
  for (const [rawName, rawVal] of headerPairs(headersInput)) {
    const name = String(rawName).toLowerCase();
    if (!name || REQ_FORBIDDEN_HEADERS.has(name) || name.startsWith('sec-')) continue;
    try { out.append(name, String(rawVal ?? '')); } catch { /* ignore invalid header */ }
  }
  return out;
}

/** The page log's authority says who may use a tunnel: writers, and readers where it allows them. */
async function isAuthorizedPeer(session: TunnelSession, authorId: string, { allowReaders = false }: { allowReaders?: boolean } = {}): Promise<boolean> {
  if (typeof authorId !== 'string' || !authorId || typeof session.can !== 'function') return false;
  try {
    if (await session.can('write', { who: authorId })) return true;
    return allowReaders && await session.can('read', { who: authorId });
  } catch {
    return false;
  }
}

/** This device's principal id, as its signals name their author. */
const selfId = (session: TunnelSession): string | null => session.id ?? session.identity?.id ?? null;

/** An ephemeral 256-bit AES-GCM key for a transfer's later slices. */
async function createTransferKey(): Promise<{ readonly rawB64: string; readonly key: CryptoKey }> {
  const raw = crypto.getRandomValues(new Uint8Array(32));
  const rawB64 = bytesToBase64(raw);
  const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt']);
  raw.fill(0);
  return { rawB64, key };
}

/** The transfer key a first slice brought. */
async function importTransferKey(rawB64: string): Promise<CryptoKey | null> {
  const raw = base64ToBytes(rawB64);
  try {
    return raw.byteLength === 32 ? await crypto.subtle.importKey('raw', raw as Uint8Array<ArrayBuffer>, { name: 'AES-GCM' }, false, ['decrypt']) : null;
  } finally { raw.fill(0); }
}

// Chronolog authenticates each signal. Independent ephemeral ML-KEM-768 endpoint keys
// keep tunnel traffic private from other admitted application members. Each first slice
// has a fresh encapsulation; endpoint identities, key fingerprints, topic and page
// are authenticated as HPKE context. There is no classical-only tunnel suite.

function relayEndpoint(session: TunnelSession, tunnelId: string) {
  const author = selfId(session);
  let localKeys: Promise<{ readonly publicKey: string; readonly privateKey: Uint8Array; readonly hash: string }> | undefined;
  let closed = false;
  const domain = 'tendriller-tunnel-relay/v1/ML-KEM-768';
  const fpCache = new Map<string, Promise<string>>();
  const fingerprint = (value: string): Promise<string> => {
    let cached = fpCache.get(value);
    if (!cached) {
      if (fpCache.size >= 512) {
        const oldest = fpCache.keys().next().value;
        if (oldest !== undefined) fpCache.delete(oldest);
      }
      cached = Promise.resolve(crypto.subtle.digest('SHA-256', encoder.encode(value))).then(buf => bytesToHex(new Uint8Array(buf)));
      fpCache.set(value, cached);
    }
    return cached;
  };
  const local = async () => {
    if (closed) throw fail('TUNNEL_CLOSED');
    return localKeys ??= import('../contract/chronolog-keys.ts').then(({ createWrapKeyPair }) => createWrapKeyPair()).then(async pair => {
      if (closed) { pair.privateKey.fill(0); throw fail('TUNNEL_CLOSED'); }
      return { ...pair, hash: await fingerprint(pair.publicKey) };
    });
  };
  const authorHash = fingerprint(author ?? '');
  const validKey = (key: unknown): key is string => typeof key === 'string' && /^[0-9a-f]{2368}$/u.test(key);
  const context = (topic: string, sender: string, recipient: string, fromKey: string, toKey: string): string =>
    JSON.stringify(['tunnel', session.applicationId ?? '', tunnelId, topic, sender, recipient, fromKey, toKey]);
  const streamIv = (index: number): Uint8Array<ArrayBuffer> => {
    const iv = new Uint8Array(12);
    iv[0] = 0x74; iv[1] = 0x75; iv[2] = 0x6e; iv[3] = 0x32; // 'tun2'
    new DataView(iv.buffer).setUint32(8, index >>> 0, false);
    return iv;
  };
  const streamAad = (topic: string, sender: string, recipient: string, id: string, i: number, end: TunnelSliceEnd): Uint8Array<ArrayBuffer> =>
    encoder.encode(JSON.stringify(['tunnel-stream-v2', session.applicationId ?? '', tunnelId, topic, sender, recipient, id, i, end])) as Uint8Array<ArrayBuffer>;
  return {
    publicKey: async (): Promise<string> => (await local()).publicKey,
    close(): void { closed = true; void localKeys?.then(pair => pair.privateKey.fill(0), () => {}); },
    async seal(topic: string, to: string, toKey: string | null, frame: TunnelFrameHeader, body?: Uint8Array | null): Promise<TunnelPacket> {
      if (!author || !to || !validKey(toKey)) throw fail('TUNNEL_RELAY_KEY_REQUIRED');
      const current = await local();
      const [sender, recipient, toHash] = await Promise.all([authorHash, fingerprint(to), fingerprint(toKey)]);
      const plaintext = encodeTunnelBinaryFrame(frame, body);
      let envelope;
      try { envelope = await sealKeyBytes(toKey, plaintext, domain, context(topic, sender, recipient, current.hash, toHash)); }
      finally { plaintext.fill(0); }
      const packet: TunnelPacket = { v: 1, tid: tunnelId, to: recipient, fromKey: current.publicKey, toKey: toHash, envelope };
      // Leave room for full ML-DSA-65 identity/signature + signed CBOR framing.
      if (encoder.encode(JSON.stringify(packet)).length > 10_000) throw fail('TUNNEL_FRAME_TOO_LARGE', 'Tunnel relay frame exceeds the supported size.');
      return packet;
    },
    /** Seal a later slice (`i >= 1`) with the transfer's AES-256-GCM key. */
    async sealChunk(topic: string, to: string, id: string, i: number, end: TunnelSliceEnd, key: CryptoKey, body: Uint8Array): Promise<TunnelStreamPacket> {
      if (!author || !to) throw fail('TUNNEL_RELAY_KEY_REQUIRED');
      const [sender, recipient] = await Promise.all([authorHash, fingerprint(to)]);
      const ctBuf = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: streamIv(i), additionalData: streamAad(topic, sender, recipient, id, i, end) },
        key,
        body as Uint8Array<ArrayBuffer>,
      );
      const packet: TunnelStreamPacket = { v: 2, tid: tunnelId, to: recipient, id, i, end, ct: bytesToBase64(new Uint8Array(ctBuf)) };
      if (encoder.encode(JSON.stringify(packet)).length > 10_000) throw fail('TUNNEL_FRAME_TOO_LARGE', 'Tunnel stream chunk exceeds the supported size.');
      return packet;
    },
    /** A `v: 2` packet whose fields are as they must be, not yet decrypted: one ahead of its key waits. */
    async inspectStream(signed: TunnelSignal, expectedPeer: string | null = null): Promise<TunnelStreamPacket | null> {
      const { authorId: from } = signed;
      const packet = signed.payload as TunnelStreamPacket | null | undefined;
      if (!packet || packet.v !== 2 || packet.tid !== tunnelId || !from || (expectedPeer && from !== expectedPeer)) return null;
      if (typeof packet.id !== 'string' || !packet.id || packet.id.length > 64) return null;
      if (!Number.isInteger(packet.i) || packet.i < 1 || packet.i > 0xffff_ffff || sliceEnd(packet.end) === null) return null;
      if (typeof packet.ct !== 'string' || packet.ct.length > 8_800) return null;
      const recipientHash = await authorHash;
      if (packet.to !== recipientHash) return null;
      return packet;
    },
    /** The bytes of an inspected `v: 2` packet, or null when they do not open or are too many. */
    async openChunk(topic: string, signed: TunnelSignal, key: CryptoKey): Promise<Uint8Array | null> {
      const { authorId: from } = signed;
      const packet = signed.payload as TunnelStreamPacket | null | undefined;
      if (!packet || packet.v !== 2 || !from) return null;
      try {
        const [sender, recipientHash] = await Promise.all([fingerprint(from), authorHash]);
        if (packet.to !== recipientHash) return null;
        const ct = base64ToBytes(packet.ct);
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: streamIv(packet.i), additionalData: streamAad(topic, sender, recipientHash, packet.id, packet.i, packet.end) },
          key,
          ct as Uint8Array<ArrayBuffer>,
        );
        return plain.byteLength <= SIGNAL_STREAM_CHUNK_BYTES ? new Uint8Array(plain) : null;
      } catch {
        return null;
      }
    },
    /** A signal's frame, or null when it is not for this end or does not open. */
    async open(topic: string, signed: TunnelSignal, expectedPeer: string | null = null, expectedKey: string | null = null) {
      const { authorId: from } = signed;
      const packet = signed.payload as TunnelPacket | null | undefined; // Checked here, then by the envelope
      if (!packet || packet.v !== 1 || packet.tid !== tunnelId || !from
        || (expectedPeer && from !== expectedPeer) || (expectedKey && packet.fromKey !== expectedKey)
        || !validKey(packet.fromKey)) return null;
      const recipientHash = await authorHash;
      if (packet.to !== recipientHash || encoder.encode(JSON.stringify(packet)).length > 10_000) return null;
      try {
        const current = await local();
        const [sender, fromHash] = await Promise.all([fingerprint(from), fingerprint(packet.fromKey)]);
        if (packet.toKey !== current.hash) return null;
        const bytes = await openKeyBytes(
          current.privateKey,
          current.publicKey,
          packet.envelope,
          domain,
          context(topic, sender, recipientHash, fromHash, current.hash),
        );
        try {
          const decoded = decodeTunnelBinaryFrame(bytes);
          return { header: decoded.header, body: Uint8Array.from(decoded.body), remoteKey: packet.fromKey };
        } finally { bytes.fill(0); }
      } catch {
        return null;
      }
    },
  };
}

function resolveTunnelPeers(session: TunnelSession, explicit: TunnelPeers | null | undefined): TunnelPeers | null {
  if (explicit && typeof explicit.peers === 'function') return explicit;
  const raw = session?.peers;
  if (!raw || typeof raw.list !== 'function' || typeof raw.connection !== 'function') return null;
  const known = new Map<string, TunnelPeerHandle>();
  const snapshot = (): TunnelPeerHandle[] => {
    const handles: TunnelPeerHandle[] = [];
    const seen = new Set<string>();
    for (const info of raw.list()) {
      const conn = raw.connection?.(info.peer, info.session);
      const streams = conn?.session?.streams;
      if (!streams || streams.available === false) continue;
      const key = `${info.peer}:${info.session}`;
      seen.add(key);
      let handle = known.get(key);
      if (!handle || handle.streams !== streams) {
        handle = Object.freeze({ peerId: info.peer, streams, signal: conn?.signal });
        known.set(key, handle);
      }
      handles.push(handle);
    }
    for (const key of known.keys()) if (!seen.has(key)) known.delete(key);
    return handles;
  };
  const adapted: TunnelPeers = Object.freeze({
    peers: snapshot,
    onPeer(listener: (event: { readonly type: 'connected' | 'disconnected'; readonly peer: TunnelPeerHandle }) => void) {
      if (typeof raw.onChange !== 'function') return () => {};
      const active = new Map(snapshot().map(h => [h, h]));
      return raw.onChange(() => {
        const next = new Set(snapshot());
        for (const handle of active.keys()) {
          if (!next.has(handle)) {
            active.delete(handle);
            listener({ type: 'disconnected', peer: handle });
          }
        }
        for (const handle of next) {
          if (!active.has(handle)) {
            active.set(handle, handle);
            listener({ type: 'connected', peer: handle });
          }
        }
      });
    },
  });
  return adapted;
}

async function sendDirectFrame(stream: TunnelDataStream, header: TunnelFrameHeader, body: Uint8Array | null = null, signal?: AbortSignal): Promise<void> {
  if (stream.readyState !== 'open' || stream.signal?.aborted) throw fail('TUNNEL_DIRECT_CLOSED');
  const started = Date.now();
  while ((stream.bufferedAmount ?? 0) > DIRECT_HIGH_WATER_BYTES) {
    signal?.throwIfAborted?.();
    if (stream.readyState !== 'open' || stream.signal?.aborted) throw fail('TUNNEL_DIRECT_CLOSED');
    if (Date.now() - started > 5_000) throw fail('TUNNEL_DIRECT_BACKPRESSURE');
    await new Promise(resolve => setTimeout(resolve, 4));
  }
  const encoded = encodeTunnelBinaryFrame(header, body);
  stream.send(encoded);
}

/**
 * `to`: the one device the frame is for. With a direct link up, a frame for a topic goes only to
 * those whose presence already says they listen; when that is none of them it goes nowhere and the
 * send succeeds.
 */
async function sendSignalReliable(
  session: TunnelSession,
  topic: string,
  payload: unknown,
  { ttlMs = 20_000, signal, to }: { ttlMs?: number; signal?: AbortSignal; to?: string } = {},
): Promise<void> {
  for (let attempt = 0; attempt < 5; attempt++) {
    signal?.throwIfAborted?.();
    try {
      await session.signals.send(topic, payload, { ttlMs, signal, ...(to === undefined ? {} : { to }) });
      return;
    } catch (err) {
      if (!TRANSIENT_SIGNAL_ERRORS.has((err as Caught)?.code ?? '') || attempt === 4) throw err;
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 150 * (attempt + 1));
        const onAbort = (): void => { clearTimeout(timer); reject(signal?.reason); };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

/** Wait `ms` for `promise`; null when it took longer. */
async function within<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([promise, new Promise<null>(resolve => { timer = setTimeout(resolve, Math.max(0, ms), null); })]);
  } finally { clearTimeout(timer); }
}

/** The first `count` bytes of `held`, taken out of it. */
function takeBytes(held: Uint8Array[], count: number): Uint8Array {
  const taken: Uint8Array[] = [];
  for (let left = count; left > 0;) {
    const chunk = held.shift();
    if (!chunk) break;
    if (chunk.byteLength > left) held.unshift(chunk.subarray(left));
    const part = chunk.subarray(0, left);
    taken.push(part);
    left -= part.byteLength;
  }
  return concatBytes(taken);
}

/** A transfer whose bytes are all here. */
function* slicesOf(bytes: Uint8Array, { first, rest }: Pick<TunnelLink, 'first' | 'rest'>): Generator<Slice> {
  for (let start = 0, i = 0; ; i++) {
    const stop = Math.min(bytes.byteLength, start + (i ? rest : first));
    const last = stop === bytes.byteLength;
    yield { i, bytes: bytes.subarray(start, stop), end: last ? 1 : 0 };
    if (last) return;
    start = stop;
  }
}

/**
 * A transfer whose bytes are still coming: each slice goes as soon as it is full or its first byte
 * has waited `STREAM_FLUSH_MS`, and an empty one goes when nothing came for `STREAM_KEEPALIVE_MS`,
 * which tells the other end that the stream is quiet and not lost.
 */
async function* slicesOfStream(body: ReadableStream<Uint8Array>, { first, rest }: Pick<TunnelLink, 'first' | 'rest'>, maxBytes: number): AsyncGenerator<Slice> {
  const reader = body.getReader();
  const held: Uint8Array[] = [];
  let size = 0, total = 0, ended = false;
  let reading: ReturnType<typeof reader.read> | null = null;
  try {
    for (let i = 0; ; i++) {
      const room = i ? rest : first;
      let until = Date.now() + (i === 0 || size ? STREAM_FLUSH_MS : STREAM_KEEPALIVE_MS);
      // One byte more than fits says that this slice is not the last
      while (!ended && size <= room) {
        reading ??= reader.read();
        const got = await within(reading, until - Date.now());
        if (!got) break;
        reading = null;
        if (got.done) ended = true;
        else if (got.value.byteLength) {
          total += got.value.byteLength;
          if (total > maxBytes) throw fail('TUNNEL_RESPONSE_TOO_LARGE', `Response exceeds ${maxBytes} byte tunnel limit.`);
          held.push(got.value);
          size += got.value.byteLength;
          until = Math.min(until, Date.now() + STREAM_FLUSH_MS);
        }
      }
      const bytes = takeBytes(held, Math.min(size, room));
      size -= bytes.byteLength;
      const last = ended && size === 0;
      yield { i, bytes, end: last ? 1 : 0 };
      if (last) return;
    }
  } finally { void reader.cancel().catch(() => {}); }
}

/**
 * Write a transfer's slices in order, at most `window` of them under way at once. One that fails ends it
 * at once, also while `slices` waits for more; what went out is known when this settles.
 */
async function sendSlices(slices: Iterable<Slice> | AsyncIterable<Slice>, window: number, write: SliceWriter): Promise<void> {
  const source: Iterator<Slice> | AsyncIterator<Slice> = Symbol.asyncIterator in slices ? slices[Symbol.asyncIterator]() : slices[Symbol.iterator]();
  const underWay: Promise<void>[] = [];
  let broke!: (error: unknown) => void;
  const broken = new Promise<never>((_resolve, reject) => { broke = reject; });
  broken.catch(() => {});
  try {
    for (;;) {
      const next = await Promise.race([source.next(), broken]);
      if (next.done) break;
      const sent = write(next.value);
      sent.catch(broke);
      underWay.push(sent);
      if (underWay.length >= window) await underWay.shift();
    }
    await Promise.all(underWay);
  } finally {
    // Not awaited: a source that waits for its next bytes ends when its caller stops those
    void Promise.resolve(source.return?.()).catch(() => {});
    await Promise.allSettled(underWay);
  }
}

const sliceEnd = (value: unknown): TunnelSliceEnd | null => (value === 0 || value === 1 || value === 2 ? value : null);

type OpenSlice = (frame: TunnelSignal, key: CryptoKey) => Promise<Uint8Array | null>;

/** One transfer arriving: its slices come in any order and more than once, and go on in order, once. */
class Incoming {
  readonly since = Date.now();
  header: TunnelFrameHeader | null = null;
  /** The sender's endpoint key, when relayed. */
  remoteKey: string | null = null;
  #key: CryptoKey | null = null;
  #next = 0;
  #bytes = 0;
  #over = false;
  readonly #held = new Map<number, Slice>();
  readonly #sealed = new Map<number, { readonly slice: Omit<Slice, 'bytes'>; readonly frame: TunnelSignal }>();
  readonly #open: OpenSlice | null;
  readonly #maxBytes: number;
  readonly #onSlice: (slice: Slice) => void | Promise<void>;
  readonly #onTooLarge: () => void;

  constructor(open: OpenSlice | null, maxBytes: number, onSlice: (slice: Slice) => void | Promise<void>, onTooLarge: () => void = () => {}) {
    this.#open = open;
    this.#maxBytes = maxBytes;
    this.#onSlice = onSlice;
    this.#onTooLarge = onTooLarge;
  }

  /** The first slice, which says what the transfer is. */
  async begin(header: TunnelFrameHeader, bytes: Uint8Array, remoteKey: string | null): Promise<void> {
    const end = sliceEnd(header.end);
    if (this.header || end === null) return;
    this.header = header;
    this.remoteKey = remoteKey;
    if (typeof header.k === 'string') this.#key = await importTransferKey(header.k);
    await this.take({ i: 0, bytes, end });
    const waiting = [...this.#sealed.values()];
    this.#sealed.clear();
    for (const { slice, frame } of waiting) await this.takeSealed(slice, frame);
  }

  /** A later slice as the relay brought it: one ahead of the first waits for the key. */
  async takeSealed(slice: Omit<Slice, 'bytes'>, frame: TunnelSignal): Promise<void> {
    if (this.#over || slice.i < this.#next || this.#held.has(slice.i)) return;
    if (!this.#key) {
      if (!this.header && this.#sealed.size < MAX_HELD_SLICES) this.#sealed.set(slice.i, { slice, frame });
      return;
    }
    const bytes = await this.#open?.(frame, this.#key);
    if (bytes) await this.take({ ...slice, bytes });
  }

  async take(slice: Slice): Promise<void> {
    if (this.#over || slice.i < this.#next || this.#held.has(slice.i) || this.#held.size >= MAX_HELD_SLICES) return;
    this.#bytes += slice.bytes.byteLength;
    if (this.#bytes > this.#maxBytes) {
      this.#stop();
      this.#onTooLarge();
      return;
    }
    this.#held.set(slice.i, slice);
    for (let next = this.#held.get(this.#next); next; next = this.#held.get(this.#next)) {
      this.#held.delete(this.#next++);
      if (next.end) this.#stop();
      await this.#onSlice(next);
    }
  }

  #stop(): void {
    this.#over = true;
    this.#held.clear();
    this.#sealed.clear();
  }
}

/** The transfers arriving one way, each given on whole. */
function wholeTransfers({ open = null, maxBytes, admits, onWhole, onRefused, onTooLarge }: {
  readonly open?: OpenSlice | null;
  readonly maxBytes: number;
  /** Whether slices of `from` are kept until the rest of their transfer is here. */
  readonly admits: (from: string) => boolean | Promise<boolean>;
  readonly onWhole: (from: string, header: TunnelFrameHeader, bytes: Uint8Array, remoteKey: string | null) => void | Promise<void>;
  readonly onRefused?: (from: string, header: TunnelFrameHeader, remoteKey: string | null) => void;
  readonly onTooLarge?: (from: string, header: TunnelFrameHeader, remoteKey: string | null) => void;
}) {
  const arriving = new Map<string, Incoming>();
  const done = new Set<string>(); // A relay may bring a frame twice: a request must not run twice
  const finish = (key: string): void => {
    arriving.delete(key);
    done.add(key);
    if (done.size > MAX_DONE_TRANSFERS) done.delete(done.values().next().value!);
  };
  const transfer = async (from: string, id: string): Promise<Incoming | null> => {
    const key = `${from}:${id}`;
    if (done.has(key)) return null;
    const known = arriving.get(key);
    if (known) return known;
    if (!(await admits(from))) return null;
    if (arriving.size >= MAX_PENDING_TRANSFERS) arriving.delete(arriving.keys().next().value!);
    const parts: Uint8Array[] = [];
    const incoming: Incoming = new Incoming(open, maxBytes, async ({ bytes, end }) => {
      parts.push(bytes);
      if (!end) return;
      finish(key);
      if (end === 1 && incoming.header) await onWhole(from, incoming.header, concatBytes(parts), incoming.remoteKey);
    }, () => {
      finish(key);
      if (incoming.header) onTooLarge?.(from, incoming.header, incoming.remoteKey);
    });
    arriving.set(key, incoming);
    return incoming;
  };
  return {
    async begin(from: string, header: TunnelFrameHeader, bytes: Uint8Array, remoteKey: string | null = null): Promise<void> {
      if (typeof header.id !== 'string' || !header.id || header.id.length > 64) return;
      const key = `${from}:${header.id}`;
      if (header.end === 1 && bytes.byteLength <= maxBytes) {
        if (done.has(key)) return;
        finish(key);
        await onWhole(from, header, bytes, remoteKey);
        return;
      }
      const incoming = await transfer(from, header.id);
      if (incoming) await incoming.begin(header, bytes, remoteKey);
      else if (!done.has(key)) { finish(key); onRefused?.(from, header, remoteKey); }
    },
    async takeSealed(packet: TunnelStreamPacket, frame: TunnelSignal): Promise<void> {
      await (await transfer(frame.authorId, packet.id))?.takeSealed({ i: packet.i, end: packet.end }, frame);
    },
    /** A frame of a direct stream. */
    async takeDirect(from: string, header: TunnelFrameHeader, bytes: Uint8Array): Promise<void> {
      if (header.i === 0) { await this.begin(from, header, bytes); return; }
      const end = sliceEnd(header.end);
      if (typeof header.id !== 'string' || !Number.isSafeInteger(header.i) || end === null) return;
      await arriving.get(`${from}:${header.id}`)?.take({ i: header.i!, bytes, end });
    },
    sweep(now: number): void { for (const [key, { since }] of arriving) if (now - since > 60_000) arriving.delete(key); },
    clear(): void { arriving.clear(); },
  };
}

/** The link to `to` over the log's signal relay. */
function relayLink(session: TunnelSession, relay: ReturnType<typeof relayEndpoint>, { peer: to, relayKey }: RelayPeer, signal: AbortSignal): TunnelLink {
  return {
    scope: relayKey ?? '',
    relayed: true,
    first: SIGNAL_RAW_CHUNK_BYTES,
    rest: SIGNAL_STREAM_CHUNK_BYTES,
    window: SIGNAL_PIPELINE_CONCURRENCY,
    writer(kind, id, header) {
      const topic = TOPICS[kind];
      let transfer: ReturnType<typeof createTransferKey> | null = null;
      return async ({ i, bytes, end }) => {
        let packet: TunnelPacket | TunnelStreamPacket;
        if (i === 0) {
          if (!end) transfer = createTransferKey();
          packet = await relay.seal(topic, to, relayKey, { ...header, id, i, end, ...(transfer ? { k: (await transfer).rawB64 } : {}) }, bytes);
        } else {
          if (!transfer) throw fail('TUNNEL_FRAME_INVALID', 'A transfer starts with its first slice.');
          packet = await relay.sealChunk(topic, to, id, i, end, (await transfer).key, bytes);
        }
        await sendSignalReliable(session, topic, packet, { ttlMs: kind === 'ws' ? 15_000 : 30_000, signal, to });
      };
    },
  };
}

/** The link over a direct stream, which is ordered and reliable. */
function directLink(stream: TunnelDataStream, scope: string, signal: AbortSignal): TunnelLink {
  return {
    scope,
    relayed: false,
    first: DIRECT_CHUNK_BYTES,
    rest: DIRECT_CHUNK_BYTES,
    window: 1,
    writer: (kind, id, header) => ({ i, bytes, end }) =>
      sendDirectFrame(stream, i === 0 ? { ...header, kind, id, i, end } : { kind, id, i, end }, bytes, signal),
  };
}

/** The frames of a direct stream, until it closes. */
async function* directFrames(stream: TunnelDataStream, signal: AbortSignal): AsyncGenerator<{ readonly header: TunnelFrameHeader; readonly body: Uint8Array }> {
  for await (const raw of stream.messages(signal)) {
    try {
      const { header, body } = decodeTunnelBinaryFrame(typeof raw === 'string' ? encoder.encode(raw) : raw);
      if (body.byteLength <= DIRECT_CHUNK_BYTES) yield { header, body: Uint8Array.from(body) };
    } catch { /* not a tunnel frame */ }
  }
}

/** Send a whole transfer. */
const sendWhole = (link: TunnelLink, kind: 'req' | 'res' | 'ws', id: string, header: TunnelFrameHeader, bytes: Uint8Array = new Uint8Array(0)): Promise<void> =>
  sendSlices(slicesOf(bytes, link), link.window, link.writer(kind, id, header));

/** Ids for one end's transfers, which no other end and no earlier run of this one used. */
function transferIds(): () => string {
  const run = crypto.randomUUID().slice(0, 13);
  let count = 0;
  return () => `${run}.${++count}`;
}

/** Join the tunnel's topic group, so the mesh links its members directly. Returns its leave. */
function joinMesh(session: TunnelSession, tunnelId: string, lifetime: AbortSignal): () => void {
  let leaveMesh: (() => void) | null = null;
  const leave = (fn: (() => void) | null): void => { try { fn?.(); } catch {} };
  try {
    void Promise.resolve(session.signals.join?.(`${TUNNEL_ANNOUNCE_TOPIC}/${tunnelId}`)).then(left => {
      if (typeof left !== 'function') return;
      if (lifetime.aborted) leave(left);
      else leaveMesh = left;
    }).catch(() => {});
  } catch {}
  return () => { const left = leaveMesh; leaveMesh = null; leave(left); };
}

/**
 * Host side: expose a local loopback HTTP + WebSocket server (`127.0.0.1:<port>`) over an
 * authenticated E2EE Chronolog session.
 */
export function serveLocalTunnel(
  session: TunnelSession,
  {
    tunnelId = 'dev',
    port,
    host = '127.0.0.1',
    protocol = 'http',
    title = '',
    basePath = '/',
    allowReaders = false,
    authorHeader = null,
    handle = null,
    sessionId = null,
    machineId = null,
    hostname = null,
    maxRequestBytes = DEFAULT_MAX_REQUEST_BYTES,
    maxResponseBytes = DEFAULT_MAX_RESPONSE_BYTES,
    requestTimeoutMs = DEFAULT_TIMEOUT_MS,
    announceIntervalMs = 10_000,
    announceTtlMs = 25_000,
    fetchImpl = globalThis.fetch,
    WebSocketImpl = globalThis.WebSocket,
    peers = null,
    signal,
    onRequest,
  }: ServeLocalTunnelOptions,
): Readonly<ServedLocalTunnel> {
  if (!session?.signals) throw fail('TUNNEL_SESSION_REQUIRED', 'serveLocalTunnel requires a Chronolog session with signals.');
  if (authorHeader !== null && (typeof authorHeader !== 'string' || !/^x-[a-z0-9-]{1,60}$/.test(authorHeader))) {
    throw fail('TUNNEL_AUTHOR_HEADER_INVALID', 'authorHeader must be a lowercase x-… header name.');
  }
  const id = normalizeTunnelId(tunnelId);
  const target = assertLoopbackTarget({ host, port, protocol });
  const cleanBasePath = sanitizeTunnelPath(basePath);
  const stop = new AbortController();
  const lifetime = combineSignals(stop.signal, session.signal, signal);
  const startedAt = Date.now();
  const relay = relayEndpoint(session, id);
  lifetime.addEventListener('abort', () => relay.close(), { once: true });
  const nextId = transferIds();
  // Both by `${author}:${link scope}:${the client's own id}`
  const activeWs = new Map<string, { readonly ws: WebSocket; readonly relayed: boolean; seenAt: number }>();
  const activeRequests = new Map<string, { readonly abort: AbortController; readonly relayed: boolean; seenAt: number }>();

  const announcePayload = async (status: TunnelAnnouncement['status'] = 'online') => ({
    relayKey: await relay.publicKey(),
    tunnelId: id,
    title: title || `localhost:${target.port}`,
    port: target.port,
    protocol: target.protocol,
    basePath: cleanBasePath,
    wsSupported: typeof WebSocketImpl === 'function',
    allowReaders: Boolean(allowReaders),
    ...(machineId ? { machineId } : {}),
    ...(hostname ? { hostname } : {}),
    ...(handle ? { handle } : {}),
    ...(sessionId ? { sessionId } : {}),
    startedAt,
    status,
    updatedAt: Date.now(),
  });

  const broadcastAnnounce = async (status: TunnelAnnouncement['status'] = 'online'): Promise<void> => {
    try {
      await session.signals.send(TUNNEL_ANNOUNCE_TOPIC, await announcePayload(status), {
        ttlMs: status === 'offline' ? 5_000 : announceTtlMs,
      });
    } catch { /* offline/disconnected peer will catch next heartbeat */ }
  };

  /** Answer a request with a text of the tunnel's own. */
  const refuse = (link: TunnelLink, reqId: string, status: number, error: string, text: string): Promise<void> =>
    sendWhole(link, 'res', reqId, { status, headers: [['content-type', 'text/plain; charset=utf-8']], error }, encoder.encode(text)).catch(() => {});

  const handleHttpRequest = async (link: TunnelLink, authorId: string, reqId: string, { method, path, headers }: TunnelFrameHeader, body: Uint8Array): Promise<void> => {
    const t0 = Date.now();
    const cleanMethod = String(method || 'GET').toUpperCase();
    const authorized = (): Promise<boolean> =>
      isAuthorizedPeer(session, authorId, { allowReaders: allowReaders && (cleanMethod === 'GET' || cleanMethod === 'HEAD') });
    if (!(await authorized())) {
      await refuse(link, reqId, 403, 'TUNNEL_UNAUTHORIZED', 'Forbidden: tunnel access requires an authorized page role.');
      return;
    }
    if (activeRequests.size >= MAX_CONCURRENT_REQUESTS) {
      await refuse(link, reqId, 503, 'TUNNEL_BUSY', 'Tunnel busy; retry shortly.');
      return;
    }

    const key = `${authorId}:${link.scope}:${reqId}`;
    const abort = new AbortController();
    activeRequests.set(key, { abort, relayed: link.relayed, seenAt: Date.now() });
    // For the response to start; how long it then goes on is the local server's to say
    const timer = setTimeout(() => abort.abort(fail('TUNNEL_UPSTREAM_TIMEOUT')), requestTimeoutMs);
    let write: SliceWriter | null = null;
    /** `begun`: whether the response's first slice went out. */
    const sent = { next: 0, bytes: 0, begun: Promise.resolve(false) };
    try {
      if (!/^[A-Z]{3,10}$/.test(cleanMethod)) throw fail('TUNNEL_METHOD_INVALID', `Unsupported method ${cleanMethod}`);
      const cleanPath = sanitizeTunnelPath(path);
      const upstreamHeaders = sanitizeRequestHeaders(headers);
      // The authenticated requester replaces whatever the client claimed under this name.
      if (authorHeader) upstreamHeaders.set(authorHeader, authorId);
      const init: RequestInit = {
        method: cleanMethod,
        headers: upstreamHeaders,
        redirect: 'manual',
        signal: combineSignals(lifetime, abort.signal),
      };
      if (cleanMethod !== 'GET' && cleanMethod !== 'HEAD' && body.byteLength) init.body = body as Uint8Array<ArrayBuffer>;

      const res = await fetchImpl(`${target.httpOrigin}${cleanPath}`, init);
      clearTimeout(timer);
      const content = cleanMethod === 'HEAD' ? null : res.body;
      if (content && Number(res.headers.get('content-length')) > maxResponseBytes) {
        throw fail('TUNNEL_RESPONSE_TOO_LARGE', `Response exceeds ${maxResponseBytes} byte tunnel limit.`);
      }
      const answer = write = link.writer('res', reqId, { status: res.status, headers: sanitizeResponseHeaders(res.headers, target) });
      const whileAuthorized = async (slice: Slice): Promise<void> => {
        if (!(await authorized())) throw fail('TUNNEL_UNAUTHORIZED', 'Tunnel access was revoked.');
        sent.next = slice.i + 1; // Not before: the end below takes the number of the first slice held back
        await answer(slice);
      };
      await sendSlices(content ? slicesOfStream(content, link, maxResponseBytes) : slicesOf(new Uint8Array(0), link), link.window, slice => {
        sent.bytes += slice.bytes.byteLength;
        if (slice.i) return whileAuthorized(slice);
        sent.next = 1;
        const first = answer(slice);
        sent.begun = first.then(() => true, () => false);
        return first;
      });
      onRequest?.({ method: cleanMethod, path: cleanPath, status: res.status, bytes: sent.bytes, durationMs: Date.now() - t0, authorId });
    } catch (caught) {
      const err = caught as Caught;
      const code = err?.code || 'TUNNEL_UPSTREAM_ERROR';
      if (code === 'TUNNEL_CANCELLED') return; // The client wants no more of it
      const status = code === 'TUNNEL_PATH_INVALID' || code === 'TUNNEL_METHOD_INVALID' ? 400
        : code === 'TUNNEL_UPSTREAM_TIMEOUT' ? 504 : 502;
      const msg = err?.message || 'Local dev server unreachable';
      onRequest?.({ method: method ?? cleanMethod, path: path ?? '/', status, error: msg, durationMs: Date.now() - t0, authorId });
      // A response under way has its status already: it breaks off and says why
      if (write && await sent.begun) await write({ i: sent.next, bytes: encoder.encode(code), end: 2 }).catch(() => {});
      else await refuse(link, reqId, status, code, `Tendril tunnel error (${target.httpOrigin}): ${msg}`);
    } finally {
      clearTimeout(timer);
      activeRequests.delete(key);
      abort.abort(); // Nothing more is read of it
    }
  };

  const handleRequestFrame = async (link: TunnelLink, authorId: string, header: TunnelFrameHeader, body: Uint8Array): Promise<void> => {
    if (header.t === 'cancel' || header.t === 'ping') {
      const active = activeRequests.get(`${authorId}:${link.scope}:${header.of}`);
      if (header.t === 'cancel') active?.abort.abort(fail('TUNNEL_CANCELLED'));
      else if (active) active.seenAt = Date.now();
    } else if (header.id) void handleHttpRequest(link, authorId, header.id, header, body).catch(() => {});
  };
  const refuseTooLarge = (link: TunnelLink, { id: reqId }: TunnelFrameHeader): void => {
    if (reqId) void refuse(link, reqId, 413, 'TUNNEL_REQUEST_TOO_LARGE', `Request exceeds the ${maxRequestBytes} byte tunnel limit.`);
  };

  const handleWsFrame = async (link: TunnelLink, authorId: string, msg: TunnelFrameHeader, body: Uint8Array): Promise<void> => {
    if (msg.dir !== 'c2h' || typeof msg.of !== 'string') return;
    const wsId = msg.of;
    const key = `${authorId}:${link.scope}:${wsId}`;
    const sendWsOut = (payload: TunnelFrameHeader, bytes?: Uint8Array): Promise<void> =>
      sendWhole(link, 'ws', nextId(), { ...payload, dir: 'h2c', of: wsId }, bytes);

    if (msg.t === 'open') {
      if (!(await isAuthorizedPeer(session, authorId))) {
        await sendWsOut({ t: 'close', code: 4403, reason: 'Unauthorized' });
        return;
      }
      if (typeof WebSocketImpl !== 'function') {
        await sendWsOut({ t: 'error', message: 'WebSocket client unavailable in host runtime' });
        return;
      }
      if (activeWs.size >= MAX_CONCURRENT_WS) {
        await sendWsOut({ t: 'close', code: 4429, reason: 'Too many open tunnel WebSockets' });
        return;
      }
      let cleanPath: string;
      try { cleanPath = sanitizeTunnelPath(msg.path); }
      catch {
        await sendWsOut({ t: 'close', code: 4400, reason: 'Invalid path' });
        return;
      }
      const wsUrl = `${target.wsOrigin}${cleanPath}`;
      try {
        const protocols = Array.isArray(msg.protocols) && msg.protocols.length ? msg.protocols.map(String) : undefined;
        // Node's WebSocket (undici) takes request headers in its init form; browsers have no such option.
        const ws = authorHeader
          ? new WebSocketImpl(wsUrl, { ...(protocols ? { protocols } : {}), headers: { [authorHeader]: authorId } } as unknown as string[])
          : protocols ? new WebSocketImpl(wsUrl, protocols) : new WebSocketImpl(wsUrl);
        ws.binaryType = 'arraybuffer';
        activeWs.set(key, { ws, relayed: link.relayed, seenAt: Date.now() });

        let outgoing = Promise.resolve();
        const queue = (payload: TunnelFrameHeader, bytes?: Uint8Array): void => {
          outgoing = outgoing.then(async () => {
            if (payload.t === 'msg' && !(await isAuthorizedPeer(session, authorId))) {
              ws.close(4403, 'Revoked');
              return;
            }
            if (bytes && bytes.byteLength > MAX_WS_MESSAGE_BYTES) throw fail('TUNNEL_FRAME_TOO_LARGE');
            await sendWsOut(payload, bytes);
          }).catch(async error => {
            if (payload.t === 'close') return; // The socket is closed already, and the client cannot be told
            const code = (error as Caught)?.code === 'TUNNEL_FRAME_TOO_LARGE' ? 1009 : 1011;
            const reason = code === 1009 ? 'Tunnel message too large' : 'Tunnel delivery failed';
            await sendWsOut({ t: 'close', code, reason }).catch(() => {});
            try { ws.close(4000, reason); } catch {}
          });
        };
        ws.addEventListener('open', () => queue({ t: 'opened', protocol: ws.protocol || '' }));
        ws.addEventListener('message', ev => {
          if (typeof ev.data === 'string') queue({ t: 'msg' }, encoder.encode(ev.data));
          else queue({ t: 'msg', bin: true }, ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(0));
        });
        ws.addEventListener('error', () => queue({ t: 'error', message: 'Upstream WebSocket error' }));
        ws.addEventListener('close', ev => {
          if (activeWs.get(key)?.ws === ws) activeWs.delete(key);
          queue({ t: 'close', code: ev.code || 1000, reason: ev.reason || '' });
        });
      } catch (err) {
        activeWs.delete(key);
        await sendWsOut({ t: 'error', message: (err as Caught)?.message || 'WebSocket connect failed' });
      }
      return;
    }

    const entry = activeWs.get(key);
    if (!entry) {
      // This end closed it, or restarted: the client still takes it for open
      if (msg.t !== 'close') await sendWsOut({ t: 'close', code: WS_GOING_AWAY, reason: 'WebSocket is not open' });
      return;
    }
    entry.seenAt = Date.now();
    if (msg.t === 'msg') {
      if (!(await isAuthorizedPeer(session, authorId))) {
        activeWs.delete(key);
        try { entry.ws.close(4403, 'Revoked'); } catch {}
        await sendWsOut({ t: 'close', code: 4403, reason: 'Revoked' });
        return;
      }
      if (entry.ws.readyState === 1) entry.ws.send(msg.bin ? body as Uint8Array<ArrayBuffer> : decoder.decode(body));
    } else if (msg.t === 'close') {
      activeWs.delete(key);
      try {
        entry.ws.close(typeof msg.code === 'number' && Number.isInteger(msg.code) && msg.code >= 3000 && msg.code <= 4999 ? msg.code : 1000, typeof msg.reason === 'string' ? msg.reason : '');
      } catch {}
    }
  };

  const discoverLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_DISCOVER_TOPIC], signal: lifetime })) {
      const wanted = frame.payload as { readonly tid?: string; readonly to?: string } | null | undefined;
      if ((!wanted?.tid || wanted.tid === id)
        && (!wanted?.to || wanted.to === selfId(session))) void broadcastAnnounce();
    }
  })().catch(() => {});

  const linkTo = (peer: string, relayKey: string | null): TunnelLink => relayLink(session, relay, { peer, relayKey }, lifetime);
  const requests = wholeTransfers({
    open: (frame, key) => relay.openChunk(TUNNEL_REQ_TOPIC, frame, key),
    maxBytes: maxRequestBytes,
    admits: from => isAuthorizedPeer(session, from, { allowReaders }),
    onWhole: (from, header, bytes, remoteKey) => handleRequestFrame(linkTo(from, remoteKey), from, header, bytes),
    // Nothing of it was kept; the request itself is answered 403
    onRefused: (from, header, remoteKey) => { void handleRequestFrame(linkTo(from, remoteKey), from, header, new Uint8Array(0)); },
    onTooLarge: (from, header, remoteKey) => refuseTooLarge(linkTo(from, remoteKey), header),
  });
  const wsEvents = wholeTransfers({
    open: (frame, key) => relay.openChunk(TUNNEL_WS_TOPIC, frame, key),
    maxBytes: MAX_WS_MESSAGE_BYTES,
    admits: from => isAuthorizedPeer(session, from),
    onWhole: (from, header, bytes, remoteKey) => handleWsFrame(linkTo(from, remoteKey), from, header, bytes),
    // Its first slice alone ends the socket, as a message of a device no longer allowed does
    onRefused: (from, header, remoteKey) => { void handleWsFrame(linkTo(from, remoteKey), from, header, new Uint8Array(0)).catch(() => {}); },
  });
  const relayLoop = async (topic: string, transfers: typeof requests): Promise<void> => {
    for await (const frame of session.signals.subscribe({ topics: [topic], signal: lifetime })) {
      try {
        if ((frame.payload as { readonly v?: number } | null | undefined)?.v === 2) {
          const packet = await relay.inspectStream(frame);
          if (packet) await transfers.takeSealed(packet, frame);
        } else {
          const packet = await relay.open(topic, frame);
          if (packet) await transfers.begin(frame.authorId, packet.header, packet.body, packet.remoteKey);
        }
      } catch { /* this frame only */ }
    }
  };
  const reqLoop = relayLoop(TUNNEL_REQ_TOPIC, requests).catch(() => {});
  const wsLoop = relayLoop(TUNNEL_WS_TOPIC, wsEvents).catch(() => {});

  // Direct WebRTC DataChannel fast path (`app:tunnel:<id>`): zero signal-relay hops, 48 KiB binary chunks.
  const streamLabel = `${TUNNEL_STREAM_PREFIX}${id}`;
  const releaseMesh = joinMesh(session, id, lifetime);
  const peerMesh = resolveTunnelPeers(session, peers);
  const directCleanups = new Set<() => void>();
  const directStreams = new Set<TunnelDataStream>();
  let directSeq = 0;

  const attachDirectStream = (peerId: string, stream: TunnelDataStream): void => {
    if (lifetime.aborted || directStreams.has(stream)) return;
    directStreams.add(stream);
    const link = directLink(stream, `rtc-${++directSeq}`, lifetime);
    const streamRequests = wholeTransfers({
      maxBytes: maxRequestBytes,
      admits: () => true, // The link's own device, and one stream's bounds
      onWhole: (from, header, bytes) => handleRequestFrame(link, from, header, bytes),
      onTooLarge: (_from, header) => refuseTooLarge(link, header),
    });
    const streamEvents = wholeTransfers({
      maxBytes: MAX_WS_MESSAGE_BYTES,
      admits: () => true,
      onWhole: (from, header, bytes) => handleWsFrame(link, from, header, bytes),
    });
    void (async () => {
      try {
        for await (const { header, body } of directFrames(stream, lifetime)) {
          const transfers = header.kind === 'req' ? streamRequests : header.kind === 'ws' ? streamEvents : null;
          await transfers?.takeDirect(peerId, header, body).catch(() => {});
        }
      } catch { /* stream closed */ } finally {
        directStreams.delete(stream);
        const scope = `${peerId}:${link.scope}:`;
        for (const [k, { abort }] of activeRequests) if (k.startsWith(scope)) abort.abort(fail('TUNNEL_CANCELLED'));
        for (const [k, entry] of activeWs) {
          if (!k.startsWith(scope)) continue;
          activeWs.delete(k);
          try { entry.ws.close(WS_GOING_AWAY, 'Direct tunnel stream closed'); } catch {}
        }
      }
    })();
  };

  const watchedPeers = new Set<TunnelPeerHandle>();
  const watchDirectPeer = (peerHandle: TunnelPeerHandle): void => {
    if (lifetime.aborted || watchedPeers.has(peerHandle) || !peerHandle.streams || peerHandle.streams.available === false) return;
    watchedPeers.add(peerHandle);
    const stopStream = peerHandle.streams.onStream(stream => {
      if (stream.label === streamLabel) attachDirectStream(peerHandle.peerId, stream);
    });
    const cleanup = () => { watchedPeers.delete(peerHandle); stopStream(); directCleanups.delete(cleanup); };
    directCleanups.add(cleanup);
    peerHandle.signal?.addEventListener('abort', cleanup, { once: true });
  };
  if (peerMesh) {
    for (const peerHandle of peerMesh.peers()) watchDirectPeer(peerHandle);
    const stopOnPeer = peerMesh.onPeer?.(event => {
      if (event.type === 'connected') watchDirectPeer(event.peer);
    });
    if (stopOnPeer) directCleanups.add(stopOnPeer);
  }

  // Sweep what never arrived whole and what relayed clients abandoned & heartbeat presence.
  void broadcastAnnounce('online');
  const heartbeat = setInterval(() => {
    const now = Date.now();
    requests.sweep(now);
    wsEvents.sweep(now);
    for (const { abort, relayed, seenAt } of activeRequests.values()) {
      if (relayed && now - seenAt > RELAY_IDLE_MS) abort.abort(fail('TUNNEL_CANCELLED'));
    }
    for (const [k, { ws, relayed, seenAt }] of activeWs) {
      if (!relayed || now - seenAt <= RELAY_IDLE_MS) continue;
      activeWs.delete(k);
      try { ws.close(WS_GOING_AWAY, 'Tunnel client went away'); } catch {}
    }
    void broadcastAnnounce('online');
  }, announceIntervalMs);
  (heartbeat as { unref?: () => void }).unref?.();

  const teardown = (): void => {
    clearInterval(heartbeat);
    releaseMesh();
    for (const cleanup of [...directCleanups]) { try { cleanup(); } catch {} }
    directCleanups.clear();
    for (const stream of [...directStreams]) { try { stream.close(); } catch {} }
    directStreams.clear();
    for (const { ws } of activeWs.values()) { try { ws.close(WS_GOING_AWAY, 'Tunnel stopped'); } catch {} }
    activeWs.clear();
    requests.clear();
    wsEvents.clear();
  };
  if (lifetime.aborted) teardown();
  else lifetime.addEventListener('abort', teardown, { once: true });

  const close = async (): Promise<void> => {
    if (!stop.signal.aborted) {
      teardown();
      await broadcastAnnounce('offline');
      stop.abort(fail('TUNNEL_CLOSED')); // tears down again what arrived during the announcement
    }
    await Promise.allSettled([reqLoop, wsLoop, discoverLoop]);
  };

  return Object.freeze({
    tunnelId: id,
    target,
    close,
    done: Promise.allSettled([reqLoop, wsLoop, discoverLoop]),
  });
}

/** Browser / remote client side: issue HTTP requests and open WebSockets over an E2EE Chronolog tunnel. */
export function createTunnelClient(
  session: TunnelSession,
  {
    tunnelId = 'dev',
    peer = null,
    relayKey = null,
    peers = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    signal,
  }: TunnelClientOptions = {},
): Readonly<TunnelClient> {
  if (!session?.signals) throw fail('TUNNEL_SESSION_REQUIRED', 'createTunnelClient requires a Chronolog session with signals.');
  const id = normalizeTunnelId(tunnelId);
  const stop = new AbortController();
  const lifetime = combineSignals(stop.signal, session.signal, signal);
  const relay = relayEndpoint(session, id);
  lifetime.addEventListener('abort', () => relay.close(), { once: true });
  let selected: RelayPeer | null = peer && relayKey ? { peer, relayKey } : null;
  let finding: Promise<RelayPeer> | null = null;

  function findRelay(): Promise<RelayPeer> {
    if (selected) return Promise.resolve(selected);
    return finding ??= new Promise<RelayPeer>((resolve, reject) => {
      const search = new AbortController();
      const until = combineSignals(search.signal, lifetime, AbortSignal.timeout(timeoutMs));
      const abort = (): void => {
        if (!search.signal.aborted) reject(fail('TUNNEL_RELAY_UNAVAILABLE', 'No compatible live tunnel responded.'));
      };
      if (until.aborted) { abort(); return; }
      until.addEventListener('abort', abort, { once: true });
      watchTunnels(session, {
        signal: until,
        tunnelId: id,
        peer,
        onChange(tunnels) {
          const candidate = tunnels.find(t => t.relayKey && (!relayKey || t.relayKey === relayKey));
          if (!candidate) return;
          selected = candidate;
          ensureDirectStream(candidate.peer);
          resolve(candidate);
          search.abort();
        },
      });
    }).finally(() => { finding = null; });
  }

  const pendingHttp = new Map<string, PendingRequest>(); // reqId -> pending state
  const openWs = new Map<string, { readonly handlers: TunnelWebSocketHandlers; direct: TunnelDataStream | null }>(); // `direct`: null over the relay
  let lastLatencyMs: number | null = null;
  const nextId = transferIds();
  const none = new Uint8Array(0);

  const handleWsInbound = ({ dir, of: wsId, ...msg }: TunnelFrameHeader, body: Uint8Array): void => {
    const handlers = dir !== 'h2c' || wsId === undefined ? undefined : openWs.get(wsId)?.handlers;
    if (wsId === undefined || !handlers) return;
    if (msg.t === 'opened') handlers.onOpen?.({ protocol: msg.protocol || '' });
    else if (msg.t === 'msg') handlers.onMessage?.(msg.bin ? { data: body, binary: true } : { data: decoder.decode(body), binary: false });
    else if (msg.t === 'error') handlers.onError?.(msg.message || 'WebSocket error');
    else if (msg.t === 'close') {
      openWs.delete(wsId);
      handlers.onClose?.({ code: msg.code ?? 1000, reason: msg.reason ?? '' });
    }
  };
  const inboundEvents = (open: OpenSlice | null) => wholeTransfers({
    open,
    maxBytes: MAX_WS_MESSAGE_BYTES,
    admits: () => true, // Of the one host this client has
    onWhole: (_from, header, body) => handleWsInbound(header, body),
    onTooLarge: (_from, { of: wsId }) => {
      const entry = wsId === undefined ? undefined : openWs.get(wsId);
      if (wsId === undefined || !entry) return;
      openWs.delete(wsId);
      entry.handlers.onClose?.({ code: 1009, reason: 'Tunnel message too large' });
    },
  });

  const wsEvents = inboundEvents((frame, key) => relay.openChunk(TUNNEL_WS_TOPIC, frame, key));
  const sweep = setInterval(() => wsEvents.sweep(Date.now()), 30_000);
  (sweep as { unref?: () => void }).unref?.();

  const relayLoop = async (topic: string, later: (packet: TunnelStreamPacket, frame: TunnelSignal) => Promise<void> | undefined, first: (from: string, header: TunnelFrameHeader, body: Uint8Array, remoteKey: string) => Promise<void> | undefined): Promise<void> => {
    for await (const frame of session.signals.subscribe({ topics: [topic], signal: lifetime })) {
      if (!selected) continue;
      try {
        if ((frame.payload as { readonly v?: number } | null | undefined)?.v === 2) {
          const packet = await relay.inspectStream(frame, selected.peer);
          if (packet) await later(packet, frame);
        } else {
          const packet = await relay.open(topic, frame, selected.peer, selected.relayKey);
          if (packet) await first(frame.authorId, packet.header, packet.body, packet.remoteKey);
        }
      } catch { /* this frame only */ }
    }
  };
  const resLoop = relayLoop(TUNNEL_RES_TOPIC,
    (packet, frame) => pendingHttp.get(packet.id)?.incoming.takeSealed({ i: packet.i, end: packet.end }, frame),
    (_from, header, body, remoteKey) => {
      const entry = pendingHttp.get(header.id ?? '');
      if (entry) entry.transport = 'signals';
      return entry?.incoming.begin(header, body, remoteKey);
    }).catch(() => {});
  const wsLoop = relayLoop(TUNNEL_WS_TOPIC, (packet, frame) => wsEvents.takeSealed(packet, frame),
    (from, header, body, remoteKey) => (header.dir === 'h2c' ? wsEvents.begin(from, header, body, remoteKey) : undefined)).catch(() => {});

  // Optional direct WebRTC DataChannel fast path (`app:tunnel:<id>`) over Chronolog's peer mesh.
  const streamLabel = `${TUNNEL_STREAM_PREFIX}${id}`;
  const releaseMesh = joinMesh(session, id, lifetime);
  const peerMesh = resolveTunnelPeers(session, peers);
  let directStream: TunnelDataStream | null = null;
  let directPeerId: string | null = null;
  const overStream = (stream: TunnelDataStream): TunnelLink => directLink(stream, '', lifetime);
  const takeResponse = async (header: TunnelFrameHeader, body: Uint8Array): Promise<void> => {
    const entry = pendingHttp.get(header.id ?? '');
    const end = sliceEnd(header.end);
    if (!entry || end === null || !Number.isSafeInteger(header.i)) return;
    entry.transport = 'webrtc';
    if (header.i === 0) await entry.incoming.begin(header, body, null);
    else await entry.incoming.take({ i: header.i!, bytes: body, end });
  };

  /**
   * Open or reuse a direct DataChannel stream for `targetPeer`.
   * Reuses an in-flight `'connecting'` stream instead of leaking duplicate channels on concurrent requests.
   */
  const ensureDirectStream = (targetPeer: string): TunnelDataStream | null => {
    if (!peerMesh || lifetime.aborted) return null;
    if (directStream && directPeerId === targetPeer && !directStream.signal?.aborted
      && (directStream.readyState === 'open' || directStream.readyState === 'connecting')) {
      return directStream;
    }
    if (directStream && (directStream.readyState === 'closed' || directStream.readyState === 'closing'
      || directStream.signal?.aborted || directPeerId !== targetPeer)) {
      try { directStream.close(); } catch {}
      directStream = null;
      directPeerId = null;
    }
    const handle = peerMesh.peers().find(p => p.peerId === targetPeer && p.streams && p.streams.available !== false && !p.signal?.aborted);
    if (!handle?.streams) return null;
    try {
      const opened = handle.streams.open(streamLabel, { ordered: true });
      directStream = opened;
      directPeerId = targetPeer;
      void (async () => {
        try {
          const events = inboundEvents(null);
          for await (const { header, body } of directFrames(opened, lifetime)) {
            await (header.kind === 'res' ? takeResponse(header, body) : header.kind === 'ws' ? events.takeDirect(targetPeer, header, body) : undefined)?.catch(() => {});
          }
        } catch { /* closed */ } finally {
          if (directStream === opened) { directStream = null; directPeerId = null; }
          // The host drops what it held for this stream: nothing more comes for these
          for (const entry of [...pendingHttp.values()]) if (entry.direct === opened) {
            entry.broke(fail('TUNNEL_DIRECT_CLOSED', 'The direct tunnel connection closed before the response ended.'));
          }
          for (const [wsId, entry] of openWs) if (entry.direct === opened) {
            openWs.delete(wsId);
            entry.handlers.onClose?.({ code: 1006, reason: 'Direct tunnel connection closed' });
          }
        }
      })();
      return opened.readyState === 'open' || opened.readyState === 'connecting' ? opened : null;
    } catch {
      return null;
    }
  };

  /** Briefly wait for a `'connecting'` WebRTC DataChannel to reach `'open'` before falling back to relayed signals. */
  const waitForDirectOpen = async (stream: TunnelDataStream | null, sig: AbortSignal, maxWaitMs: number = 400): Promise<TunnelDataStream | null> => {
    if (!stream) return null;
    const state = (): string => String(stream.readyState);
    if (state() === 'open' && !stream.signal?.aborted) return stream;
    if (state() !== 'connecting' || stream.signal?.aborted || sig.aborted) return null;
    const deadline = Date.now() + maxWaitMs;
    while (Date.now() < deadline) {
      if (sig.aborted || stream.signal?.aborted) return null;
      const cur = state();
      if (cur === 'open') return stream;
      if (cur !== 'connecting') return null;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    return state() === 'open' && !stream.signal?.aborted ? stream : null;
  };

  if (peer) ensureDirectStream(peer);
  const stopDirectWatch = peerMesh?.onPeer?.(event => {
    if (event.type === 'connected') {
      const targetPeer = selected?.peer ?? peer;
      if (targetPeer && event.peer.peerId === targetPeer) ensureDirectStream(targetPeer);
    } else if (event.type === 'disconnected' && event.peer.peerId === directPeerId) {
      try { directStream?.close(); } catch {}
      directStream = null;
      directPeerId = null;
    }
  });

  const streamTunneled = async ({ method = 'GET', path = '/', headers = [], body = null, signal: reqSignal }: TunneledRequest = {}): Promise<TunneledStream> => {
    const cleanPath = sanitizeTunnelPath(path);
    // A `Headers` has no JSON form of its own: it goes as pairs
    const sentHeaders = headers instanceof Headers ? headerPairs(headers) : headers;
    const reqId = nextId();
    const bodyBytes = body instanceof Uint8Array
      ? body
      : body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : typeof body === 'string'
          ? encoder.encode(body)
          : none;
    if (bodyBytes.byteLength > DEFAULT_MAX_REQUEST_BYTES) {
      throw fail('TUNNEL_REQUEST_TOO_LARGE', `Request exceeds the ${DEFAULT_MAX_REQUEST_BYTES} byte tunnel limit.`);
    }
    const merged = combineSignals(lifetime, reqSignal);
    if (merged.aborted) throw merged.reason || fail('TUNNEL_ABORTED');
    const startedAt = Date.now();

    return new Promise<TunneledStream>((resolve, reject) => {
      let answered = false;
      let link: TunnelLink | null = null; // the way the request went
      let output!: ReadableStreamDefaultController<Uint8Array>;
      const tell = (t: 'cancel' | 'ping'): void => {
        if (link && !lifetime.aborted) void sendWhole(link, 'req', nextId(), { t, of: reqId }).catch(() => {});
      };
      const finish = (): boolean => {
        if (!pendingHttp.delete(reqId)) return false;
        clearTimeout(timer);
        clearInterval(ping);
        merged.removeEventListener('abort', onAbort);
        return true;
      };
      const broke = (error: unknown): void => {
        if (!finish()) return;
        if (answered) output.error(error);
        else reject(error);
      };
      const giveUp = (error: unknown): void => { broke(error); tell('cancel'); };
      const onAbort = (): void => giveUp(merged.reason || fail('TUNNEL_ABORTED'));
      const responseBody = new ReadableStream<Uint8Array>({
        start(controller) { output = controller; },
        cancel() { if (finish()) tell('cancel'); },
      }, new ByteLengthQueuingStrategy({ highWaterMark: DEFAULT_MAX_RESPONSE_BYTES }));

      let timer = setTimeout(() => {
        // A restarted tunnel has a new endpoint key, which its next announcement names
        if (!pendingHttp.get(reqId)?.direct && !relayKey) selected = null;
        giveUp(fail('TUNNEL_REQUEST_TIMEOUT', `Tunnel request timed out after ${timeoutMs}ms (${method} ${cleanPath})`));
      }, timeoutMs);
      const ping = setInterval(() => { if (link?.relayed) tell('ping'); }, RELAY_PING_MS);
      (ping as { unref?: () => void }).unref?.();

      const incoming: Incoming = new Incoming((frame, key) => relay.openChunk(TUNNEL_RES_TOPIC, frame, key), Infinity, ({ bytes, end }) => {
        const entry = pendingHttp.get(reqId);
        if (!entry) return;
        clearTimeout(timer);
        // The host sends something at least every `STREAM_KEEPALIVE_MS`
        timer = setTimeout(() => giveUp(fail('TUNNEL_RESPONSE_INTERRUPTED', `The rest of the tunnel response did not arrive (${method} ${cleanPath})`)), Math.max(timeoutMs, DEFAULT_TIMEOUT_MS));
        if (!answered) {
          answered = true;
          lastLatencyMs = Math.max(1, Date.now() - startedAt);
          const { status, headers: answeredHeaders, error } = incoming.header ?? {};
          resolve({
            status: typeof status === 'number' ? status : 502,
            headers: Array.isArray(answeredHeaders) ? answeredHeaders : [],
            body: responseBody,
            ...(error ? { error } : {}),
            transport: entry.transport,
            latencyMs: lastLatencyMs,
          });
        }
        if (end === 2) {
          const code = decoder.decode(bytes);
          broke(fail(/^[A-Z][A-Z0-9_]{1,63}$/u.test(code) ? code : 'TUNNEL_UPSTREAM_ERROR', 'The tunnel response broke off.'));
          return;
        }
        if (bytes.byteLength) output.enqueue(bytes);
        if ((output.desiredSize ?? 0) < 0) giveUp(fail('TUNNEL_RESPONSE_TOO_LARGE', 'More of the tunnel response is unread than this device holds.'));
        else if (end && finish()) output.close();
      });
      const entry: PendingRequest = { incoming, transport: 'signals', direct: null, broke };
      pendingHttp.set(reqId, entry);
      merged.addEventListener('abort', onAbort, { once: true });

      const sendReq = async (): Promise<void> => {
        const header = { method, path: cleanPath, headers: sentHeaders };
        const write = async (over: TunnelLink): Promise<void> => {
          link = over;
          const writer = over.writer('req', reqId, header);
          await sendSlices(slicesOf(bodyBytes, over), over.window, async slice => {
            // An answer may come before the whole request went out: no more of it is wanted then
            if (pendingHttp.has(reqId)) await writer(slice);
          });
        };
        const directPeer = selected?.peer ?? peer;
        const direct = directPeer ? await waitForDirectOpen(ensureDirectStream(directPeer), merged) : null;
        if (direct && direct.readyState === 'open') {
          try {
            await write(overStream(direct));
            entry.direct = direct;
            return;
          } catch (err) {
            if (merged.aborted || answered) throw err;
            // Direct DataChannel closed or congested before the request went out: use the signal relay.
            if (directStream === direct) {
              try { direct.close(); } catch {}
              directStream = null;
              directPeerId = null;
            }
          }
        }
        const recipient = await findRelay();
        if (pendingHttp.has(reqId)) await write(relayLink(session, relay, recipient, lifetime));
      };
      void sendReq().catch(broke);
    });
  };

  const fetchTunneled = async (request: TunneledRequest = {}): Promise<TunneledResponse> => {
    const startedAt = Date.now();
    const { body, ...answer } = await streamTunneled(request);
    const reader = body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    const stopped = new AbortController();
    const giveUp = (error: Error): void => { stopped.abort(error); void reader.cancel(error).catch(() => {}); };
    const timer = setTimeout(() => giveUp(fail('TUNNEL_REQUEST_TIMEOUT', `Tunnel response took longer than ${timeoutMs}ms (${request.method ?? 'GET'} ${request.path ?? '/'})`)),
      Math.max(0, timeoutMs - (Date.now() - startedAt)));
    try {
      for (;;) {
        const { done, value } = await reader.read();
        stopped.signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > DEFAULT_MAX_RESPONSE_BYTES) {
          giveUp(fail('TUNNEL_RESPONSE_TOO_LARGE', `Response exceeds ${DEFAULT_MAX_RESPONSE_BYTES} byte tunnel limit.`));
          stopped.signal.throwIfAborted();
        }
        parts.push(value);
      }
    } finally { clearTimeout(timer); }
    lastLatencyMs = Math.max(1, Date.now() - startedAt);
    return { ...answer, body: concatBytes(parts), latencyMs: lastLatencyMs };
  };

  const openWebSocket: TunnelClient['openWebSocket'] = (path, protocols = [], handlers = {}) => {
    const cleanPath = sanitizeTunnelPath(path);
    const wsId = nextId();
    const entry: { readonly handlers: TunnelWebSocketHandlers; direct: TunnelDataStream | null } = { handlers, direct: null };
    openWs.set(wsId, entry);
    let wsStarted = false;

    const sendFrame = async (payload: TunnelFrameHeader, bytes?: Uint8Array): Promise<void> => {
      if (bytes && bytes.byteLength > MAX_WS_MESSAGE_BYTES) throw fail('TUNNEL_FRAME_TOO_LARGE', `A tunneled WebSocket message has at most ${MAX_WS_MESSAGE_BYTES} bytes.`);
      if (!wsStarted) {
        wsStarted = true;
        const directPeer = selected?.peer ?? peer;
        const candidate = directPeer ? await waitForDirectOpen(ensureDirectStream(directPeer), lifetime) : null;
        if (candidate && candidate.readyState === 'open') entry.direct = candidate;
      }
      const header: TunnelFrameHeader = { ...payload, of: wsId, dir: 'c2h' };
      if (entry.direct) {
        try {
          await sendWhole(overStream(entry.direct), 'ws', nextId(), header, bytes);
          return;
        } catch (err) {
          if (payload.t !== 'open') throw err;
          entry.direct = null;
        }
      }
      await sendWhole(relayLink(session, relay, await findRelay(), lifetime), 'ws', nextId(), header, bytes);
    };

    let outgoing = Promise.resolve();
    const enqueue = (payload: TunnelFrameHeader, body?: Uint8Array): Promise<void> => {
      outgoing = outgoing.then(async () => {
        if (!openWs.has(wsId)) return;
        try {
          await sendFrame(payload, body);
          if (payload.t === 'close') openWs.delete(wsId);
        } catch (caught) {
          const error = caught as Caught;
          openWs.delete(wsId);
          const code = error?.code === 'TUNNEL_FRAME_TOO_LARGE' ? 1009 : 1011;
          const reason = error?.message || 'Tunnel delivery failed';
          if (code === 1009) await sendFrame({ t: 'close', code: 1000, reason: 'Tunnel message too large' }).catch(() => {});
          handlers.onError?.(reason);
          handlers.onClose?.({ code, reason });
        }
      });
      return outgoing;
    };
    void enqueue({ t: 'open', path: cleanPath, ...(protocols?.length ? { protocols } : {}) });
    const ping = setInterval(() => {
      if (openWs.get(wsId) !== entry || lifetime.aborted) clearInterval(ping);
      else if (!entry.direct) void enqueue({ t: 'ping' });
    }, RELAY_PING_MS);
    (ping as { unref?: () => void }).unref?.();

    return Object.freeze({
      id: wsId,
      send(data: string | Uint8Array | ArrayBuffer) {
        if (typeof data === 'string') return enqueue({ t: 'msg' }, encoder.encode(data));
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        return enqueue({ t: 'msg', bin: true }, bytes);
      },
      close(code: number = 1000, reason: string = '') {
        return enqueue({ t: 'close', code, reason });
      },
    });
  };

  // Each pending request rejects by itself on this signal (`fetchTunneled`).
  const teardown = (): void => {
    clearInterval(sweep);
    releaseMesh();
    stopDirectWatch?.();
    const sockets = [...openWs.values()];
    openWs.clear();
    try { directStream?.close(); } catch {}
    directStream = null;
    directPeerId = null;
    for (const { handlers } of sockets) handlers.onClose?.({ code: 1001, reason: 'Tunnel closed' });
  };
  if (lifetime.aborted) teardown();
  else lifetime.addEventListener('abort', teardown, { once: true });
  const close = (): void => { if (!stop.signal.aborted) stop.abort(fail('TUNNEL_CLOSED')); };

  return Object.freeze({
    tunnelId: id,
    peer,
    fetch: fetchTunneled,
    stream: streamTunneled,
    openWebSocket,
    stats: () => ({
      transport: (directStream?.readyState === 'open' && !directStream.signal?.aborted ? 'webrtc' : 'signals') as 'webrtc' | 'signals',
      latencyMs: lastLatencyMs,
      openWebSockets: openWs.size,
      inFlightHttp: pendingHttp.size,
    }),
    close,
    done: Promise.allSettled([resLoop, wsLoop]),
  });
}

/** Watch currently online E2EE tunnels announced on a session with honest TTL auto-expiry. */
export function watchTunnels(
  session: TunnelSession,
  { onChange, signal, tunnelId = null, peer: requestedPeer = null }: WatchTunnelsOptions = {},
): Readonly<TunnelWatcher> {
  if (!session?.signals) throw fail('TUNNEL_SESSION_REQUIRED', 'watchTunnels requires a Chronolog session with signals.');
  const stop = new AbortController();
  const lifetime = combineSignals(stop.signal, session.signal, signal);
  const tunnels = new Map<string, TunnelDescriptor>(); // `${authorId}:${tunnelId}` -> entry
  let expiryTimer: ReturnType<typeof setTimeout> | null = null;

  const list = (): TunnelDescriptor[] => {
    const now = Date.now();
    const out: TunnelDescriptor[] = [];
    for (const [k, entry] of tunnels) {
      if (entry.expiresAt <= now) { tunnels.delete(k); continue; }
      out.push({ ...entry });
    }
    return out.sort((a, b) => (a.title || a.tunnelId).localeCompare(b.title || b.tunnelId));
  };

  const emit = (): void => {
    try { onChange?.(list()); } catch { /* UI callback */ }
  };

  const scheduleExpiry = (): void => {
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
    let nextAt = Infinity;
    for (const entry of tunnels.values()) {
      if (entry.expiresAt < nextAt) nextAt = entry.expiresAt;
    }
    if (!Number.isFinite(nextAt)) return;
    expiryTimer = setTimeout(() => {
      expiryTimer = null;
      const now = Date.now();
      let dropped = false;
      for (const [k, entry] of tunnels) {
        if (entry.expiresAt <= now) { tunnels.delete(k); dropped = true; }
      }
      if (dropped) emit();
      scheduleExpiry();
    }, Math.max(25, nextAt - Date.now() + 25));
    (expiryTimer as { unref?: () => void }).unref?.();
  };

  const loop = (async () => {
    try {
      for await (const frame of session.signals.subscribe({ topics: [TUNNEL_ANNOUNCE_TOPIC], signal: lifetime })) {
        const p = frame.payload as Partial<TunnelAnnouncement> | null | undefined;
        if (!p || typeof p.tunnelId !== 'string' || !TUNNEL_ID_RE.test(p.tunnelId)) continue;
        const peer = frame.authorId;
        if ((tunnelId && p.tunnelId !== tunnelId) || (requestedPeer && peer !== requestedPeer)) continue;
        const relayKey = typeof p.relayKey === 'string' ? p.relayKey : null;
        const key = `${peer}:${p.tunnelId}:${relayKey ?? ''}`;
        if (p.status === 'offline') {
          if (tunnels.delete(key)) { emit(); scheduleExpiry(); }
          continue;
        }
        const now = Date.now();
        const remaining = typeof frame.expiresAtMs === 'number' ? frame.expiresAtMs - now : frame.ttlMs ?? 25_000;
        if (remaining <= 0) continue;
        const ttl = Math.min(remaining, 30_000);
        tunnels.set(key, {
          key,
          relayKey,
          tunnelId: p.tunnelId,
          peer,
          title: typeof p.title === 'string' && p.title ? p.title : p.tunnelId,
          port: typeof p.port === 'number' && Number.isInteger(p.port) ? p.port : null,
          protocol: p.protocol === 'https' ? 'https' : 'http',
          basePath: typeof p.basePath === 'string' && p.basePath.startsWith('/') ? p.basePath : '/',
          wsSupported: Boolean(p.wsSupported),
          allowReaders: Boolean(p.allowReaders),
          machineId: p.machineId ?? null,
          hostname: p.hostname ?? null,
          handle: p.handle ?? null,
          sessionId: p.sessionId ?? null,
          startedAt: p.startedAt ?? Date.now(),
          updatedAt: Date.now(),
          expiresAt: Date.now() + ttl,
        });
        emit();
        scheduleExpiry();
      }
    } catch { /* closed */ }
  })();

  void sendSignalReliable(session, TUNNEL_DISCOVER_TOPIC, {
    ...(tunnelId ? { tid: tunnelId } : {}),
    ...(requestedPeer ? { to: requestedPeer } : {}),
  }, { ttlMs: 3_000, signal: lifetime }).catch(() => {});

  const close = (): void => {
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
    if (!stop.signal.aborted) stop.abort(fail('TUNNEL_WATCH_CLOSED'));
  };

  return Object.freeze({
    list,
    get: (id: string) => list().find(t => t.tunnelId === id) ?? null,
    close,
    done: loop,
  });
}
