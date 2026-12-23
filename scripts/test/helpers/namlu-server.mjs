/** The in-memory Namlu (fake-namlu.mjs) as an HTTP or, with `tls`, HTTPS server for real browsers. */
import { createServer } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import { GATEWAY, SERVICE } from './fake-namlu.mjs';

/** @param {import('node:http').RequestListener} handler @param {{ tls?: { key: string, cert: string } }} [options] */
export async function listen(handler, { tls } = {}) {
  const answer = async (/** @type {any} */ req, /** @type {any} */ res) => {
    try { await handler(req, res); } catch (error) { if (res.headersSent) res.destroy(); else res.writeHead(500).end(String(error)); }
  };
  const server = tls ? createSecureServer(tls, answer) : createServer(answer);
  // Every loopback address: WebKit resolves *.localhost to ::1, the others to 127.0.0.1
  await new Promise(resolve => server.listen(0, tls ? '::' : '127.0.0.1', () => resolve(undefined)));
  const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
  return { server, port, close: () => { server.closeAllConnections(); server.close(); } };
}

const readBody = async (/** @type {import('node:http').IncomingMessage} */ req) => {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
};

/**
 * The fake speaks of fixed https origins; here both are this server.
 * @param {any} namlu @param {{ tls?: { key: string, cert: string }, host?: string }} [options]
 */
export async function namluServer(namlu, { tls, host = '127.0.0.1' } = {}) {
  let origin = '';
  const started = await listen(async (req, res) => {
    const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'authorization, content-type', 'access-control-allow-methods': 'GET, POST, DELETE' };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
    const url = new URL(/** @type {string} */ (req.url), origin);
    // The page's Worker, which asks Namlu itself
    if (url.pathname === '/worker') {
      const { name, args } = JSON.parse(/** @type {string} */ (await readBody(req)));
      const answer = await namlu.session.extensions.call(name, args).then((/** @type {unknown} */ value) => ({ value }), (/** @type {any} */ error) => ({ error: { code: error.code, message: error.message } }));
      res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(answer).replaceAll(SERVICE, origin));
      return;
    }
    if (url.pathname === '/oauth/authorize' || url.pathname.startsWith('/approve/')) {
      res.writeHead(302, { location: namlu.visit(url.href, null) }).end();
      return;
    }
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    /** @type {Record<string, string>} */
    const headers = {};
    for (const name of ['authorization', 'content-type']) if (req.headers[name]) headers[name] = String(req.headers[name]).split(';')[0];
    /** @type {Response} */
    const response = await namlu.fetch(`${SERVICE}${url.pathname}${url.search}`, { method: req.method, headers, body: await readBody(req), signal: controller.signal });
    const type = response.headers.get('content-type') ?? 'application/json';
    res.writeHead(response.status, { ...cors, 'content-type': type, 'cache-control': 'no-store' });
    if (type === 'text/event-stream') {
      res.flushHeaders();
      for await (const chunk of /** @type {any} */ (response.body)) res.write(chunk);
      res.end();
      return;
    }
    res.end((await response.text()).replaceAll(SERVICE, origin).replaceAll(GATEWAY, origin));
  }, { tls });
  origin = `${tls ? 'https' : 'http'}://${host}:${started.port}`;
  return { ...started, origin };
}
