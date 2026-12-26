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

import { sealKeyBytes, openKeyBytes } from '../contract/key-envelope.mjs';

/** @typedef {import('./tunnel-types.mjs').TunnelSession} TunnelSession */
/** @typedef {import('./tunnel-types.mjs').TunnelSignal} TunnelSignal */
/** @typedef {import('./tunnel-types.mjs').LoopbackTarget} LoopbackTarget */
/** @typedef {import('./tunnel-types.mjs').TunnelHeaders} TunnelHeaders */
/** @typedef {import('./tunnel-types.mjs').TunnelAnnouncement} TunnelAnnouncement */
/** @typedef {import('./tunnel-types.mjs').TunnelDescriptor} TunnelDescriptor */
/** @typedef {import('./tunnel-types.mjs').TunnelRequestInfo} TunnelRequestInfo */
/** @typedef {import('./tunnel-types.mjs').ServeLocalTunnelOptions} ServeLocalTunnelOptions */
/** @typedef {import('./tunnel-types.mjs').ServedLocalTunnel} ServedLocalTunnel */
/** @typedef {import('./tunnel-types.mjs').TunneledRequest} TunneledRequest */
/** @typedef {import('./tunnel-types.mjs').TunneledResponse} TunneledResponse */
/** @typedef {import('./tunnel-types.mjs').TunnelWebSocketHandlers} TunnelWebSocketHandlers */
/** @typedef {import('./tunnel-types.mjs').TunnelWebSocketHandle} TunnelWebSocketHandle */
/** @typedef {import('./tunnel-types.mjs').TunnelClientOptions} TunnelClientOptions */
/** @typedef {import('./tunnel-types.mjs').TunnelClient} TunnelClient */
/** @typedef {import('./tunnel-types.mjs').WatchTunnelsOptions} WatchTunnelsOptions */
/** @typedef {import('./tunnel-types.mjs').TunnelWatcher} TunnelWatcher */
/** @typedef {import('./tunnel-types.mjs').TunnelFrameHeader} TunnelFrameHeader */
/** @typedef {import('./tunnel-types.mjs').TunnelPacket} TunnelPacket */
/** @typedef {import('./tunnel-types.mjs').TunnelStreamPacket} TunnelStreamPacket */
/** @typedef {import('./tunnel-types.mjs').TunnelDataStream} TunnelDataStream */
/** @typedef {import('./tunnel-types.mjs').TunnelPeerHandle} TunnelPeerHandle */
/** @typedef {import('./tunnel-types.mjs').TunnelPeers} TunnelPeers */
/** @typedef {import('./log-primitives.mjs').Caught} Caught */
/** The authenticated other end: its device key and its tunnel endpoint key. @typedef {{ readonly peer: string, readonly relayKey: string | null }} RelayPeer */
/** What a response starts with. @typedef {{ readonly status: number, readonly headers: readonly (readonly [string, string])[], readonly error?: string }} ResponseMeta */
/** A request whose slices are arriving. @typedef {{ method?: string, path?: string, headers?: TunnelFrameHeader['headers'], remoteKey: string | null, streamKey: CryptoKey | null, readonly parts: Map<number, Uint8Array>, readonly rawParts: Map<number, TunnelSignal>, readonly n: number, bytes: number, readonly createdAt: number }} RequestAssembly */
/**
 * A request waiting for its response's slices.
 * @typedef {{
 *   resolve(response: TunneledResponse): void,
 *   reject(error: unknown): void,
 *   readonly timer: ReturnType<typeof setTimeout>,
 *   cleanup(): void,
 *   streamKey: CryptoKey | null,
 *   readonly parts: Map<number, Uint8Array>,
 *   readonly rawParts: Map<number, TunnelSignal>,
 *   bytes: number,
 *   n: number | null,
 *   status: number | null,
 *   headers: readonly (readonly [string, string])[] | null,
 *   error: string | null,
 *   transport: 'webrtc' | 'signals',
 *   readonly startedAt: number,
 * }} PendingRequest
 */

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
const SIGNAL_RAW_CHUNK_BYTES = 2_048; // Chunk 0: ML-KEM-768 encapsulation + endpoint key + headers + ML-DSA-65 proof
const SIGNAL_STREAM_CHUNK_BYTES = 6_144; // Continuation chunks 1..n-1: AES-256-GCM under chunk 0's ephemeral transfer key
const DIRECT_CHUNK_BYTES = 49_152; // 48 KiB binary chunks over ML-KEM-768 + DTLS authenticated WebRTC DataChannel
const DIRECT_HIGH_WATER_BYTES = 512 * 1024;
const SIGNAL_PIPELINE_CONCURRENCY = 6;
const DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_REQUESTS = 32;
const MAX_CONCURRENT_WS = 16;
const MAX_PENDING_ASSEMBLIES = 64;
const MAX_SIGNAL_CHUNKS = 1 + Math.ceil(DEFAULT_MAX_RESPONSE_BYTES / SIGNAL_STREAM_CHUNK_BYTES);
const TRANSIENT_SIGNAL_ERRORS = new Set(['SIGNAL_ROUTE_UNAVAILABLE', 'SIGNAL_BACKPRESSURE', 'SIGNAL_SEND_TIMEOUT']);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fail = (/** @type {string} */ code, message = code) => Object.assign(new Error(message), { code });

/** @param {(AbortSignal | null | undefined)[]} signals */
function combineSignals(...signals) {
  const list = signals.filter(signal => !!signal);
  if (!list.length) return new AbortController().signal;
  if (list.length === 1) return list[0];
  return AbortSignal.any(list);
}

/** @param {Uint8Array} bytes */
function bytesToBase64(bytes) {
  if (!bytes.byteLength) return '';
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let binary = '';
  for (let i = 0; i < bytes.byteLength; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, Math.min(bytes.byteLength, i + 0x8000)));
  }
  return btoa(binary);
}

/**
 * Split `bodyBytes` into chunk 0 (up to `SIGNAL_RAW_CHUNK_BYTES`) and continuation slices (up to `SIGNAL_STREAM_CHUNK_BYTES`).
 * @param {number} totalBytes
 * @returns {{ readonly start: number, readonly end: number }[]}
 */
function chunkBounds(totalBytes) {
  if (totalBytes <= SIGNAL_RAW_CHUNK_BYTES) return [{ start: 0, end: totalBytes }];
  const out = [{ start: 0, end: SIGNAL_RAW_CHUNK_BYTES }];
  for (let offset = SIGNAL_RAW_CHUNK_BYTES; offset < totalBytes; offset += SIGNAL_STREAM_CHUNK_BYTES) {
    out.push({ start: offset, end: Math.min(totalBytes, offset + SIGNAL_STREAM_CHUNK_BYTES) });
  }
  return out;
}

/**
 * Run `fn` for indices `0..count-1` with bounded concurrency.
 * @param {number} count
 * @param {number} concurrency
 * @param {(index: number) => Promise<void>} fn
 */
async function runPipelined(count, concurrency, fn) {
  let next = 0;
  const worker = async () => {
    while (next < count) {
      const idx = next++;
      await fn(idx);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, count) }, worker));
}

/** @param {string} b64 */
function base64ToBytes(b64) {
  if (!b64) return new Uint8Array(0);
  if (typeof Buffer !== 'undefined') {
    const buf = Buffer.from(b64, 'base64');
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}

/** @param {readonly Uint8Array[]} chunks */
function concatBytes(chunks) {
  if (!chunks.length) return new Uint8Array(0);
  if (chunks.length === 1) return chunks[0];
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

/**
 * Encode a binary tunnel plaintext frame: [u32 headerLen][utf8 json header][raw payload].
 * @param {object} header @param {Uint8Array | ArrayBuffer | null} [payload]
 */
export function encodeTunnelBinaryFrame(header, payload = null) {
  const headBytes = encoder.encode(JSON.stringify(header));
  const body = payload instanceof Uint8Array ? payload : payload ? new Uint8Array(payload) : new Uint8Array(0);
  const out = new Uint8Array(4 + headBytes.byteLength + body.byteLength);
  new DataView(out.buffer, out.byteOffset, 4).setUint32(0, headBytes.byteLength, false);
  out.set(headBytes, 4);
  if (body.byteLength) out.set(body, 4 + headBytes.byteLength);
  return out;
}

/**
 * Decode a binary tunnel plaintext frame.
 * @param {Uint8Array | ArrayBuffer} raw
 * @returns {{ readonly header: TunnelFrameHeader, readonly body: Uint8Array }}
 */
export function decodeTunnelBinaryFrame(raw) {
  const bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
  if (bytes.byteLength < 4) throw fail('TUNNEL_FRAME_INVALID', 'Truncated tunnel frame');
  const headLen = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, false);
  if (4 + headLen > bytes.byteLength || headLen > 64 * 1024) throw fail('TUNNEL_FRAME_INVALID', 'Invalid tunnel frame header length');
  const header = JSON.parse(decoder.decode(bytes.subarray(4, 4 + headLen)));
  const body = bytes.subarray(4 + headLen);
  return { header, body };
}

/**
 * Validate and normalize a local loopback target (`127.0.0.1`, `::1`, or `localhost` + port).
 * Refuses non-loopback hosts, wildcard binds (`0.0.0.0`), and invalid ports to prevent SSRF.
 * @param {{ host?: string, port?: number | string, protocol?: string }} [target]
 * @returns {LoopbackTarget}
 */
export function assertLoopbackTarget({ host = '127.0.0.1', port, protocol = 'http' } = {}) {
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

/**
 * Validate a relative request path + query (rejects absolute URLs, `//host`, and CRLF injection).
 * @param {string | null | undefined} rawPath
 */
export function sanitizeTunnelPath(rawPath) {
  const str = typeof rawPath === 'string' && rawPath.length ? rawPath : '/';
  if (!str.startsWith('/') || str.startsWith('//') || /[\r\n\0]/.test(str)) {
    throw fail('TUNNEL_PATH_INVALID', `Invalid tunnel path: "${str.slice(0, 80)}"`);
  }
  return str;
}

/** @param {string} [raw] */
export function normalizeTunnelId(raw) {
  const id = String(raw ?? 'dev').trim().toLowerCase();
  if (!TUNNEL_ID_RE.test(id)) {
    throw fail('TUNNEL_ID_INVALID', `Invalid tunnel id "${raw}". Use lowercase letters, digits, hyphens, or underscores.`);
  }
  return id;
}

/**
 * Derive an isolated preview sandbox origin (`preview-<token>.<baseDomain>` or
 * `preview-<token>.localhost:<port>`) from a Tendril page's location.
 * @param {string} [tunnelId]
 * @param {{ readonly locationLike?: { readonly protocol?: string, readonly hostname?: string, readonly port?: string } | null, readonly previewOrigin?: string | null, readonly instanceId?: string | null }} [options]
 */
export function previewOriginForTunnel(tunnelId = 'dev', {
  locationLike = typeof location !== 'undefined' ? location : null, previewOrigin = null, instanceId = null,
} = {}) {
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


/** Headers as name and value pairs. @param {TunnelHeaders | null | undefined} input @returns {readonly (readonly [string, string])[]} */
const headerPairs = input => input instanceof Headers
  ? [...input.entries()]
  : Array.isArray(input)
    ? input
    : Object.entries(input ?? {});

/**
 * Strip framing blockers and rewrite loopback redirects to stay inside the isolated preview origin.
 * @param {TunnelHeaders} headersInput @param {Pick<LoopbackTarget, 'port'>} target
 * @returns {[string, string][]}
 */
export function sanitizeResponseHeaders(headersInput, target) {
  /** @type {[string, string][]} */
  const pairs = [];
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

/** @param {TunnelHeaders | null | undefined} headersInput */
function sanitizeRequestHeaders(headersInput) {
  const out = new Headers();
  for (const [rawName, rawVal] of headerPairs(headersInput)) {
    const name = String(rawName).toLowerCase();
    if (!name || REQ_FORBIDDEN_HEADERS.has(name) || name.startsWith('sec-')) continue;
    try { out.append(name, String(rawVal ?? '')); } catch { /* ignore invalid header */ }
  }
  return out;
}

/**
 * The page log's authority says who may use a tunnel: writers, and readers where it allows them
 * @param {TunnelSession} session @param {string} authorId
 */
async function isAuthorizedPeer(session, authorId, { allowReaders = false } = {}) {
  if (typeof authorId !== 'string' || !authorId || typeof session.can !== 'function') return false;
  try {
    if (await session.can('write', authorId)) return true;
    return allowReaders && await session.can('read', authorId);
  } catch {
    return false;
  }
}

/** This device's authenticated signal author id: the 64-hex principal id in Chronolog 0.4.0, falling back to `identity.publicKey` for mocks. */
const selfKey = (/** @type {TunnelSession} */ session) => /** @type {{ readonly id?: string }} */ (session).id ?? session.identity?.publicKey ?? session.publicKeyHex ?? null;

// Chronolog authenticates each signal. Independent ephemeral ML-KEM-768 endpoint keys
// keep tunnel traffic private from other admitted application members. Each frame
// has a fresh encapsulation; endpoint identities, key fingerprints, topic and page
// are authenticated as HPKE context. There is no classical-only tunnel suite.
const PRINCIPAL_HEAD = new Uint8Array([
  ...encoder.encode('chronolog/principal/v2'),
  0x82, 0x69, ...encoder.encode('ml-dsa-65'), 0x59, 0x07, 0xa0,
]);

/** @param {TunnelSession} session @param {string} tunnelId */
function relayEndpoint(session, tunnelId) {
  const author = selfKey(session);
  let /** @type {Promise<{ readonly publicKey: string, readonly privateKey: Uint8Array, readonly hash: string }> | undefined} */ localKeys, closed = false;
  const bytesToHex = (/** @type {Uint8Array} */ bytes) => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const domain = 'tendriller-tunnel-relay/v1/ML-KEM-768';
  /** @type {Map<string, Promise<string>>} */
  const fpCache = new Map();
  const fingerprint = (/** @type {string} */ value) => {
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
    return localKeys ??= import('@chronolog/peer-session').then(({ createWrapKeyPair }) => createWrapKeyPair()).then(async pair => {
      if (closed) { pair.privateKey.fill(0); throw fail('TUNNEL_CLOSED'); }
      return { ...pair, hash: await fingerprint(pair.publicKey) };
    });
  };
  const authorHash = fingerprint(author ?? '');
  const principalHash = typeof author === 'string' && /^[0-9a-f]{3904}$/u.test(author)
    ? (async () => {
      const combined = new Uint8Array(PRINCIPAL_HEAD.length + 1952);
      combined.set(PRINCIPAL_HEAD, 0);
      for (let i = 0; i < 1952; i++) combined[PRINCIPAL_HEAD.length + i] = Number.parseInt(author.slice(i * 2, i * 2 + 2), 16);
      return fingerprint(bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', combined))));
    })()
    : null;
  const selfHashFor = (/** @type {string} */ peerId) => (principalHash && /^[0-9a-f]{64}$/u.test(peerId) ? principalHash : authorHash);
  /** @param {unknown} key @returns {key is string} */
  const validKey = key => typeof key === 'string' && /^[0-9a-f]{2368}$/u.test(key);
  const context = (/** @type {string} */ topic, /** @type {string} */ sender, /** @type {string} */ recipient, /** @type {string} */ fromKey, /** @type {string} */ toKey) =>
    JSON.stringify(['tunnel', session.applicationId ?? '', tunnelId, topic, sender, recipient, fromKey, toKey]);
  const streamIv = (/** @type {number} */ index) => {
    const iv = new Uint8Array(12);
    iv[0] = 0x74; iv[1] = 0x75; iv[2] = 0x6e; iv[3] = 0x32; // 'tun2'
    new DataView(iv.buffer).setUint32(8, index >>> 0, false);
    return iv;
  };
  const streamAad = (/** @type {string} */ topic, /** @type {string} */ sender, /** @type {string} */ recipient, /** @type {string} */ id, /** @type {number} */ i, /** @type {number} */ n) =>
    encoder.encode(JSON.stringify(['tunnel-stream-v2', session.applicationId ?? '', tunnelId, topic, sender, recipient, id, i, n]));
  return {
    publicKey: async () => (await local()).publicKey,
    close() { closed = true; void localKeys?.then(pair => pair.privateKey.fill(0), () => {}); },
    /** Generate an ephemeral 256-bit AES-GCM key for multi-chunk continuation frames. */
    async createTransferKey() {
      const raw = crypto.getRandomValues(new Uint8Array(32));
      const rawB64 = bytesToBase64(raw);
      const key = await crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt']);
      raw.fill(0);
      return { rawB64, key };
    },
    /** Import a 256-bit AES-GCM transfer key unwrapped from chunk 0. */
    async importTransferKey(/** @type {string} */ rawB64) {
      const raw = base64ToBytes(rawB64);
      if (raw.byteLength !== 32) { raw.fill(0); return null; }
      try {
        return await crypto.subtle.importKey('raw', /** @type {Uint8Array<ArrayBuffer>} */ (raw), { name: 'AES-GCM' }, false, ['decrypt']);
      } finally {
        raw.fill(0);
      }
    },
    /** @param {string} topic @param {string} to @param {string | null} toKey @param {TunnelFrameHeader} frame @param {Uint8Array | null} [body] @returns {Promise<TunnelPacket>} */
    async seal(topic, to, toKey, frame, body) {
      if (!author || !to || !validKey(toKey)) throw fail('TUNNEL_RELAY_KEY_REQUIRED');
      const current = await local();
      const [sender, recipient, toHash] = await Promise.all([selfHashFor(to), fingerprint(to), fingerprint(toKey)]);
      const plaintext = encodeTunnelBinaryFrame(frame, body);
      let envelope;
      try { envelope = await sealKeyBytes(toKey, plaintext, domain, context(topic, sender, recipient, current.hash, toHash)); }
      finally { plaintext.fill(0); }
      const packet = { v: /** @type {const} */ (1), tid: tunnelId, to: recipient, fromKey: current.publicKey, toKey: toHash, envelope };
      // Leave room for full ML-DSA-65 identity/signature + signed CBOR framing.
      if (encoder.encode(JSON.stringify(packet)).length > 10_000) throw fail('TUNNEL_FRAME_TOO_LARGE', 'Tunnel relay frame exceeds the supported size.');
      return packet;
    },
    /** Seal a continuation chunk (`i >= 1`) with the transfer's AES-256-GCM key. @returns {Promise<TunnelStreamPacket>} */
    async sealChunk(/** @type {string} */ topic, /** @type {string} */ to, /** @type {string} */ id, /** @type {number} */ i, /** @type {number} */ n, /** @type {CryptoKey} */ key, /** @type {Uint8Array} */ body) {
      if (!author || !to) throw fail('TUNNEL_RELAY_KEY_REQUIRED');
      const [sender, recipient] = await Promise.all([selfHashFor(to), fingerprint(to)]);
      const ctBuf = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: streamIv(i), additionalData: streamAad(topic, sender, recipient, id, i, n) },
        key,
        /** @type {Uint8Array<ArrayBuffer>} */ (body),
      );
      const packet = { v: /** @type {const} */ (2), tid: tunnelId, to: recipient, id, i, n, ct: bytesToBase64(new Uint8Array(ctBuf)) };
      if (encoder.encode(JSON.stringify(packet)).length > 10_000) throw fail('TUNNEL_FRAME_TOO_LARGE', 'Tunnel stream chunk exceeds the supported size.');
      return packet;
    },
    /** Validate a `v: 2` continuation packet header without decrypting (for out-of-order buffering). */
    async inspectStream(/** @type {TunnelSignal} */ signed, /** @type {string | null} */ expectedPeer = null) {
      const { authorId: from } = signed;
      const packet = /** @type {TunnelStreamPacket | null | undefined} */ (signed.payload);
      if (!packet || packet.v !== 2 || packet.tid !== tunnelId || !from || (expectedPeer && from !== expectedPeer)) return null;
      if (typeof packet.id !== 'string' || !packet.id || packet.id.length > 64) return null;
      if (!Number.isInteger(packet.n) || packet.n < 2 || packet.n > MAX_SIGNAL_CHUNKS) return null;
      if (!Number.isInteger(packet.i) || packet.i < 1 || packet.i >= packet.n) return null;
      if (typeof packet.ct !== 'string' || packet.ct.length > 8_800) return null;
      const recipientHash = await selfHashFor(from);
      if (packet.to !== recipientHash) return null;
      return packet;
    },
    /** Decrypt a validated `v: 2` continuation chunk with its transfer key. */
    async openChunk(/** @type {string} */ topic, /** @type {TunnelSignal} */ signed, /** @type {CryptoKey} */ key) {
      const { authorId: from } = signed;
      const packet = /** @type {TunnelStreamPacket | null | undefined} */ (signed.payload);
      if (!packet || packet.v !== 2 || !from) return null;
      try {
        const [sender, recipientHash] = await Promise.all([fingerprint(from), selfHashFor(from)]);
        if (packet.to !== recipientHash) return null;
        const ct = base64ToBytes(packet.ct);
        const plain = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: streamIv(packet.i), additionalData: streamAad(topic, sender, recipientHash, packet.id, packet.i, packet.n) },
          key,
          /** @type {Uint8Array<ArrayBuffer>} */ (ct),
        );
        return new Uint8Array(plain);
      } catch {
        return null;
      }
    },
    /**
     * A signal's frame, or null when it is not for this end or does not open.
     * @param {string} topic @param {TunnelSignal} signed @param {string | null} [expectedPeer] @param {string | null} [expectedKey]
     */
    async open(topic, signed, expectedPeer = null, expectedKey = null) {
      const { authorId: from } = signed;
      const packet = /** @type {TunnelPacket | null | undefined} */ (signed.payload); // Checked here, then by the envelope
      if (!packet || packet.v !== 1 || packet.tid !== tunnelId || !from
        || (expectedPeer && from !== expectedPeer) || (expectedKey && packet.fromKey !== expectedKey)
        || !validKey(packet.fromKey)) return null;
      const recipientHash = await selfHashFor(from);
      if (packet.to !== recipientHash || encoder.encode(JSON.stringify(packet)).length > 10_000) return null;
      try {
        const current = await local(), [sender, fromHash] = await Promise.all([fingerprint(from), fingerprint(packet.fromKey)]);
        if (packet.toKey !== current.hash) return null;
        const bytes = await openKeyBytes(current.privateKey, current.publicKey, packet.envelope,
          domain, context(topic, sender, recipientHash, fromHash, current.hash));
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

/** @param {TunnelSession} session @param {TunnelPeers | null | undefined} explicit @returns {TunnelPeers | null} */
function resolveTunnelPeers(session, explicit) {
  if (explicit && typeof explicit.peers === 'function') return explicit;
  const raw = session?.peers;
  if (!raw || typeof raw.list !== 'function' || typeof raw.connection !== 'function') return null;
  const known = new Map();
  const snapshot = () => {
    /** @type {TunnelPeerHandle[]} */
    const handles = [];
    const seen = new Set();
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
  /** @type {TunnelPeers} */
  const adapted = Object.freeze({
    peers: snapshot,
    /** @param {(event: { readonly type: 'connected' | 'disconnected', readonly peer: TunnelPeerHandle }) => void} listener */
    onPeer(listener) {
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

/** @param {number} totalBytes @returns {readonly { readonly start: number, readonly end: number }[]} */
function directChunkBounds(totalBytes) {
  if (totalBytes <= DIRECT_CHUNK_BYTES) return [{ start: 0, end: totalBytes }];
  const slices = [];
  for (let start = 0; start < totalBytes; start += DIRECT_CHUNK_BYTES) {
    slices.push({ start, end: Math.min(totalBytes, start + DIRECT_CHUNK_BYTES) });
  }
  return slices;
}

/** @param {TunnelDataStream} stream @param {TunnelFrameHeader} header @param {Uint8Array | null} [body] @param {AbortSignal} [signal] */
async function sendDirectFrame(stream, header, body = null, signal = undefined) {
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

/** @param {TunnelSession} session @param {string} topic @param {unknown} payload @param {{ ttlMs?: number, signal?: AbortSignal }} [options] */
async function sendSignalReliable(session, topic, payload, { ttlMs = 20_000, signal } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    signal?.throwIfAborted?.();
    try {
      await session.signals.send(topic, payload, { ttlMs, signal });
      return;
    } catch (err) {
      if (!TRANSIENT_SIGNAL_ERRORS.has(/** @type {Caught} */ (err)?.code ?? '') || attempt === 4) throw err;
      await new Promise((/** @type {(value: void) => void} */ resolve, reject) => {
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 150 * (attempt + 1));
        const onAbort = () => { clearTimeout(timer); reject(signal?.reason); };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

/**
 * Host side: expose a local loopback HTTP + WebSocket server (`127.0.0.1:<port>`) over an
 * authenticated E2EE Chronolog session.
 * @param {TunnelSession} session @param {ServeLocalTunnelOptions} options
 * @returns {Readonly<ServedLocalTunnel>}
 */
export function serveLocalTunnel(session, {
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
}) {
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
  /** @type {Map<string, RequestAssembly>} */
  const reqAssemblies = new Map(); // `${author}:${reqId}` -> { method, path, headers, parts, n, bytes, createdAt }
  /** @type {Map<string, { readonly ws: WebSocket, readonly authorId: string, readonly wsId: string }>} */
  const activeWs = new Map(); // `${author}:${wsId}` -> { ws, author, wsId, sendOut }
  let inFlightRequests = 0;

  const announcePayload = async (/** @type {TunnelAnnouncement['status']} */ status = 'online') => ({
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

  const broadcastAnnounce = async (/** @type {TunnelAnnouncement['status']} */ status = 'online') => {
    try {
      await session.signals.send(TUNNEL_ANNOUNCE_TOPIC, await announcePayload(status), {
        ttlMs: status === 'offline' ? 5_000 : announceTtlMs,
      });
    } catch { /* offline/disconnected peer will catch next heartbeat */ }
  };

  /** @param {string} toAuthor @param {string} toKey @param {string} reqId @param {ResponseMeta} meta @param {Uint8Array} bodyBytes */
  const sendResponseOverSignals = async (toAuthor, toKey, reqId, meta, bodyBytes) => {
    const slices = chunkBounds(bodyBytes.byteLength);
    const total = slices.length;
    const transfer = total > 1 ? await relay.createTransferKey() : null;
    await runPipelined(total, SIGNAL_PIPELINE_CONCURRENCY, async i => {
      lifetime.throwIfAborted();
      const { start, end } = slices[i];
      const slice = bodyBytes.subarray(start, end);
      const packet = i === 0
        ? await relay.seal(TUNNEL_RES_TOPIC, toAuthor, toKey, {
          id: reqId, i: 0, n: total,
          status: meta.status, headers: meta.headers,
          ...(meta.error ? { error: meta.error } : {}),
          ...(transfer ? { k: transfer.rawB64 } : {}),
        }, slice)
        : await relay.sealChunk(TUNNEL_RES_TOPIC, toAuthor, reqId, i, total, /** @type {CryptoKey} */ (transfer?.key), slice);
      await sendSignalReliable(session, TUNNEL_RES_TOPIC, packet, { ttlMs: 30_000, signal: lifetime });
    });
  };

  /** @param {string} authorId @param {string} reqId @param {Pick<TunnelFrameHeader, 'method' | 'path' | 'headers'> & { readonly body?: Uint8Array }} request @param {string | null} [remoteKey] @param {((meta: ResponseMeta, bytes: Uint8Array) => Promise<void>) | null} [replyFn] */
  const handleHttpRequest = async (authorId, reqId, { method, path, headers, body }, remoteKey = null, replyFn = null) => {
    const t0 = Date.now();
    const sendReply = async (/** @type {ResponseMeta} */ meta, /** @type {Uint8Array} */ bytes) => {
      if (replyFn) { await replyFn(meta, bytes); return; }
      if (remoteKey) await sendResponseOverSignals(authorId, remoteKey, reqId, meta, bytes);
    };

    const cleanMethod = String(method || 'GET').toUpperCase();
    const readOnly = allowReaders && (cleanMethod === 'GET' || cleanMethod === 'HEAD');
    if (!(await isAuthorizedPeer(session, authorId, { allowReaders: readOnly }))) {
      await sendReply({ status: 403, headers: [['content-type', 'text/plain; charset=utf-8']], error: 'TUNNEL_UNAUTHORIZED' }, encoder.encode('Forbidden: tunnel access requires an authorized page role.')).catch(() => {});
      return;
    }
    if (inFlightRequests >= MAX_CONCURRENT_REQUESTS) {
      await sendReply({ status: 503, headers: [['content-type', 'text/plain; charset=utf-8']], error: 'TUNNEL_BUSY' }, encoder.encode('Tunnel busy; retry shortly.'));
      return;
    }

    inFlightRequests++;
    const reqAbort = new AbortController();
    const timer = setTimeout(() => reqAbort.abort(fail('TUNNEL_UPSTREAM_TIMEOUT')), requestTimeoutMs);
    const merged = combineSignals(lifetime, reqAbort.signal);
    try {
      if (!/^[A-Z]{3,10}$/.test(cleanMethod)) throw fail('TUNNEL_METHOD_INVALID', `Unsupported method ${cleanMethod}`);
      const cleanPath = sanitizeTunnelPath(path);
      const url = `${target.httpOrigin}${cleanPath}`;
      const upstreamHeaders = sanitizeRequestHeaders(headers);
      // The authenticated requester replaces whatever the client claimed under this name.
      if (authorHeader) upstreamHeaders.set(authorHeader, authorId);
      /** @type {RequestInit} */
      const init = {
        method: cleanMethod,
        headers: upstreamHeaders,
        redirect: 'manual',
        signal: merged,
      };
      if (cleanMethod !== 'GET' && cleanMethod !== 'HEAD' && body?.byteLength) {
        init.body = /** @type {Uint8Array<ArrayBuffer>} */ (body);
      }

      const res = await fetchImpl(url, init);
      const safeHeaders = sanitizeResponseHeaders(res.headers, target);

      // Stream response while enforcing `maxResponseBytes`.
      let /** @type {Uint8Array} */ bodyBytes = new Uint8Array(0);
      if (cleanMethod !== 'HEAD' && res.body) {
        const reader = res.body.getReader();
        /** @type {Uint8Array[]} */
        const chunks = [];
        let total = 0;
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          total += value.byteLength;
          if (total > maxResponseBytes) {
            try { await reader.cancel(); } catch {}
            throw fail('TUNNEL_RESPONSE_TOO_LARGE', `Response exceeds ${maxResponseBytes} byte tunnel limit.`);
          }
          chunks.push(value);
        }
        bodyBytes = concatBytes(chunks);
      } else if (cleanMethod !== 'HEAD') {
        const buf = new Uint8Array(await res.arrayBuffer());
        if (buf.byteLength > maxResponseBytes) throw fail('TUNNEL_RESPONSE_TOO_LARGE');
        bodyBytes = buf;
      }

      onRequest?.({ method: cleanMethod, path: cleanPath, status: res.status, bytes: bodyBytes.byteLength, durationMs: Date.now() - t0, authorId });
      await sendReply({ status: res.status, headers: safeHeaders }, bodyBytes);
    } catch (caught) {
      const err = /** @type {Caught} */ (caught);
      const status = err?.code === 'TUNNEL_PATH_INVALID' || err?.code === 'TUNNEL_METHOD_INVALID' ? 400
        : err?.code === 'TUNNEL_RESPONSE_TOO_LARGE' ? 502
          : err?.code === 'TUNNEL_UPSTREAM_TIMEOUT' ? 504 : 502;
      const msg = err?.message || 'Local dev server unreachable';
      onRequest?.({ method: method ?? cleanMethod, path: path ?? '/', status, error: msg, durationMs: Date.now() - t0, authorId });
      await sendReply(
        { status, headers: [['content-type', 'text/plain; charset=utf-8']], error: err?.code || 'TUNNEL_UPSTREAM_ERROR' },
        encoder.encode(`Tendril tunnel error (${target.httpOrigin}): ${msg}`),
      ).catch(() => {});
    } finally {
      clearTimeout(timer);
      inFlightRequests--;
    }
  };

  /** @param {string} authorId @param {TunnelFrameHeader & { readonly rawBody?: Uint8Array }} msg @param {string | null} [remoteKey] @param {((payload: TunnelFrameHeader, rawBody?: Uint8Array | null) => Promise<void>) | null} [wsOutFn] @param {string | null} [scopeKey] */
  const handleWsFrame = async (authorId, msg, remoteKey = null, wsOutFn = null, scopeKey = null) => {
    if (!msg || msg.tid !== id || typeof msg.id !== 'string') return;
    const wsId = msg.id, key = `${authorId}:${scopeKey ?? remoteKey}:${wsId}`;
    const sendWsOut = async (/** @type {TunnelFrameHeader} */ payload, /** @type {Uint8Array | null} */ rawBody = null) => {
      if (wsOutFn) { await wsOutFn(payload, rawBody); return; }
      if (!remoteKey) return;
      const packet = await relay.seal(TUNNEL_WS_TOPIC, authorId, remoteKey, { tid: id, dir: 'h2c', ...payload }, rawBody);
      await sendSignalReliable(session, TUNNEL_WS_TOPIC, packet, { ttlMs: 15_000, signal: lifetime });
    };

    if (msg.t === 'open') {
      if (!(await isAuthorizedPeer(session, authorId))) {
        await sendWsOut({ id: msg.id, t: 'close', code: 4403, reason: 'Unauthorized' });
        return;
      }
      if (typeof WebSocketImpl !== 'function') {
        await sendWsOut({ id: msg.id, t: 'error', message: 'WebSocket client unavailable in host runtime' });
        return;
      }
      if (activeWs.size >= MAX_CONCURRENT_WS) {
        await sendWsOut({ id: msg.id, t: 'close', code: 4429, reason: 'Too many open tunnel WebSockets' });
        return;
      }
      let cleanPath;
      try { cleanPath = sanitizeTunnelPath(msg.path); }
      catch {
        await sendWsOut({ id: msg.id, t: 'close', code: 4400, reason: 'Invalid path' });
        return;
      }
      const wsUrl = `${target.wsOrigin}${cleanPath}`;
      try {
        const protocols = Array.isArray(msg.protocols) && msg.protocols.length ? msg.protocols.map(String) : undefined;
        // Node's WebSocket (undici) takes request headers in its init form; browsers have no such option.
        const ws = authorHeader
          ? new WebSocketImpl(wsUrl, /** @type {string[]} */ (/** @type {unknown} */ ({ ...(protocols ? { protocols } : {}), headers: { [authorHeader]: authorId } })))
          : protocols ? new WebSocketImpl(wsUrl, protocols) : new WebSocketImpl(wsUrl);
        ws.binaryType = 'arraybuffer';
        activeWs.set(key, { ws, authorId, wsId });

        let outgoing = Promise.resolve();
        const queue = (/** @type {TunnelFrameHeader} */ payload, /** @type {Uint8Array | undefined} */ body = undefined) => {
          outgoing = outgoing.then(async () => {
            if (payload.t === 'msg' && !(await isAuthorizedPeer(session, authorId))) {
              ws.close(4403, 'Revoked');
              return;
            }
            await sendWsOut({ id: wsId, ...payload }, body);
          }).catch(async error => {
            const code = error?.code === 'TUNNEL_FRAME_TOO_LARGE' ? 1009 : 1011;
            const reason = code === 1009 ? 'Tunnel message too large' : 'Tunnel delivery failed';
            await sendWsOut({ id: msg.id, t: 'close', code, reason }).catch(() => {});
            try { ws.close(4000, reason); } catch {}
          });
        };
        ws.addEventListener('open', () => queue({ t: 'opened', protocol: ws.protocol || '' }));
        ws.addEventListener('message', ev => {
          if (typeof ev.data === 'string') {
            queue({ t: 'msg', textBin: true }, encoder.encode(ev.data));
          } else {
            const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(0);
            queue({ t: 'msg', bin: true }, raw);
          }
        });
        ws.addEventListener('error', () => queue({ t: 'error', message: 'Upstream WebSocket error' }));
        ws.addEventListener('close', ev => {
          activeWs.delete(key);
          queue({ t: 'close', code: ev.code || 1000, reason: ev.reason || '' });
        });
      } catch (err) {
        activeWs.delete(key);
        await sendWsOut({ id: msg.id, t: 'error', message: /** @type {Caught} */ (err)?.message || 'WebSocket connect failed' });
      }
      return;
    }

    const entry = activeWs.get(key);
    if (!entry) return;
    if (msg.t === 'msg') {
      if (!(await isAuthorizedPeer(session, authorId))) {
        activeWs.delete(key);
        try { entry.ws.close(4403, 'Revoked'); } catch {}
        await sendWsOut({ id: msg.id, t: 'close', code: 4403, reason: 'Revoked' });
        return;
      }
      if (entry.ws.readyState !== 1) return;
      if (msg.bin) {
        const raw = msg.rawBody ?? base64ToBytes(msg.b || '');
        entry.ws.send(/** @type {Uint8Array<ArrayBuffer>} */ (raw));
      } else {
        entry.ws.send(typeof msg.text === 'string' ? msg.text : decoder.decode(msg.rawBody ?? base64ToBytes(msg.b || '')));
      }
    } else if (msg.t === 'close') {
      activeWs.delete(key);
      try { entry.ws.close(typeof msg.code === 'number' && Number.isInteger(msg.code) && msg.code >= 3000 && msg.code <= 4999 ? msg.code : 1000, typeof msg.reason === 'string' ? msg.reason : ''); } catch {}
    }
  };

  /** @param {string} key @param {string} authorId @param {string} reqId @param {RequestAssembly} asm */
  const maybeFinishRequest = (key, authorId, reqId, asm) => {
    if (asm.parts.size !== asm.n || !asm.remoteKey) return;
    const { parts, remoteKey, method, path, headers } = asm;
    reqAssemblies.delete(key);
    const merged = concatBytes(Array.from({ length: asm.n }, (_, idx) => parts.get(idx) ?? new Uint8Array(0)));
    void handleHttpRequest(authorId, reqId, { method, path, headers, body: merged }, remoteKey).catch(() => {});
  };

  /** @param {string} authorId @param {string} reqId @param {TunnelFrameHeader} header @param {Uint8Array} chunk @param {string | null} [remoteKey] */
  const ingestChunkedRequest = async (authorId, reqId, { method, path, headers, i, n, k }, chunk, remoteKey = null) => {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_SIGNAL_CHUNKS || typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= n) return;
    if (n === 1) {
      if (chunk.byteLength > maxRequestBytes) return;
      void handleHttpRequest(authorId, reqId, { method, path, headers, body: chunk }, remoteKey).catch(() => {});
      return;
    }
    const key = `${authorId}:${reqId}`;
    let asm = reqAssemblies.get(key);
    if (!asm) {
      if (reqAssemblies.size >= MAX_PENDING_ASSEMBLIES) {
        const oldest = reqAssemblies.keys().next().value;
        if (oldest) reqAssemblies.delete(oldest);
      }
      asm = { method, path, headers, remoteKey, streamKey: null, parts: new Map(), rawParts: new Map(), n, bytes: 0, createdAt: Date.now() };
      reqAssemblies.set(key, asm);
    } else if (asm.n !== n) {
      return;
    }
    if (i === 0) {
      asm.method = method; asm.path = path; asm.headers = headers; asm.remoteKey = remoteKey;
      if (typeof k === 'string' && !asm.streamKey) {
        asm.streamKey = await relay.importTransferKey(k);
      }
    }
    if (!asm.parts.has(i)) {
      asm.bytes += chunk.byteLength;
      if (asm.bytes > maxRequestBytes) { reqAssemblies.delete(key); return; }
      asm.parts.set(i, chunk);
    }
    if (asm.streamKey && asm.rawParts.size > 0) {
      const pending = [...asm.rawParts.entries()];
      asm.rawParts.clear();
      for (const [idx, rawFrame] of pending) {
        if (asm.parts.has(idx)) continue;
        const plain = await relay.openChunk(TUNNEL_REQ_TOPIC, rawFrame, asm.streamKey);
        if (!plain || plain.byteLength > SIGNAL_STREAM_CHUNK_BYTES) continue;
        asm.bytes += plain.byteLength;
        if (asm.bytes > maxRequestBytes) { reqAssemblies.delete(key); return; }
        asm.parts.set(idx, plain);
      }
    }
    maybeFinishRequest(key, authorId, reqId, asm);
  };

  /** @param {TunnelSignal} frame */
  const ingestStreamRequestChunk = async frame => {
    const meta = await relay.inspectStream(frame);
    if (!meta || !frame.authorId) return;
    const key = `${frame.authorId}:${meta.id}`;
    let asm = reqAssemblies.get(key);
    if (!asm) {
      if (reqAssemblies.size >= MAX_PENDING_ASSEMBLIES) {
        const oldest = reqAssemblies.keys().next().value;
        if (oldest) reqAssemblies.delete(oldest);
      }
      asm = { remoteKey: null, streamKey: null, parts: new Map(), rawParts: new Map(), n: meta.n, bytes: 0, createdAt: Date.now() };
      reqAssemblies.set(key, asm);
    } else if (asm.n !== meta.n) {
      return;
    }
    if (asm.parts.has(meta.i)) return;
    if (!asm.streamKey) {
      if (asm.rawParts.size < meta.n && !asm.rawParts.has(meta.i)) asm.rawParts.set(meta.i, frame);
      return;
    }
    const plain = await relay.openChunk(TUNNEL_REQ_TOPIC, frame, asm.streamKey);
    if (!plain || plain.byteLength > SIGNAL_STREAM_CHUNK_BYTES) return;
    asm.bytes += plain.byteLength;
    if (asm.bytes > maxRequestBytes) { reqAssemblies.delete(key); return; }
    asm.parts.set(meta.i, plain);
    maybeFinishRequest(key, frame.authorId, meta.id, asm);
  };

  const discoverLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_DISCOVER_TOPIC], signal: lifetime })) {
      const wanted = /** @type {{ readonly tid?: string, readonly to?: string } | null | undefined} */ (frame.payload);
      if ((!wanted?.tid || wanted.tid === id)
        && (!wanted?.to || wanted.to === selfKey(session))) void broadcastAnnounce();
    }
  })().catch(() => {});

  const reqLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_REQ_TOPIC], signal: lifetime })) {
      const payload = /** @type {{ readonly v?: number } | null | undefined} */ (frame.payload);
      if (payload?.v === 2) {
        await ingestStreamRequestChunk(frame);
        continue;
      }
      const packet = await relay.open(TUNNEL_REQ_TOPIC, frame);
      if (packet && typeof packet.header.id === 'string') {
        await ingestChunkedRequest(frame.authorId, packet.header.id, packet.header, packet.body, packet.remoteKey);
      }
    }
  })().catch(() => {});

  const wsLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_WS_TOPIC], signal: lifetime })) {
      const packet = await relay.open(TUNNEL_WS_TOPIC, frame);
      if (!packet || packet.header.dir !== 'c2h') continue;
      await handleWsFrame(frame.authorId, { ...packet.header, rawBody: packet.body }, packet.remoteKey).catch(() => {});
    }
  })().catch(() => {});

  // Direct WebRTC DataChannel fast path (`app:tunnel:<id>`): zero signal-relay hops, 48 KiB binary chunks.
  const streamLabel = `${TUNNEL_STREAM_PREFIX}${id}`;
  const meshTopic = `${TUNNEL_ANNOUNCE_TOPIC}/${id}`;
  /** @type {(() => void) | null} */
  let leaveMesh = null;
  const releaseMesh = () => {
    const fn = leaveMesh;
    leaveMesh = null;
    if (fn) { try { fn(); } catch {} }
  };
  if (typeof session.signals.join === 'function') {
    try {
      void Promise.resolve(session.signals.join(meshTopic)).then(leave => {
        if (typeof leave !== 'function') return;
        if (lifetime.aborted) { try { leave(); } catch {} return; }
        leaveMesh = leave;
      }).catch(() => {});
    } catch {}
  }
  const peerMesh = resolveTunnelPeers(session, peers);
  /** @type {Set<() => void>} */
  const directCleanups = new Set();
  /** @type {Set<TunnelDataStream>} */
  const directStreams = new Set();
  let directSeq = 0;

  /** @param {string} peerId @param {TunnelDataStream} stream */
  const attachDirectStream = (peerId, stream) => {
    if (lifetime.aborted || directStreams.has(stream)) return;
    directStreams.add(stream);
    const scope = `rtc-${++directSeq}`;
    /** @type {Map<string, { method?: string, path?: string, headers?: TunnelFrameHeader['headers'], parts: Map<number, Uint8Array>, n: number, bytes: number }>} */
    const directAssemblies = new Map();
    const replyOverStream = async (/** @type {string} */ reqId, /** @type {ResponseMeta} */ meta, /** @type {Uint8Array} */ bodyBytes) => {
      const slices = directChunkBounds(bodyBytes.byteLength);
      const total = slices.length;
      for (let i = 0; i < total; i++) {
        const { start, end } = slices[i];
        await sendDirectFrame(stream, i === 0
          ? { kind: 'res', id: reqId, i: 0, n: total, status: meta.status, headers: meta.headers, ...(meta.error ? { error: meta.error } : {}) }
          : { kind: 'res', id: reqId, i, n: total }, bodyBytes.subarray(start, end), lifetime);
      }
    };
    const wsOutOverStream = (/** @type {TunnelFrameHeader} */ payload, /** @type {Uint8Array | null} */ rawBody = null) =>
      sendDirectFrame(stream, { kind: 'ws', tid: id, dir: 'h2c', ...payload }, rawBody, lifetime);
    void (async () => {
      try {
        for await (const raw of stream.messages(lifetime)) {
          const bytes = raw instanceof Uint8Array ? raw : typeof raw === 'string' ? encoder.encode(raw) : new Uint8Array(raw);
          let decoded;
          try { decoded = decodeTunnelBinaryFrame(bytes); } catch { continue; }
          const { header, body } = decoded;
          if (header.kind === 'req' && typeof header.id === 'string') {
            const n = header.n === undefined ? 1 : header.n;
            const i = header.i === undefined ? 0 : header.i;
            if (!Number.isInteger(n) || n < 1 || n > MAX_SIGNAL_CHUNKS || !Number.isInteger(i) || i < 0 || i >= n) continue;
            if (body.byteLength > DIRECT_CHUNK_BYTES) continue;
            if (n === 1) {
              if (body.byteLength > maxRequestBytes) continue;
              const reqId = header.id;
              void handleHttpRequest(peerId, reqId, { method: header.method, path: header.path, headers: header.headers, body: Uint8Array.from(body) }, null, (meta, resBytes) => replyOverStream(reqId, meta, resBytes)).catch(() => {});
              continue;
            }
            let asm = directAssemblies.get(header.id);
            if (!asm) {
              if (directAssemblies.size >= MAX_PENDING_ASSEMBLIES) {
                const oldest = directAssemblies.keys().next().value;
                if (oldest) directAssemblies.delete(oldest);
              }
              asm = { method: header.method, path: header.path, headers: header.headers, parts: new Map(), n, bytes: 0 };
              directAssemblies.set(header.id, asm);
            } else if (asm.n !== n) continue;
            if (i === 0) { asm.method = header.method; asm.path = header.path; asm.headers = header.headers; }
            if (!asm.parts.has(i)) {
              asm.bytes += body.byteLength;
              if (asm.bytes > maxRequestBytes) { directAssemblies.delete(header.id); continue; }
              asm.parts.set(i, Uint8Array.from(body));
            }
            if (asm.parts.size === asm.n) {
              const reqId = header.id;
              directAssemblies.delete(reqId);
              const merged = concatBytes(Array.from({ length: asm.n }, (_, idx) => asm.parts.get(idx) ?? new Uint8Array(0)));
              void handleHttpRequest(peerId, reqId, { method: asm.method, path: asm.path, headers: asm.headers, body: merged }, null, (meta, resBytes) => replyOverStream(reqId, meta, resBytes)).catch(() => {});
            }
          } else if (header.kind === 'ws' && header.dir === 'c2h') {
            await handleWsFrame(peerId, { ...header, rawBody: Uint8Array.from(body) }, null, wsOutOverStream, scope).catch(() => {});
          }
        }
      } catch { /* stream closed */ } finally {
        directStreams.delete(stream);
        directAssemblies.clear();
        for (const [k, entry] of activeWs) {
          if (k.startsWith(`${peerId}:${scope}:`)) {
            activeWs.delete(k);
            try { entry.ws.close(1001, 'Direct tunnel stream closed'); } catch {}
          }
        }
      }
    })();
  };

  /** @type {Set<TunnelPeerHandle>} */
  const watchedPeers = new Set();
  /** @param {TunnelPeerHandle} peerHandle */
  const watchDirectPeer = peerHandle => {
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

  // Sweep stale incomplete request assemblies & heartbeat presence.
  void broadcastAnnounce('online');
  const heartbeat = setInterval(() => {
    if (lifetime.aborted) return;
    const now = Date.now();
    for (const [k, asm] of reqAssemblies) {
      if (now - asm.createdAt > 60_000) reqAssemblies.delete(k);
    }
    void broadcastAnnounce('online');
  }, announceIntervalMs);
  heartbeat.unref?.();

  const close = async () => {
    clearInterval(heartbeat);
    releaseMesh();
    for (const cleanup of [...directCleanups]) { try { cleanup(); } catch {} }
    directCleanups.clear();
    for (const stream of [...directStreams]) { try { stream.close(); } catch {} }
    directStreams.clear();
    for (const { ws } of activeWs.values()) { try { ws.close(1001, 'Tunnel stopped'); } catch {} }
    activeWs.clear();
    reqAssemblies.clear();
    if (!stop.signal.aborted) {
      await broadcastAnnounce('offline');
      stop.abort(fail('TUNNEL_CLOSED'));
    }
    await Promise.allSettled([reqLoop, wsLoop, discoverLoop]);
  };

  lifetime.addEventListener('abort', () => {
    clearInterval(heartbeat);
    releaseMesh();
    for (const cleanup of [...directCleanups]) { try { cleanup(); } catch {} }
    directCleanups.clear();
    for (const stream of [...directStreams]) { try { stream.close(); } catch {} }
    directStreams.clear();
    for (const { ws } of activeWs.values()) { try { ws.close(1001, 'Tunnel stopped'); } catch {} }
    activeWs.clear();
  }, { once: true });

  return Object.freeze({
    tunnelId: id,
    target,
    close,
    done: Promise.allSettled([reqLoop, wsLoop, discoverLoop]),
  });
}

/**
 * Browser / remote client side: issue HTTP requests and open WebSockets over an E2EE Chronolog tunnel.
 * @param {TunnelSession} session @param {TunnelClientOptions} [options]
 * @returns {Readonly<TunnelClient>}
 */
export function createTunnelClient(session, {
  tunnelId = 'dev',
  peer = null,
  relayKey = null,
  peers = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
} = {}) {
  if (!session?.signals) throw fail('TUNNEL_SESSION_REQUIRED', 'createTunnelClient requires a Chronolog session with signals.');
  const id = normalizeTunnelId(tunnelId);
  const stop = new AbortController();
  const lifetime = combineSignals(stop.signal, session.signal, signal);
  const relay = relayEndpoint(session, id);
  lifetime.addEventListener('abort', () => relay.close(), { once: true });
  let /** @type {RelayPeer | null} */ selected = peer && relayKey ? { peer, relayKey } : null;
  let /** @type {Promise<RelayPeer> | null} */ finding = null;
  /** @returns {Promise<RelayPeer>} */
  function findRelay() {
    if (selected) return Promise.resolve(selected);
    return finding ??= new Promise((/** @type {(relay: RelayPeer) => void} */ resolve, reject) => {
      const search = new AbortController();
      const until = combineSignals(search.signal, lifetime, AbortSignal.timeout(timeoutMs));
      const abort = () => {
        if (!search.signal.aborted) reject(fail('TUNNEL_RELAY_UNAVAILABLE', 'No compatible live tunnel responded.'));
      };
      if (until.aborted) { abort(); return; }
      until.addEventListener('abort', abort, { once: true });
      watchTunnels(session, {
        signal: until, tunnelId: id, peer,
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

  /** @type {Map<string, PendingRequest>} */
  const pendingHttp = new Map(); // reqId -> { resolve, reject, timer, parts, n, status, headers, error, startedAt }
  /** @type {Map<string, TunnelWebSocketHandlers>} */
  const openWs = new Map(); // wsId -> { onOpen, onMessage, onClose, onError }
  let /** @type {number | null} */ lastLatencyMs = null;
  let requestCount = 0;


  /** @param {string} reqId @param {PendingRequest} entry */
  const maybeFinishResponse = (reqId, entry) => {
    if (entry.n === null || entry.parts.size !== entry.n) return;
    clearTimeout(entry.timer);
    pendingHttp.delete(reqId);
    lastLatencyMs = Math.max(1, Date.now() - entry.startedAt);
    const body = concatBytes(Array.from({ length: entry.n }, (_, idx) => entry.parts.get(idx) ?? new Uint8Array(0)));
    entry.cleanup();
    entry.resolve({
      status: entry.status ?? 200,
      headers: entry.headers ?? [],
      body,
      ...(entry.error ? { error: entry.error } : {}),
      transport: entry.transport,
      latencyMs: lastLatencyMs,
    });
  };

  /** @param {string | undefined} reqId @param {TunnelFrameHeader} part @param {Uint8Array | null} [rawBody] @param {'webrtc' | 'signals'} [via] */
  const handleResponsePart = async (reqId, part, rawBody = null, via = 'signals') => {
    const entry = reqId === undefined ? undefined : pendingHttp.get(reqId);
    if (!entry || reqId === undefined) return;
    const n = part.n === undefined ? 1 : part.n;
    const i = part.i === undefined ? 0 : part.i;
    if (!Number.isInteger(n) || n < 1 || n > MAX_SIGNAL_CHUNKS || !Number.isInteger(i) || i < 0 || i >= n) return;
    if (entry.n !== null && entry.n !== n) return;
    entry.n = n;
    entry.transport = via;
    if (i === 0) {
      entry.status = typeof part.status === 'number' ? part.status : 502;
      entry.headers = Array.isArray(part.headers) ? part.headers : [];
      entry.error = part.error || null;
      if (typeof part.k === 'string' && !entry.streamKey) {
        entry.streamKey = await relay.importTransferKey(part.k);
      }
    }
    if (!entry.parts.has(i)) {
      let /** @type {Uint8Array} */ bytes;
      try { bytes = rawBody ?? (part.b ? base64ToBytes(part.b) : new Uint8Array(0)); } catch { return; }
      const maxChunk = via === 'webrtc' ? DIRECT_CHUNK_BYTES : (i === 0 ? SIGNAL_RAW_CHUNK_BYTES : SIGNAL_STREAM_CHUNK_BYTES);
      if (bytes.byteLength > maxChunk || entry.bytes + bytes.byteLength > DEFAULT_MAX_RESPONSE_BYTES) {
        entry.cleanup();
        entry.reject(fail('TUNNEL_RESPONSE_TOO_LARGE'));
        return;
      }
      entry.bytes += bytes.byteLength;
      entry.parts.set(i, bytes);
    }
    if (entry.streamKey && entry.rawParts.size > 0) {
      const pending = [...entry.rawParts.entries()];
      entry.rawParts.clear();
      for (const [idx, rawFrame] of pending) {
        if (entry.parts.has(idx)) continue;
        const plain = await relay.openChunk(TUNNEL_RES_TOPIC, rawFrame, entry.streamKey);
        if (!plain || plain.byteLength > SIGNAL_STREAM_CHUNK_BYTES) continue;
        if (entry.bytes + plain.byteLength > DEFAULT_MAX_RESPONSE_BYTES) {
          entry.cleanup();
          entry.reject(fail('TUNNEL_RESPONSE_TOO_LARGE'));
          return;
        }
        entry.bytes += plain.byteLength;
        entry.parts.set(idx, plain);
      }
    }
    maybeFinishResponse(reqId, entry);
  };

  /** @param {TunnelSignal} frame */
  const handleStreamResponseChunk = async frame => {
    if (!selected) return;
    const meta = await relay.inspectStream(frame, selected.peer);
    if (!meta) return;
    const entry = pendingHttp.get(meta.id);
    if (!entry) return;
    if (entry.n !== null && entry.n !== meta.n) return;
    entry.n = meta.n;
    if (entry.parts.has(meta.i)) return;
    if (!entry.streamKey) {
      if (entry.rawParts.size < meta.n && !entry.rawParts.has(meta.i)) entry.rawParts.set(meta.i, frame);
      return;
    }
    const plain = await relay.openChunk(TUNNEL_RES_TOPIC, frame, entry.streamKey);
    if (!plain || plain.byteLength > SIGNAL_STREAM_CHUNK_BYTES) return;
    if (entry.bytes + plain.byteLength > DEFAULT_MAX_RESPONSE_BYTES) {
      entry.cleanup();
      entry.reject(fail('TUNNEL_RESPONSE_TOO_LARGE'));
      return;
    }
    entry.bytes += plain.byteLength;
    entry.parts.set(meta.i, plain);
    maybeFinishResponse(meta.id, entry);
  };

  const handleWsInbound = (/** @type {TunnelFrameHeader} */ msg, /** @type {Uint8Array | null} */ rawBody = null) => {
    const handlers = msg.id === undefined ? undefined : openWs.get(msg.id);
    if (msg.id === undefined || !handlers) return;
    if (msg.t === 'opened') {
      handlers.onOpen?.({ protocol: msg.protocol || '' });
    } else if (msg.t === 'msg') {
      if (msg.bin) handlers.onMessage?.({ data: rawBody ?? base64ToBytes(msg.b || ''), binary: true });
      else if (msg.textBin) handlers.onMessage?.({ data: decoder.decode(rawBody ?? base64ToBytes(msg.b || '')), binary: false });
      else handlers.onMessage?.({ data: String(msg.text ?? ''), binary: false });
    } else if (msg.t === 'error') {
      handlers.onError?.(msg.message || 'WebSocket error');
    } else if (msg.t === 'close') {
      openWs.delete(msg.id);
      handlers.onClose?.({ code: msg.code ?? 1000, reason: msg.reason ?? '' });
    }
  };

  const resLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_RES_TOPIC], signal: lifetime })) {
      if (!selected) continue;
      const payload = /** @type {{ readonly v?: number } | null | undefined} */ (frame.payload);
      if (payload?.v === 2) {
        await handleStreamResponseChunk(frame);
        continue;
      }
      const packet = await relay.open(TUNNEL_RES_TOPIC, frame, selected.peer, selected.relayKey);
      if (packet) await handleResponsePart(packet.header.id, packet.header, packet.body);
    }
  })().catch(() => {});

  const wsLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_WS_TOPIC], signal: lifetime })) {
      if (!selected) continue;
      const packet = await relay.open(TUNNEL_WS_TOPIC, frame, selected.peer, selected.relayKey);
      if (packet?.header.dir === 'h2c') handleWsInbound(packet.header, packet.body);
    }
  })().catch(() => {});

  // Optional direct WebRTC DataChannel fast path (`app:tunnel:<id>`) over Chronolog's peer mesh.
  const streamLabel = `${TUNNEL_STREAM_PREFIX}${id}`;
  const meshTopic = `${TUNNEL_ANNOUNCE_TOPIC}/${id}`;
  /** @type {(() => void) | null} */
  let leaveMesh = null;
  const releaseMesh = () => {
    const fn = leaveMesh;
    leaveMesh = null;
    if (fn) { try { fn(); } catch {} }
  };
  if (typeof session.signals.join === 'function') {
    try {
      void Promise.resolve(session.signals.join(meshTopic)).then(leave => {
        if (typeof leave !== 'function') return;
        if (lifetime.aborted) { try { leave(); } catch {} return; }
        leaveMesh = leave;
      }).catch(() => {});
    } catch {}
  }
  lifetime.addEventListener('abort', releaseMesh, { once: true });
  const peerMesh = resolveTunnelPeers(session, peers);
  let /** @type {TunnelDataStream | null} */ directStream = null;
  let /** @type {string | null} */ directPeerId = null;

  /**
   * Open or reuse a direct DataChannel stream for `targetPeer`.
   * Reuses an in-flight `'connecting'` stream instead of leaking duplicate channels on concurrent requests.
   * @param {string} targetPeer @returns {TunnelDataStream | null}
   */
  const ensureDirectStream = targetPeer => {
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
          for await (const raw of opened.messages(lifetime)) {
            const bytes = raw instanceof Uint8Array ? raw : typeof raw === 'string' ? encoder.encode(raw) : new Uint8Array(raw);
            let decoded;
            try { decoded = decodeTunnelBinaryFrame(bytes); } catch { continue; }
            const { header, body } = decoded;
            if (header.kind === 'res') await handleResponsePart(header.id, header, Uint8Array.from(body), 'webrtc');
            else if (header.kind === 'ws' && header.dir === 'h2c') handleWsInbound(header, Uint8Array.from(body));
          }
        } catch { /* closed */ } finally {
          if (directStream === opened) { directStream = null; directPeerId = null; }
        }
      })();
      return opened.readyState === 'open' || opened.readyState === 'connecting' ? opened : null;
    } catch {
      return null;
    }
  };

  /**
   * Briefly wait for a `'connecting'` WebRTC DataChannel to reach `'open'` before falling back to v2 signals.
   * @param {TunnelDataStream | null} stream @param {AbortSignal} sig @param {number} [maxWaitMs]
   * @returns {Promise<TunnelDataStream | null>}
   */
  const waitForDirectOpen = async (stream, sig, maxWaitMs = 400) => {
    if (!stream) return null;
    const state = () => String(stream.readyState);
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

  /** @param {TunneledRequest} [request] @returns {Promise<TunneledResponse>} */
  const fetchTunneled = async ({ method = 'GET', path = '/', headers = [], body = null, signal: reqSignal } = {}) => {
    const cleanPath = sanitizeTunnelPath(path);
    // A `Headers` has no JSON form of its own: it goes as pairs
    const sentHeaders = headers instanceof Headers ? headerPairs(headers) : headers;
    const reqId = `r-${++requestCount}-${crypto.randomUUID().slice(0, 8)}`;
    const bodyBytes = body instanceof Uint8Array
      ? body
      : body instanceof ArrayBuffer
        ? new Uint8Array(body)
        : typeof body === 'string'
          ? encoder.encode(body)
          : new Uint8Array(0);


    return new Promise((resolve, reject) => {
      const merged = combineSignals(lifetime, reqSignal);
      const cleanup = () => {
        clearTimeout(timer);
        pendingHttp.delete(reqId);
        merged.removeEventListener('abort', onAbort);
      };
      const onAbort = () => {
        cleanup();
        reject(merged.reason || fail('TUNNEL_ABORTED'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(fail('TUNNEL_REQUEST_TIMEOUT', `Tunnel request timed out after ${timeoutMs}ms (${method} ${cleanPath})`));
      }, timeoutMs);
      merged.addEventListener('abort', onAbort, { once: true });
      if (merged.aborted) { onAbort(); return; }

      pendingHttp.set(reqId, { resolve, reject, timer, cleanup, streamKey: null, parts: new Map(), rawParts: new Map(), bytes: 0, n: null, status: null, headers: null, error: null, transport: 'signals', startedAt: Date.now() });

      const sendReq = async () => {
        const directPeer = selected?.peer ?? peer;
        const direct = directPeer ? await waitForDirectOpen(ensureDirectStream(directPeer), merged) : null;
        if (direct && direct.readyState === 'open') {
          try {
            const slices = directChunkBounds(bodyBytes.byteLength);
            const total = slices.length;
            for (let i = 0; i < total; i++) {
              merged.throwIfAborted();
              const { start, end } = slices[i];
              await sendDirectFrame(direct, i === 0
                ? { kind: 'req', id: reqId, i: 0, n: total, method, path: cleanPath, headers: sentHeaders }
                : { kind: 'req', id: reqId, i, n: total }, bodyBytes.subarray(start, end), merged);
            }
            return;
          } catch (err) {
            if (merged.aborted) throw err;
            // Direct DataChannel closed or congested before request completed: close & fall back to v2 signal relay.
            if (directStream === direct) {
              try { direct.close(); } catch {}
              directStream = null;
              directPeerId = null;
            }
          }
        }
        const recipient = await findRelay();
        const slices = chunkBounds(bodyBytes.byteLength);
        const total = slices.length;
        const transfer = total > 1 ? await relay.createTransferKey() : null;
        await runPipelined(total, SIGNAL_PIPELINE_CONCURRENCY, async i => {
          merged.throwIfAborted();
          const { start, end } = slices[i];
          const slice = bodyBytes.subarray(start, end);
          const packet = i === 0
            ? await relay.seal(TUNNEL_REQ_TOPIC, recipient.peer, recipient.relayKey, {
              id: reqId, i: 0, n: total, method, path: cleanPath, headers: sentHeaders,
              ...(transfer ? { k: transfer.rawB64 } : {}),
            }, slice)
            : await relay.sealChunk(TUNNEL_REQ_TOPIC, recipient.peer, reqId, i, total, /** @type {CryptoKey} */ (transfer?.key), slice);
          await sendSignalReliable(session, TUNNEL_REQ_TOPIC, packet, { ttlMs: Math.min(30_000, Math.max(15_000, timeoutMs)), signal: merged });
        });
      };

      void sendReq().catch(err => {
        cleanup();
        reject(err);
      });
    });
  };

  /** @type {TunnelClient['openWebSocket']} */
  const openWebSocket = (path, protocols = [], handlers = {}) => {
    const cleanPath = sanitizeTunnelPath(path);
    const wsId = `ws-${crypto.randomUUID().slice(0, 12)}`;
    openWs.set(wsId, handlers);
    let /** @type {TunnelDataStream | null} */ wsDirect = null;
    let wsStarted = false;

    const sendFrame = async (/** @type {TunnelFrameHeader} */ payload, /** @type {Uint8Array | null} */ rawBody = null) => {
      if (!wsStarted) {
        wsStarted = true;
        const directPeer = selected?.peer ?? peer;
        const candidate = directPeer ? await waitForDirectOpen(ensureDirectStream(directPeer), lifetime) : null;
        if (candidate && candidate.readyState === 'open') wsDirect = candidate;
      }
      if (wsDirect) {
        try {
          await sendDirectFrame(wsDirect, { kind: 'ws', tid: id, id: wsId, dir: 'c2h', ...payload }, rawBody, lifetime);
          return;
        } catch (err) {
          if (payload.t !== 'open') throw err;
          wsDirect = null;
        }
      }
      const recipient = await findRelay();
      const packet = await relay.seal(TUNNEL_WS_TOPIC, recipient.peer, recipient.relayKey, { tid: id, id: wsId, dir: 'c2h', ...payload }, rawBody);
      await sendSignalReliable(session, TUNNEL_WS_TOPIC, packet, { ttlMs: 15_000, signal: lifetime });
    };

    let outgoing = Promise.resolve();
    const enqueue = (/** @type {TunnelFrameHeader} */ payload, /** @type {Uint8Array | undefined} */ body = undefined) => {
      outgoing = outgoing.then(async () => {
        if (!openWs.has(wsId)) return;
        try {
          await sendFrame(payload, body);
          if (payload.t === 'close') openWs.delete(wsId);
        } catch (caught) {
          const error = /** @type {Caught} */ (caught);
          openWs.delete(wsId);
          const code = error?.code === 'TUNNEL_FRAME_TOO_LARGE' ? 1009 : 1011;
          const reason = error?.message || 'Tunnel delivery failed';
          if (code === 1009) await sendFrame({ t: 'close', code, reason }).catch(() => {});
          handlers.onError?.(reason);
          handlers.onClose?.({ code, reason });
        }
      });
      return outgoing;
    };
    void enqueue({ t: 'open', path: cleanPath, ...(protocols?.length ? { protocols } : {}) });

    return Object.freeze({
      id: wsId,
      send(/** @type {string | Uint8Array | ArrayBuffer} */ data) {
        if (typeof data === 'string') return enqueue({ t: 'msg', textBin: true }, encoder.encode(data));
        const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
        return enqueue({ t: 'msg', bin: true }, bytes);
      },
      close(code = 1000, reason = '') {
        return enqueue({ t: 'close', code, reason });
      },
    });
  };

  const close = () => {
    releaseMesh();
    stopDirectWatch?.();
    try { directStream?.close(); } catch {}
    directStream = null;
    directPeerId = null;
    for (const [reqId, entry] of pendingHttp) {
      clearTimeout(entry.timer);
      entry.reject(fail('TUNNEL_CLOSED'));
      pendingHttp.delete(reqId);
    }
    openWs.clear();
    if (!stop.signal.aborted) stop.abort(fail('TUNNEL_CLOSED'));
  };

  return Object.freeze({
    tunnelId: id,
    peer,
    fetch: fetchTunneled,
    openWebSocket,
    stats: () => ({
      transport: /** @type {'webrtc' | 'signals'} */ (directStream?.readyState === 'open' && !directStream.signal?.aborted ? 'webrtc' : 'signals'),
      latencyMs: lastLatencyMs,
      openWebSockets: openWs.size,
      inFlightHttp: pendingHttp.size,
    }),
    close,
    done: Promise.allSettled([resLoop, wsLoop]),
  });
}

/**
 * Watch currently online E2EE tunnels announced on a session with honest TTL auto-expiry.
 * @param {TunnelSession} session @param {WatchTunnelsOptions} [options]
 * @returns {Readonly<TunnelWatcher>}
 */
export function watchTunnels(session, { onChange, signal, tunnelId = null, peer: requestedPeer = null } = {}) {
  if (!session?.signals) throw fail('TUNNEL_SESSION_REQUIRED', 'watchTunnels requires a Chronolog session with signals.');
  const stop = new AbortController();
  const lifetime = combineSignals(stop.signal, session.signal, signal);
  /** @type {Map<string, TunnelDescriptor>} */
  const tunnels = new Map(); // `${authorId}:${tunnelId}` -> entry
  let /** @type {ReturnType<typeof setTimeout> | null} */ expiryTimer = null;

  const list = () => {
    const now = Date.now();
    /** @type {TunnelDescriptor[]} */
    const out = [];
    for (const [k, entry] of tunnels) {
      if (entry.expiresAt <= now) { tunnels.delete(k); continue; }
      out.push({ ...entry });
    }
    return out.sort((a, b) => (a.title || a.tunnelId).localeCompare(b.title || b.tunnelId));
  };

  const emit = () => {
    try { onChange?.(list()); } catch { /* UI callback */ }
  };

  const scheduleExpiry = () => {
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
    expiryTimer.unref?.();
  };

  // Accept either a 64-hex principal id (Chronolog 0.4.0) or a 3904-hex ML-DSA-65 public key (mocks & legacy callers).
  let /** @type {Promise<string | null> | null} */ resolvedPeerPromise = null;
  const matchesPeer = async (/** @type {string} */ peer) => {
    if (!requestedPeer || peer === requestedPeer) return true;
    if (requestedPeer.length !== 3904) return false;
    resolvedPeerPromise ??= import('@chronolog/peer-session')
      .then(({ deviceSubjectOf, principalOfSubject }) => principalOfSubject(deviceSubjectOf(requestedPeer)))
      .catch(() => null);
    const resolved = await resolvedPeerPromise;
    return resolved !== null && peer === resolved;
  };

  const loop = (async () => {
    try {
      for await (const frame of session.signals.subscribe({ topics: [TUNNEL_ANNOUNCE_TOPIC], signal: lifetime })) {
        const p = /** @type {(Partial<TunnelAnnouncement> & { readonly peer?: string }) | null | undefined} */ (frame.payload);
        if (!p || typeof p.tunnelId !== 'string' || !TUNNEL_ID_RE.test(p.tunnelId)) continue;
        const peer = frame.authorId || p.peer || '';
        if ((tunnelId && p.tunnelId !== tunnelId) || !(await matchesPeer(peer))) continue;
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
    ...(requestedPeer && requestedPeer.length !== 3904 ? { to: requestedPeer } : {}),
  }, { ttlMs: 3_000, signal: lifetime }).catch(() => {});

  const close = () => {
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
    if (!stop.signal.aborted) stop.abort(fail('TUNNEL_WATCH_CLOSED'));
  };

  return Object.freeze({
    list,
    get: (/** @type {string} */ tunnelId) => list().find(t => t.tunnelId === tunnelId) ?? null,
    close,
    done: loop,
  });
}
