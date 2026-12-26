/** The in-memory Namlu (fake-namlu.ts) as an HTTP or, with `tls`, HTTPS server for real browsers. */
import { createServer, type IncomingMessage, type RequestListener, type Server, type ServerResponse } from 'node:http';
import { createServer as createSecureServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { GATEWAY, SERVICE, type FakeNamlu } from './fake-namlu.ts';

export interface TlsOptions {
  key: string;
  cert: string;
}

export interface ListenResult {
  server: Server;
  port: number;
  close(): void;
}

export async function listen(handler: RequestListener, { tls }: { tls?: TlsOptions } = {}): Promise<ListenResult> {
  const answer: RequestListener = async (req: IncomingMessage, res: ServerResponse) => {
    try {
      await handler(req, res);
    } catch (error) {
      if (res.headersSent) res.destroy();
      else res.writeHead(500).end(String(error));
    }
  };
  const server = tls ? createSecureServer(tls, answer) : createServer(answer);
  // Every loopback address: WebKit resolves *.localhost to ::1, the others to 127.0.0.1
  await new Promise<void>(resolve => server.listen(0, tls ? '::' : '127.0.0.1', () => resolve()));
  const { port } = server.address() as AddressInfo;
  return { server, port, close: () => { server.closeAllConnections(); server.close(); } };
}

const readBody = async (req: IncomingMessage): Promise<string | undefined> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined;
};

/** The fake speaks of fixed https origins; here both are this server. */
export async function namluServer(
  namlu: FakeNamlu,
  { tls, host = '127.0.0.1' }: { tls?: TlsOptions; host?: string } = {},
): Promise<ListenResult & { origin: string }> {
  let origin = '';
  const started = await listen(async (req, res) => {
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-headers': 'authorization, content-type',
      'access-control-allow-methods': 'GET, POST, DELETE',
    };
    if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
    const url = new URL(req.url ?? '/', origin);
    // The page's Worker, which asks Namlu itself
    if (url.pathname === '/worker') {
      const { name, args } = JSON.parse((await readBody(req)) ?? '{}') as { name: string; args?: unknown[] };
      const answer = await namlu.session.extensions.call(name, args).then(
        (value: unknown) => ({ value }),
        (error: unknown) => {
          const e = error as { code?: unknown; message?: string };
          return { error: { code: e?.code, message: e?.message } };
        },
      );
      res.writeHead(200, { ...cors, 'content-type': 'application/json' }).end(JSON.stringify(answer).replaceAll(SERVICE, origin));
      return;
    }
    if (url.pathname === '/oauth/authorize' || url.pathname.startsWith('/approve/')) {
      const next = namlu.visit(url.href, null);
      res.writeHead(302, { location: next ?? '' }).end();
      return;
    }
    const controller = new AbortController();
    res.on('close', () => controller.abort());
    const headers: Record<string, string> = {};
    for (const name of ['authorization', 'content-type']) {
      if (req.headers[name]) headers[name] = String(req.headers[name]).split(';')[0];
    }
    const response = await namlu.fetch(`${SERVICE}${url.pathname}${url.search}`, {
      method: req.method,
      headers,
      body: await readBody(req),
      signal: controller.signal,
    });
    const type = response.headers.get('content-type') ?? 'application/json';
    res.writeHead(response.status, { ...cors, 'content-type': type, 'cache-control': 'no-store' });
    if (type === 'text/event-stream' && response.body) {
      res.flushHeaders();
      const reader = response.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        res.write(value);
      }
      res.end();
      return;
    }
    res.end((await response.text()).replaceAll(SERVICE, origin).replaceAll(GATEWAY, origin));
  }, { tls });
  origin = `${tls ? 'https' : 'http'}://${host}:${started.port}`;
  return { ...started, origin };
}
