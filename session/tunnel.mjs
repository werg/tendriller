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

export const TUNNEL_ANNOUNCE_TOPIC = 'tendril/tunnel/announce';
const TUNNEL_DISCOVER_TOPIC = 'tendril/tunnel/discover';
export const TUNNEL_REQ_TOPIC = 'tendril/tunnel/req';
export const TUNNEL_RES_TOPIC = 'tendril/tunnel/res';
export const TUNNEL_WS_TOPIC = 'tendril/tunnel/ws';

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
const SIGNAL_RAW_CHUNK_BYTES = 2_048; // ML-KEM-768 encapsulation + endpoint key + ML-DSA-65 proof fit 16 KiB
const DEFAULT_MAX_REQUEST_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_RESPONSE_BYTES = 12 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_CONCURRENT_REQUESTS = 32;
const MAX_CONCURRENT_WS = 16;
const MAX_PENDING_ASSEMBLIES = 64;
const MAX_SIGNAL_CHUNKS = Math.ceil(DEFAULT_MAX_RESPONSE_BYTES / SIGNAL_RAW_CHUNK_BYTES);
const TRANSIENT_SIGNAL_ERRORS = new Set(['SIGNAL_ROUTE_UNAVAILABLE', 'SIGNAL_BACKPRESSURE', 'SIGNAL_SEND_TIMEOUT']);

const encoder = new TextEncoder();
const decoder = new TextDecoder();

const fail = (code, message = code) => Object.assign(new Error(message), { code });

function combineSignals(...signals) {
  const list = signals.filter(Boolean);
  if (!list.length) return new AbortController().signal;
  if (list.length === 1) return list[0];
  return AbortSignal.any(list);
}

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

/** Encode a binary tunnel plaintext frame: [u32 headerLen][utf8 json header][raw payload]. */
export function encodeTunnelBinaryFrame(header, payload = null) {
  const headBytes = encoder.encode(JSON.stringify(header));
  const body = payload instanceof Uint8Array ? payload : payload ? new Uint8Array(payload) : new Uint8Array(0);
  const out = new Uint8Array(4 + headBytes.byteLength + body.byteLength);
  new DataView(out.buffer, out.byteOffset, 4).setUint32(0, headBytes.byteLength, false);
  out.set(headBytes, 4);
  if (body.byteLength) out.set(body, 4 + headBytes.byteLength);
  return out;
}

/** Decode a binary tunnel plaintext frame. */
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
 */
export function assertLoopbackTarget(/** @type {{ host?: string, port?: any, protocol?: string }} */ { host = '127.0.0.1', port, protocol = 'http' } = {}) {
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
export function sanitizeTunnelPath(rawPath) {
  const str = typeof rawPath === 'string' && rawPath.length ? rawPath : '/';
  if (!str.startsWith('/') || str.startsWith('//') || /[\r\n\0]/.test(str)) {
    throw fail('TUNNEL_PATH_INVALID', `Invalid tunnel path: "${str.slice(0, 80)}"`);
  }
  return str;
}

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


/** Strip framing blockers and rewrite loopback redirects to stay inside the isolated preview origin. */
export function sanitizeResponseHeaders(headersInput, target) {
  const pairs = [];
  const entries = headersInput instanceof Headers
    ? [...headersInput.entries()]
    : Array.isArray(headersInput)
      ? headersInput
      : Object.entries(headersInput ?? {});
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

function sanitizeRequestHeaders(headersInput) {
  const out = new Headers();
  const entries = headersInput instanceof Headers
    ? [...headersInput.entries()]
    : Array.isArray(headersInput)
      ? headersInput
      : Object.entries(headersInput ?? {});
  for (const [rawName, rawVal] of entries) {
    const name = String(rawName).toLowerCase();
    if (!name || REQ_FORBIDDEN_HEADERS.has(name) || name.startsWith('sec-')) continue;
    try { out.append(name, String(rawVal ?? '')); } catch { /* ignore invalid header */ }
  }
  return out;
}

// The page log's authority says who may use a tunnel: writers, and readers where it allows them
async function isAuthorizedPeer(session, authorId, { allowReaders = false } = {}) {
  if (typeof authorId !== 'string' || !authorId || typeof session.can !== 'function') return false;
  try {
    if (await session.can('write', authorId)) return true;
    return allowReaders && await session.can('read', authorId);
  } catch {
    return false;
  }
}

/** This device's signing key: the page session names it `identity.publicKey`, a log session `publicKeyHex`. */
const selfKey = session => session.identity?.publicKey ?? session.publicKeyHex ?? null;

// Chronolog authenticates each signal. Independent ephemeral ML-KEM-768 endpoint keys
// keep tunnel traffic private from other admitted application members. Each frame
// has a fresh encapsulation; endpoint identities, key fingerprints, topic and page
// are authenticated as HPKE context. There is no classical-only tunnel suite.
function relayEndpoint(session, tunnelId) {
  const author = selfKey(session);
  let localKeys, closed = false;
  const local = async () => {
    if (closed) throw fail('TUNNEL_CLOSED');
    return localKeys ??= import('@chronolog/peer-session').then(({ createWrapKeyPair }) => createWrapKeyPair()).then(pair => {
      if (closed) { pair.privateKey.fill(0); throw fail('TUNNEL_CLOSED'); }
      return pair;
    });
  };
  const bytesToHex = bytes => Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
  const domain = 'tendriller-tunnel-relay/v1/ML-KEM-768';
  const fingerprint = async value => bytesToHex(new Uint8Array(await crypto.subtle.digest('SHA-256', encoder.encode(value))));
  const authorHash = fingerprint(author ?? '');
  const validKey = key => typeof key === 'string' && /^[0-9a-f]{2368}$/u.test(key);
  const context = (topic, sender, recipient, fromKey, toKey) =>
    JSON.stringify(['tunnel', session.applicationId ?? '', tunnelId, topic, sender, recipient, fromKey, toKey]);
  return {
    publicKey: async () => (await local()).publicKey,
    close() { closed = true; void localKeys?.then(pair => pair.privateKey.fill(0), () => {}); },
    async seal(topic, to, toKey, frame, body) {
      if (!author || !to || !validKey(toKey)) throw fail('TUNNEL_RELAY_KEY_REQUIRED');
      const fromKey = (await local()).publicKey;
      const [sender, recipient, fromHash, toHash] = await Promise.all([authorHash, fingerprint(to), fingerprint(fromKey), fingerprint(toKey)]);
      const plaintext = encodeTunnelBinaryFrame(frame, body);
      let envelope;
      try { envelope = await sealKeyBytes(toKey, plaintext, domain, context(topic, sender, recipient, fromHash, toHash)); }
      finally { plaintext.fill(0); }
      const packet = { v: 1, tid: tunnelId, to: recipient, fromKey, toKey: toHash, envelope };
      // Leave room for full ML-DSA-65 identity/signature + signed CBOR framing.
      if (encoder.encode(JSON.stringify(packet)).length > 10_000) throw fail('TUNNEL_FRAME_TOO_LARGE', 'Tunnel relay frame exceeds the supported size.');
      return packet;
    },
    async open(topic, signed, expectedPeer = null, expectedKey = null) {
      const { payload: packet, authorId: from } = signed;
      if (!packet || packet.v !== 1 || packet.tid !== tunnelId || packet.to !== await authorHash || !from
        || (expectedPeer && from !== expectedPeer) || (expectedKey && packet.fromKey !== expectedKey)
        || !validKey(packet.fromKey) || encoder.encode(JSON.stringify(packet)).length > 10_000) return null;
      try {
        const current = await local(), [sender, fromHash, toHash] = await Promise.all([fingerprint(from), fingerprint(packet.fromKey), fingerprint(current.publicKey)]);
        if (packet.toKey !== toHash) return null;
        const bytes = await openKeyBytes(current.privateKey, current.publicKey, packet.envelope,
          domain, context(topic, sender, await authorHash, fromHash, toHash));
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

async function sendSignalReliable(session, topic, payload, /** @type {{ ttlMs?: number, signal?: AbortSignal }} */ { ttlMs = 20_000, signal } = {}) {
  for (let attempt = 0; attempt < 5; attempt++) {
    signal?.throwIfAborted?.();
    try {
      await session.signals.send(topic, payload, { ttlMs, signal });
      return;
    } catch (err) {
      if (!TRANSIENT_SIGNAL_ERRORS.has(err?.code) || attempt === 4) throw err;
      await new Promise((/** @type {(value?: any) => void} */ resolve, reject) => {
        const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, 150 * (attempt + 1));
        const onAbort = () => { clearTimeout(timer); reject(signal.reason); };
        signal?.addEventListener('abort', onAbort, { once: true });
      });
    }
  }
}

/**
 * Host side: expose a local loopback HTTP + WebSocket server (`127.0.0.1:<port>`) over an
 * authenticated E2EE Chronolog session.
 */
export function serveLocalTunnel(session, /** @type {{ tunnelId?: string, port?: any, host?: string, protocol?: string, title?: string, basePath?: string, allowReaders?: boolean, authorHeader?: any, handle?: any, sessionId?: any, machineId?: any, hostname?: any, maxRequestBytes?: any, maxResponseBytes?: any, requestTimeoutMs?: any, announceIntervalMs?: number, announceTtlMs?: number, fetchImpl?: any, WebSocketImpl?: any, signal?: AbortSignal, onRequest?: any }} */ {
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
  signal,
  onRequest,
} = {}) {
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
  const reqAssemblies = new Map(); // `${author}:${reqId}` -> { method, path, headers, parts, n, bytes, createdAt }
  const activeWs = new Map(); // `${author}:${wsId}` -> { ws, author, wsId, sendOut }
  let inFlightRequests = 0;

  const announcePayload = async (status = 'online') => ({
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

  const broadcastAnnounce = async (status = 'online') => {
    try {
      await session.signals.send(TUNNEL_ANNOUNCE_TOPIC, await announcePayload(status), {
        ttlMs: status === 'offline' ? 5_000 : announceTtlMs,
      });
    } catch { /* offline/disconnected peer will catch next heartbeat */ }
  };

  const sendResponseOverSignals = async (toAuthor, toKey, reqId, meta, bodyBytes) => {
    const total = Math.max(1, Math.ceil(bodyBytes.byteLength / SIGNAL_RAW_CHUNK_BYTES));
    for (let i = 0; i < total; i++) {
      lifetime.throwIfAborted();
      const slice = bodyBytes.subarray(i * SIGNAL_RAW_CHUNK_BYTES, (i + 1) * SIGNAL_RAW_CHUNK_BYTES);
      const header = { id: reqId, i, n: total,
        ...(i === 0 ? { status: meta.status, headers: meta.headers, ...(meta.error ? { error: meta.error } : {}) } : {}),
      };
      const packet = await relay.seal(TUNNEL_RES_TOPIC, toAuthor, toKey, header, slice);
      await sendSignalReliable(session, TUNNEL_RES_TOPIC, packet, { ttlMs: 30_000, signal: lifetime });
    }
  };

  const handleHttpRequest = async (authorId, reqId, { method, path, headers, body }, remoteKey = null) => {
    const t0 = Date.now();
    const sendReply = async (meta, bytes) => {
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
      const init = {
        method: cleanMethod,
        headers: upstreamHeaders,
        redirect: 'manual',
        signal: merged,
      };
      if (cleanMethod !== 'GET' && cleanMethod !== 'HEAD' && body?.byteLength) {
        init.body = body;
      }

      const res = await fetchImpl(url, init);
      const safeHeaders = sanitizeResponseHeaders(res.headers, target);

      // Stream response while enforcing `maxResponseBytes`.
      let bodyBytes = new Uint8Array(0);
      if (cleanMethod !== 'HEAD' && res.body) {
        const reader = res.body.getReader();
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
    } catch (err) {
      const status = err?.code === 'TUNNEL_PATH_INVALID' || err?.code === 'TUNNEL_METHOD_INVALID' ? 400
        : err?.code === 'TUNNEL_RESPONSE_TOO_LARGE' ? 502
          : err?.code === 'TUNNEL_UPSTREAM_TIMEOUT' ? 504 : 502;
      const msg = err?.message || 'Local dev server unreachable';
      onRequest?.({ method, path, status, error: msg, durationMs: Date.now() - t0, authorId });
      await sendReply(
        { status, headers: [['content-type', 'text/plain; charset=utf-8']], error: err?.code || 'TUNNEL_UPSTREAM_ERROR' },
        encoder.encode(`Tendril tunnel error (${target.httpOrigin}): ${msg}`),
      ).catch(() => {});
    } finally {
      clearTimeout(timer);
      inFlightRequests--;
    }
  };

  const handleWsFrame = async (authorId, msg, remoteKey = null) => {
    if (!msg || msg.tid !== id || typeof msg.id !== 'string') return;
    const key = `${authorId}:${remoteKey}:${msg.id}`;
    const sendWsOut = async (payload, rawBody = null) => {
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
          ? new WebSocketImpl(wsUrl, { ...(protocols ? { protocols } : {}), headers: { [authorHeader]: authorId } })
          : protocols ? new WebSocketImpl(wsUrl, protocols) : new WebSocketImpl(wsUrl);
        ws.binaryType = 'arraybuffer';
        activeWs.set(key, { ws, authorId, wsId: msg.id });

        let outgoing = Promise.resolve();
        const queue = (payload, body) => {
          outgoing = outgoing.then(async () => {
            if (payload.t === 'msg' && !(await isAuthorizedPeer(session, authorId))) {
              ws.close(4403, 'Revoked');
              return;
            }
            await sendWsOut({ id: msg.id, ...payload }, body);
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
        await sendWsOut({ id: msg.id, t: 'error', message: err?.message || 'WebSocket connect failed' });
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
        entry.ws.send(raw);
      } else {
        entry.ws.send(typeof msg.text === 'string' ? msg.text : decoder.decode(msg.rawBody ?? base64ToBytes(msg.b || '')));
      }
    } else if (msg.t === 'close') {
      activeWs.delete(key);
      try { entry.ws.close(Number.isInteger(msg.code) && msg.code >= 3000 && msg.code <= 4999 ? msg.code : 1000, typeof msg.reason === 'string' ? msg.reason : ''); } catch {}
    }
  };

  const ingestChunkedRequest = (authorId, reqId, { method, path, headers, i, n }, chunk, remoteKey = null) => {
    if (!Number.isInteger(n) || n < 1 || n > MAX_SIGNAL_CHUNKS || !Number.isInteger(i) || i < 0 || i >= n) return;
    if (n === 1) {
      if (chunk.byteLength > maxRequestBytes) return;
      void handleHttpRequest(authorId, reqId, { method, path, headers, body: chunk }, remoteKey).catch(() => {});
      return;
    }
    const key = `${authorId}:${remoteKey}:${reqId}`;
    let asm = reqAssemblies.get(key);
    if (!asm) {
      if (reqAssemblies.size >= MAX_PENDING_ASSEMBLIES) {
        const oldest = reqAssemblies.keys().next().value;
        if (oldest) reqAssemblies.delete(oldest);
      }
      asm = { method, path, headers, parts: new Map(), n, bytes: 0, createdAt: Date.now() };
      reqAssemblies.set(key, asm);
    } else if (asm.n !== n) {
      return;
    }
    if (i === 0) { asm.method = method; asm.path = path; asm.headers = headers; }
    if (!asm.parts.has(i)) {
      asm.bytes += chunk.byteLength;
      if (asm.bytes > maxRequestBytes) { reqAssemblies.delete(key); return; }
      asm.parts.set(i, chunk);
    }
    if (asm.parts.size === asm.n) {
      reqAssemblies.delete(key);
      const merged = concatBytes(Array.from({ length: asm.n }, (_, idx) => asm.parts.get(idx) ?? new Uint8Array(0)));
      void handleHttpRequest(authorId, reqId, { method: asm.method, path: asm.path, headers: asm.headers, body: merged }, remoteKey).catch(() => {});
    }
  };

  const discoverLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_DISCOVER_TOPIC], mode: 'latest', signal: lifetime })) {
      if ((!frame.payload?.tid || frame.payload.tid === id)
        && (!frame.payload?.to || frame.payload.to === selfKey(session))) void broadcastAnnounce();
    }
  })().catch(() => {});

  const reqLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_REQ_TOPIC], mode: 'all', signal: lifetime })) {
      const packet = await relay.open(TUNNEL_REQ_TOPIC, frame);
      if (packet && typeof packet.header.id === 'string') {
        ingestChunkedRequest(frame.authorId, packet.header.id, packet.header, packet.body, packet.remoteKey);
      }
    }
  })().catch(() => {});

  const wsLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_WS_TOPIC], mode: 'all', signal: lifetime })) {
      const packet = await relay.open(TUNNEL_WS_TOPIC, frame);
      if (!packet || packet.header.dir !== 'c2h') continue;
      await handleWsFrame(frame.authorId, { ...packet.header, rawBody: packet.body }, packet.remoteKey).catch(() => {});
    }
  })().catch(() => {});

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
 */
export function createTunnelClient(session, /** @type {{ tunnelId?: string, peer?: any, relayKey?: any, timeoutMs?: number, signal?: AbortSignal }} */ {
  tunnelId = 'dev',
  peer = null,
  relayKey = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  signal,
} = {}) {
  if (!session?.signals) throw fail('TUNNEL_SESSION_REQUIRED', 'createTunnelClient requires a Chronolog session with signals.');
  const id = normalizeTunnelId(tunnelId);
  const stop = new AbortController();
  const lifetime = combineSignals(stop.signal, session.signal, signal);
  const relay = relayEndpoint(session, id);
  lifetime.addEventListener('abort', () => relay.close(), { once: true });
  let selected = peer && relayKey ? { peer, relayKey } : null;
  let finding;
  function findRelay() {
    if (selected) return Promise.resolve(selected);
    return finding ??= new Promise((resolve, reject) => {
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
          resolve(candidate);
          search.abort();
        },
      });
    }).finally(() => { finding = null; });
  }

  const pendingHttp = new Map(); // reqId -> { resolve, reject, timer, parts, n, status, headers, error, startedAt }
  const openWs = new Map(); // wsId -> { onOpen, onMessage, onClose, onError }
  let lastLatencyMs = null;
  let requestCount = 0;


  const handleResponsePart = (reqId, part, rawBody = null) => {
    const entry = pendingHttp.get(reqId);
    if (!entry) return;
    const n = part.n === undefined ? 1 : part.n;
    const i = part.i === undefined ? 0 : part.i;
    if (!Number.isInteger(n) || n < 1 || n > MAX_SIGNAL_CHUNKS || !Number.isInteger(i) || i < 0 || i >= n) return;
    if (entry.n !== null && entry.n !== n) return;
    entry.n = n;
    if (i === 0) {
      entry.status = typeof part.status === 'number' ? part.status : 502;
      entry.headers = Array.isArray(part.headers) ? part.headers : [];
      entry.error = part.error || null;
    }
    if (entry.parts.has(i)) return;
    let bytes;
    try { bytes = rawBody ?? (part.b ? base64ToBytes(part.b) : new Uint8Array(0)); } catch { return; }
    if (bytes.byteLength > SIGNAL_RAW_CHUNK_BYTES || entry.bytes + bytes.byteLength > DEFAULT_MAX_RESPONSE_BYTES) {
      entry.cleanup();
      entry.reject(fail('TUNNEL_RESPONSE_TOO_LARGE'));
      return;
    }
    entry.bytes += bytes.byteLength;
    entry.parts.set(i, bytes);
    if (entry.parts.size === entry.n) {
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
        transport: 'signals',
        latencyMs: lastLatencyMs,
      });
    }
  };

  const handleWsInbound = (msg, rawBody = null) => {
    const handlers = openWs.get(msg.id);
    if (!handlers) return;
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
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_RES_TOPIC], mode: 'all', signal: lifetime })) {
      if (!selected) continue;
      const packet = await relay.open(TUNNEL_RES_TOPIC, frame, selected.peer, selected.relayKey);
      if (packet) handleResponsePart(packet.header.id, { ...packet.header, transport: 'signals' }, packet.body);
    }
  })().catch(() => {});

  const wsLoop = (async () => {
    for await (const frame of session.signals.subscribe({ topics: [TUNNEL_WS_TOPIC], mode: 'all', signal: lifetime })) {
      if (!selected) continue;
      const packet = await relay.open(TUNNEL_WS_TOPIC, frame, selected.peer, selected.relayKey);
      if (packet?.header.dir === 'h2c') handleWsInbound(packet.header, packet.body);
    }
  })().catch(() => {});

  const fetchTunneled = async (/** @type {{ method?: string, path?: string, headers?: any, body?: any, signal?: AbortSignal }} */ { method = 'GET', path = '/', headers = [], body = null, signal: reqSignal } = {}) => {
    const cleanPath = sanitizeTunnelPath(path);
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

      pendingHttp.set(reqId, { resolve, reject, timer, cleanup, parts: new Map(), bytes: 0, n: null, status: null, headers: null, error: null, startedAt: Date.now() });

      const sendReq = async () => {
        const recipient = await findRelay();
        const total = Math.max(1, Math.ceil(bodyBytes.byteLength / SIGNAL_RAW_CHUNK_BYTES));
        for (let i = 0; i < total; i++) {
          merged.throwIfAborted();
          const slice = bodyBytes.subarray(i * SIGNAL_RAW_CHUNK_BYTES, (i + 1) * SIGNAL_RAW_CHUNK_BYTES);
          const header = { id: reqId, i, n: total, ...(i === 0 ? { method, path: cleanPath, headers } : {}) };
          const packet = await relay.seal(TUNNEL_REQ_TOPIC, recipient.peer, recipient.relayKey, header, slice);
          await sendSignalReliable(session, TUNNEL_REQ_TOPIC, packet, { ttlMs: Math.min(30_000, Math.max(15_000, timeoutMs)), signal: merged });
        }
      };

      void sendReq().catch(err => {
        cleanup();
        reject(err);
      });
    });
  };

  const openWebSocket = (path, protocols = [], handlers = {}) => {
    const cleanPath = sanitizeTunnelPath(path);
    const wsId = `ws-${crypto.randomUUID().slice(0, 12)}`;
    openWs.set(wsId, handlers);

    const sendFrame = async (payload, rawBody = null) => {
      const recipient = await findRelay();
      const packet = await relay.seal(TUNNEL_WS_TOPIC, recipient.peer, recipient.relayKey, { tid: id, id: wsId, dir: 'c2h', ...payload }, rawBody);
      await sendSignalReliable(session, TUNNEL_WS_TOPIC, packet, { ttlMs: 15_000, signal: lifetime });
    };

    let outgoing = Promise.resolve();
    const enqueue = (payload, body) => {
      outgoing = outgoing.then(async () => {
        if (!openWs.has(wsId)) return;
        try {
          await sendFrame(payload, body);
          if (payload.t === 'close') openWs.delete(wsId);
        } catch (error) {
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
      send(data) {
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
      transport: 'signals',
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
 */
export function watchTunnels(session, /** @type {{ onChange?: any, signal?: AbortSignal, tunnelId?: any, peer?: any }} */ { onChange, signal, tunnelId = null, peer: requestedPeer = null } = {}) {
  if (!session?.signals) throw fail('TUNNEL_SESSION_REQUIRED', 'watchTunnels requires a Chronolog session with signals.');
  const stop = new AbortController();
  const lifetime = combineSignals(stop.signal, session.signal, signal);
  const tunnels = new Map(); // `${authorId}:${tunnelId}` -> entry
  let expiryTimer = null;

  const list = () => {
    const now = Date.now();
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

  const loop = (async () => {
    try {
      for await (const frame of session.signals.subscribe({ topics: [TUNNEL_ANNOUNCE_TOPIC], mode: 'all', signal: lifetime })) {
        const p = frame.payload;
        if (!p || typeof p.tunnelId !== 'string' || !TUNNEL_ID_RE.test(p.tunnelId)) continue;
        const peer = frame.authorId || p.peer || '';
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
          port: Number.isInteger(p.port) ? p.port : null,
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

  const close = () => {
    if (expiryTimer) { clearTimeout(expiryTimer); expiryTimer = null; }
    if (!stop.signal.aborted) stop.abort(fail('TUNNEL_WATCH_CLOSED'));
  };

  return Object.freeze({
    list,
    get: tunnelId => list().find(t => t.tunnelId === tunnelId) ?? null,
    close,
    done: loop,
  });
}
