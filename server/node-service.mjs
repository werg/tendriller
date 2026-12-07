// Standalone Node 22+ Chronolog Log Service: the same `@chronolog/peer-session/log-service` the
// page Durable Objects host (server/src/log-service.ts), for a self-hosted or fallback sequencer.
// One service over a store in `node:sqlite`, each call committed in one transaction; a restart
// goes on at once, loading only the head records of each log it is asked about;
// `/log/<method>` speaks the same wire as a page's `/_tendril/log/<method>`.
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
  LOG_STORAGE_SCHEMA_SQL,
  openLogServiceHost,
} from '@chronolog/peer-session/log-service';

const proc = globalThis.process;
const builtin = name => proc.getBuiltinModule(name);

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
  'beginAdoption',
  'adoptRecords',
  'adoptCasNodes',
  'completeAdoption',
  'abortAdoption',
]);

/**
 * A Fetch-API handler for the Node Log Service over `dbPath` (`:memory:` by default). The
 * sequencer key is made on first start and kept in the database beside the store.
 * When `options.adminToken` (or `TENDRILLER_NODE_SERVICE_TOKEN`) is set, log creation and
 * handover adoption methods require `Authorization: Bearer <token>`.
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
    identity = createLogIdentity({ accountId: 'tendriller-node-service' });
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
  await new Promise((resolve, reject) => {
    const onError = err => { server.off('listening', onListen); reject(err); };
    const onListen = () => { server.off('error', onError); resolve(); };
    server.once('error', onError);
    server.once('listening', onListen);
    server.listen(options.port ?? 0, options.host ?? '127.0.0.1');
  });
  const address = server.address();
  return {
    url: `http://${address.address.includes(':') ? `[${address.address}]` : address.address}:${address.port}`,
    port: address.port,
    handler: service.handle,
    host: service.host,
    close: () => new Promise(resolve => {
      server.closeIdleConnections?.();
      server.close(() => { service.close(); resolve(); });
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
