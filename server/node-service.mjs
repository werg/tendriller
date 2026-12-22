import { forSignalSocket } from '../contract/signal-delivery.mjs';
// Standalone Node 24+ Chronolog Log Service: the same `@chronolog/peer-session/log-service` the
// page Durable Objects host (server/src/log-service.ts), for a self-hosted or fallback notary.
// One service over a store in `node:sqlite`, each call committed in one transaction; a restart
// goes on at once, loading only the head records of each log it is asked about;
// `/log/<method>` speaks the same wire as a page's `/_tendril/log/<method>`, and `/log/signals`
// is the same receive-only signal socket: a listener's first frame is its signed `signal_poll`,
// then the service pushes it the log's signals addressed to it (and `$log` notices of new facts).
//
//   TENDRILLER_NODE_SERVICE_HOST (default 127.0.0.1), TENDRILLER_NODE_SERVICE_PORT (8788),
//   TENDRILLER_NODE_SERVICE_DATA_DIR (state directory; in memory when unset)
//
// Anyone who can reach it may open logs: expose it only where that is intended.

import {
  createLogIdentity,
  createLogServiceHandler,
  createSqlLogStorage,
  decodeLogWire,
  encodeLogWire,
  LOG_SERVICE_MAX_BODY_BYTES,
  LOG_SERVICE_METHODS,
  LOG_SIGNAL_PROTOCOL,
  LOG_STORAGE_SCHEMA_SQL,
  openLogServiceHost,
} from '@chronolog/peer-session/log-service';
import { installMLDSA65Module } from '@chronolog/peer-session';

const proc = globalThis.process;
const builtin = name => proc.getBuiltinModule(name);

// Chronolog signs and verifies ML-DSA-65 with one wasm module. Install the module the package ships
// before any signature, as the Worker does. In a process that has already signed (a test or tool
// that embeds this service), the package compiled the same bytes from its embedded copy.
try {
  installMLDSA65Module(new WebAssembly.Module(builtin('node:fs').readFileSync(new URL(import.meta.resolve('@chronolog/peer-session/mldsa65.wasm')))));
} catch (error) {
  if (!String(/** @type {{ message?: unknown } | undefined} */ (error)?.message).startsWith('MLDSA65_ALREADY_LOADED')) throw error;
}

/** `node:sqlite` as the storage's SQL, with a transaction for each batch the service commits. */
function nodeSqlRunner(db) {
  return {
    run: (sql, params) => void db.prepare(sql).run(...params),
    all: (sql, params) => db.prepare(sql).all(...params),
    transaction: fn => {
      db.exec('BEGIN');
      try {
        const out = fn();
        db.exec('COMMIT');
        return out;
      } catch (err) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back by SQLite */ }
        throw err;
      }
    },
  };
}

/** What this tier runs: every Log Service rule, on one Node process. */
export function nodeServiceCapabilities() {
  return { v: 2, tier: 'node-service', methods: [...LOG_SERVICE_METHODS], hosting: 'persistent' };
}

const NODE_ADMIN_METHODS = new Set([
  'openLog',
]);

/**
 * A Fetch-API handler for the Node Log Service over `dbPath` (`:memory:` by default). The
 * service key (join attestations, and anchors for logs whose settlement names it) is made on first
 * start and kept in the database beside the store.
 * When `options.adminToken` (or `TENDRILLER_NODE_SERVICE_TOKEN`) is set, log creation requires `Authorization: Bearer <token>`.
 */
export async function createNodeLogServiceHandler(options = {}) {
  const { DatabaseSync } = builtin('node:sqlite');
  const adminToken = typeof options.adminToken === 'string' && options.adminToken.trim()
    ? options.adminToken.trim()
    : (typeof proc?.env?.TENDRILLER_NODE_SERVICE_TOKEN === 'string' && proc.env.TENDRILLER_NODE_SERVICE_TOKEN.trim()
      ? proc.env.TENDRILLER_NODE_SERVICE_TOKEN.trim()
      : null);
  const dbPath = options.dbPath ?? ':memory:';
  if (dbPath !== ':memory:') {
    const fs = builtin('node:fs');
    const path = builtin('node:path');
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  if (dbPath !== ':memory:') {
    db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
  }
  db.exec(`${LOG_STORAGE_SCHEMA_SQL}\nCREATE TABLE IF NOT EXISTS log_service_meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);`);
  const stored = db.prepare("SELECT v FROM log_service_meta WHERE k = 'identity'").get();
  let identity;
  if (stored) {
    identity = decodeLogWire(stored.v);
  } else {
    identity = createLogIdentity();
    db.prepare("INSERT INTO log_service_meta (k, v) VALUES ('identity', ?)").run(encodeLogWire(identity));
  }
  const host = openLogServiceHost({
    identity,
    ...(options.now ? { now: options.now } : {}),
    store: createSqlLogStorage(nodeSqlRunner(db)),
  });
  const serve = createLogServiceHandler(host, { prefix: '/log' });
  const withCors = (req, res) => {
    const origin = req.headers.get('origin');
    if (!origin) return res;
    const headers = new Headers(res.headers);
    headers.set('access-control-allow-origin', origin);
    headers.set('vary', 'Origin');
    return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
  };
  const handle = async req => {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS' && (url.pathname === '/log' || url.pathname.startsWith('/log/'))) {
      return withCors(req, new Response(null, {
        status: 204,
        headers: {
          'access-control-allow-methods': 'GET, POST, OPTIONS',
          'access-control-allow-headers': 'Content-Type, Authorization',
          'access-control-max-age': '600',
        },
      }));
    }
    if (url.pathname === '/log/capabilities' && req.method === 'GET') {
      return withCors(req, new Response(JSON.stringify(nodeServiceCapabilities()), {
        headers: {
          'content-type': 'application/json',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      }));
    }
    if (adminToken && url.pathname.startsWith('/log/')) {
      const method = url.pathname.slice('/log/'.length);
      if (NODE_ADMIN_METHODS.has(method)) {
        const auth = req.headers.get('authorization') ?? '';
        if (auth !== `Bearer ${adminToken}`) {
          return withCors(req, new Response(encodeLogWire({ error: 'UNAUTHORIZED: valid Bearer token required' }), {
            status: 401,
            headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
          }));
        }
      }
    }
    return withCors(req, (await serve(req)) ?? new Response('Not found', { status: 404 }));
  };
  return { handle, host, close: () => db.close() };
}

// ── Live signals: a minimal WebSocket (RFC 6455, text frames) on node:http, the only signal channel ──
const MAX_SIGNAL_SOCKETS = 256;
/** How long a signal socket may stay open without its signed request. */
const SIGNAL_AUTH_GRACE_MS = 10_000;
const MAX_SIGNAL_REQUEST_BYTES = 64 * 1024;

function wsFrame(opcode, payload) {
  const length = payload.length;
  const head = length < 126 ? Buffer.from([0x80 | opcode, length])
    : length < 65536 ? Buffer.from([0x80 | opcode, 126, length >> 8, length & 255])
    : (() => { const h = Buffer.alloc(10); h[0] = 0x80 | opcode; h[1] = 127; h.writeBigUInt64BE(BigInt(length), 2); return h; })();
  return Buffer.concat([head, payload]);
}

/** Parse the client frames buffered so far: `{ frames, rest }`, or null when one is malformed. */
function wsFrames(buffer) {
  const frames = [];
  let at = 0;
  while (buffer.length - at >= 2) {
    const fin = (buffer[at] & 0x80) !== 0, opcode = buffer[at] & 0x0f, masked = (buffer[at + 1] & 0x80) !== 0;
    let length = buffer[at + 1] & 0x7f, offset = at + 2;
    if (!masked) return null; // a client must mask
    if (length === 126) { if (buffer.length < offset + 2) break; length = buffer.readUInt16BE(offset); offset += 2; }
    else if (length === 127) {
      if (buffer.length < offset + 8) break;
      const big = buffer.readBigUInt64BE(offset);
      if (big > BigInt(MAX_SIGNAL_REQUEST_BYTES)) return null;
      length = Number(big); offset += 8;
    }
    if (length > MAX_SIGNAL_REQUEST_BYTES) return null;
    if (buffer.length < offset + 4 + length) break;
    const mask = buffer.subarray(offset, offset + 4);
    const payload = Buffer.from(buffer.subarray(offset + 4, offset + 4 + length));
    for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
    frames.push({ fin, opcode, payload });
    at = offset + 4 + length;
  }
  return { frames, rest: buffer.subarray(at) };
}

/**
 * Accept signal sockets on `/log/signals`: the first message is the listener's signed `signal_poll`
 * request; the service then pushes it the host's relayed signals, and each later message is a frame
 * the session relays (`{ relay, args }`, answered `{ relayed, result | error }` on the socket).
 */
function serveSignalSockets(server, host) {
  const { createHash } = builtin('node:crypto');
  const sockets = new Set();
  const send = (entry, value) => { try { entry.socket.write(wsFrame(0x1, Buffer.from(encodeLogWire(value)))); } catch { /* closing */ } };
  const close = (entry, code, reason) => {
    if (!sockets.delete(entry) && entry.closed) return;
    entry.closed = true;
    const body = Buffer.alloc(2 + Buffer.byteLength(reason)); body.writeUInt16BE(code, 0); body.write(reason, 2);
    try { entry.socket.end(wsFrame(0x8, body)); } catch { /* gone */ }
  };
  host.service.signalListener = (logId, signal) => {
    for (const entry of sockets) {
      const state = entry.state;
      if (state === null || state.logId !== logId || !forSignalSocket(signal, state.signerId)) continue;
      // As this listener may see it: a removed reader stops hearing the log, a guest hears no private part
      host.service.signalFor(logId, state.signerHex, signal).then(seen => {
        if (seen === null) close(entry, 4003, 'Signal access revoked');
        else send(entry, { ring: state.ring, cursor: signal.seq, signals: [seen] });
      }, () => {});
    }
  };
  const refuse = (socket, status, text) => {
    socket.end(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  };
  server.on('upgrade', (req, socket, head) => {
    let pathname;
    try { pathname = new URL(req.url ?? '/', 'http://localhost').pathname; } catch { pathname = ''; }
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(p => p.trim());
    const key = req.headers['sec-websocket-key'];
    if (pathname !== '/log/signals' || String(req.headers.upgrade ?? '').toLowerCase() !== 'websocket' || typeof key !== 'string') return refuse(socket, 404, 'Not Found');
    if (!protocols.includes(LOG_SIGNAL_PROTOCOL)) return refuse(socket, 400, 'Bad Request');
    if (sockets.size >= MAX_SIGNAL_SOCKETS) return refuse(socket, 429, 'Too Many Requests');
    const accept = createHash('sha1').update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ${LOG_SIGNAL_PROTOCOL}\r\n\r\n`);
    socket.setNoDelay(true);
    // Until its signed request arrives the socket is nobody's
    const entry = { socket, state: null, closed: false, pending: Buffer.alloc(0), message: [] };
    sockets.add(entry);
    // A socket that never sends its signed request gives its place up, so the page URL alone
    // cannot fill the service's sockets and push every listener to polling
    setTimeout(() => { if (entry.state === null && !entry.authorizing) close(entry, 1008, 'Signal watch never authorized'); }, SIGNAL_AUTH_GRACE_MS).unref();
    const onData = chunk => {
      const parsed = wsFrames(Buffer.concat([entry.pending, chunk]));
      if (parsed === null) return close(entry, 1009, 'Malformed or oversized frame');
      entry.pending = parsed.rest;
      for (const frame of parsed.frames) {
        if (frame.opcode === 0x8) return close(entry, 1000, 'closed');
        if (frame.opcode === 0x9) { try { socket.write(wsFrame(0xA, frame.payload)); } catch { /* gone */ } continue; }
        if (frame.opcode === 0xA) continue;
        if (entry.state === null && entry.authorizing) return close(entry, 1008, 'Signal watch not answered yet');
        entry.message.push(frame.payload);
        if (entry.message.reduce((n, part) => n + part.length, 0) > MAX_SIGNAL_REQUEST_BYTES) return close(entry, 1009, 'Request too large');
        if (!frame.fin) continue;
        const text = Buffer.concat(entry.message).toString('utf8');
        entry.message = [];
        // An answered socket's messages are frames its session relays, checked as the service checks any
        if (entry.state !== null) {
          let relay;
          try {
            const decoded = /** @type {{ relay?: unknown, args?: unknown } | null} */ (decodeLogWire(text));
            relay = decoded?.relay;
            const args = decoded?.args;
            if (typeof relay !== 'number' || !Number.isSafeInteger(relay) || !Array.isArray(args)) throw Error('not a relay');
            if (args[0] !== entry.state.logId) {
              send(entry, { relayed: relay, error: 'SIGNAL_UNAUTHORIZED: not the log this socket listens to' });
              continue;
            }
            host.call('relaySignalFrame', args).then(
              result => send(entry, { relayed: relay, result }),
              err => send(entry, { relayed: relay, error: err instanceof Error ? err.message : String(err) }));
          } catch {
            return close(entry, 1008, 'Signal sockets take relayed frames only');
          }
          continue;
        }
        entry.authorizing = true;
        (async () => {
          try {
            const request = /** @type {Parameters<typeof host.service.authorizeSignalWatch>[0] & { logId: string }} the service checks it */ (decodeLogWire(text));
            const answer = await host.service.authorizeSignalWatch(request);
            if (entry.closed) return;
            entry.state = { logId: request.logId, signerHex: answer.signerHex, signerId: answer.signerId, ring: answer.ring };
            send(entry, { ring: answer.ring, cursor: answer.cursor, signals: answer.signals.filter(item => forSignalSocket(item, answer.signerId)) });
          } catch (err) {
            send(entry, { error: err instanceof Error ? err.message : String(err) });
            close(entry, 1008, 'Signal watch refused');
          }
        })();
      }
    };
    socket.on('data', onData);
    socket.on('error', () => { sockets.delete(entry); entry.closed = true; });
    socket.on('close', () => { sockets.delete(entry); entry.closed = true; });
    if (head?.length) onData(head);
  });
  return { closeAll: () => { for (const entry of [...sockets]) close(entry, 1001, 'Service closing'); } };
}

/** Serve the Node Log Service over HTTP at `host:port`. */
export async function createNodeLogServiceServer(options = {}) {
  const http = builtin('node:http');
  const service = await createNodeLogServiceHandler(options);
  const server = http.createServer(async (req, res) => {
    try {
      let parsedUrl;
      try {
        parsedUrl = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        res.writeHead(400, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: 'LOG_URL_MALFORMED' }));
        return;
      }
      // Every call fits one body, a handover too: it moves a log a page at a time (`transferLog`)
      const maxBytes = options.maxBodyBytes ?? LOG_SERVICE_MAX_BODY_BYTES;
      const declaredHeader = req.headers['content-length'];
      if (declaredHeader !== undefined) {
        const declared = Number(declaredHeader);
        if (!Number.isFinite(declared) || declared < 0 || declared > maxBytes) {
          res.writeHead(413, { 'content-type': 'application/json', 'cache-control': 'no-store' });
          res.end(JSON.stringify({ error: 'LOG_BODY_TOO_LARGE' }));
          req.resume();
          return;
        }
      }
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > maxBytes) {
          tooLarge = true;
          req.pause();
          break;
        }
        chunks.push(chunk);
      }
      if (tooLarge) {
        if (!res.headersSent) {
          res.writeHead(413, { 'content-type': 'application/json', 'cache-control': 'no-store', connection: 'close' });
          res.end(JSON.stringify({ error: 'LOG_BODY_TOO_LARGE' }), () => { req.destroy(); });
        }
        return;
      }
      const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
      const headers = [];
      for (const [k, v] of Object.entries(req.headers)) {
        if (typeof v === 'string') headers.push([k, v]);
        else if (Array.isArray(v)) headers.push([k, v.join(', ')]);
      }
      const response = await service.handle(new Request(parsedUrl.href, {
        method: req.method,
        headers,
        ...(body && req.method !== 'GET' && req.method !== 'HEAD' ? { body } : {}),
      }));
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch (err) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
    }
  });
  const signals = serveSignalSockets(server, service.host);
  // Connections no request has arrived on (a browser opens spare ones ahead of need). Node's
  // close() keeps waiting on them, and stops the headers timeout that would end them, so a close
  // with one open hung until the client left; close() ends them.
  const unused = new Set();
  server.on('connection', socket => { unused.add(socket); socket.once('close', () => unused.delete(socket)); });
  server.on('request', req => unused.delete(req.socket));
  await new Promise((/** @type {(value?: unknown) => void} */ resolve, reject) => {
    const onError = err => { server.off('listening', onListen); reject(err); };
    const onListen = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1');
  });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return {
    url: `http://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}`,
    port: address.port,
    handler: service.handle,
    host: service.host,
    close: () => new Promise((/** @type {(value?: unknown) => void} */ resolve) => {
      signals.closeAll();
      server.close(() => { try { service.close(); } finally { resolve(); } });
      // After close(): no connection is taken after the ones ended here
      for (const socket of unused) if (socket.bytesRead === 0) socket.destroy();
      server.closeIdleConnections?.();
    }),
  };
}

// CLI entrypoint: `node server/node-service.mjs`
if (proc?.argv?.[1] && typeof proc.getBuiltinModule === 'function') {
  const { pathToFileURL } = builtin('node:url');
  const { realpathSync } = builtin('node:fs');
  let entryPath = proc.argv[1];
  try { entryPath = realpathSync(entryPath); } catch { /* use raw argv[1] */ }
  if (import.meta.url === pathToFileURL(entryPath).href) {
    const env = proc.env;
    const dataDir = env.TENDRILLER_NODE_SERVICE_DATA_DIR;
    const dbPath = dataDir ? builtin('node:path').join(dataDir, 'log-service.sqlite') : ':memory:';
    const instance = await createNodeLogServiceServer({
      port: Number(env.TENDRILLER_NODE_SERVICE_PORT ?? '8788'),
      host: env.TENDRILLER_NODE_SERVICE_HOST ?? '127.0.0.1',
      dbPath,
    });
    console.log(`Tendriller Node Log Service listening on ${instance.url} (store ${dbPath})`);
    let closing = false;
    for (const sig of ['SIGINT', 'SIGTERM']) {
      proc.on(sig, async () => {
        if (closing) return;
        closing = true;
        await instance.close();
        proc.exit(0);
      });
    }
  }
}
