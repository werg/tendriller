// HTTP/2 front for the local packed host: browsers speak h2 (ALPN, one multiplexed connection
// per origin) as they do to Cloudflare, instead of Miniflare's HTTP/1.1, where Chrome's
// six-connections-per-host limit lets long-lived requests queue every other request (a large-page
// bench once waited 171 s on sync requests the host answered in 2 s). WebSockets stay HTTP/1.1
// upgrades on their own connections, as Chrome opens them to Cloudflare without RFC 8441.
//
//   const front = await startH2Front({ upstreamPort: port });
//   chromium.launch(fixtureBrowserOptions({ certificatePin: front.certificatePin, port, frontPort: front.port }));
//
// The front holds its own throwaway certificate for localhost names (pinned by SPKI like the host's)
// and forwards each request unchanged (method, path, headers, body, Host/SNI) to the host over TLS.
// Native clients (the agent program, the CLI) keep talking to the host directly.
import { execFile } from 'node:child_process';
import { X509Certificate, createHash } from 'node:crypto';
import { existsSync, readdirSync } from 'node:fs';
import { readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import net from 'node:net';
import { join } from 'node:path';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { ownedTempDir } from '../lib/owned-temp-dir.mjs';

const run = promisify(execFile);
// Connection-specific headers (RFC 9113 §8.2.2) never cross the hop.
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'http2-settings', 'te', 'host']);

/** A self-signed P-384 certificate for localhost, *.localhost and *.pages.localhost. */
export async function localhostCertificate({ days = 2 } = {}) {
  const directory = ownedTempDir('h2-front-');
  try {
    const key = join(directory, 'key.pem'), cert = join(directory, 'cert.pem');
    await run('openssl', ['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1', '-nodes', '-days', String(days),
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:*.localhost,DNS:*.pages.localhost',
      '-keyout', key, '-out', cert]);
    return { key: await readFile(key, 'utf8'), cert: await readFile(cert, 'utf8') };
  } finally { await rm(directory, { recursive: true, force: true }); }
}

/** Base64 SHA-256 of a certificate's SPKI (Chrome's --ignore-certificate-errors-spki-list). */
export const spkiPin = pem => createHash('sha256')
  .update(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' })).digest('base64');

/** Request headers for the upstream HTTP/1.1 request: h2 pseudo-headers and hop headers dropped, Host restored. */
function upstreamHeaders(headers, authority) {
  const out = {};
  for (const [name, value] of Object.entries(headers)) if (!name.startsWith(':') && !HOP.has(name)) out[name] = value;
  out.host = authority;
  return out;
}

/**
 * What makes the local host compress as production does, for a build under `publicDirectory`: where
 * the build holds a brotli copy of a file, the request is passed on naming brotli first (Miniflare
 * sends the first coding the browser lists, gzip from Chromium, and would recompress the copy);
 * anywhere else the browser's own order stands, and the host compresses with gzip as before.
 * @param {string} publicDirectory the build's server/public
 * @returns {(path: string) => boolean}
 */
export function precompressedFiles(publicDirectory) {
  const releases = join(publicDirectory, '_tendril/runtime');
  return path => {
    const [, sdk, engine] = /\/_tendril\/(?:sdk\/([A-Za-z0-9_./-]+\.mjs)|runtime\/[a-f0-9]+\/(tendril\.js|wasm\/[A-Za-z0-9_.-]+\.wasm))(?:\?|$)/.exec(path) ?? [];
    const file = sdk ? `sdk/${sdk}` : engine;
    return !!file && !file.includes('..') && existsSync(releases) &&
      readdirSync(releases).some(id => existsSync(join(releases, id, `${file}.br`)));
  };
}

/**
 * Start the front on `port` (0: any free port) forwarding to the host's port `upstreamPort`, over TLS
 * unless `plain` (standalone workerd listens in HTTP). `certificate` is made here when left out.
 * Returns { port, certificatePin, stats(), close() }. `stats()` counts sessions by protocol and the
 * bytes carried each way (`bytesToHost`, `bytesFromHost`).
 */
export async function startH2Front(/** @type {{ upstreamPort: number, port?: number, host?: string, plain?: boolean, certificate?: { key: string, cert: string }, precompressed?: (path: string) => boolean }} */ { upstreamPort, port = 0, host = '127.0.0.1', plain = false, certificate, precompressed }) {
  const { key, cert } = certificate ?? await localhostCertificate();
  const client = plain ? http : https;
  const agent = plain ? new http.Agent({ keepAlive: true, maxSockets: 512 }) : new https.Agent({ keepAlive: true, maxSockets: 512, rejectUnauthorized: false });
  // Bytes carried: request and response bodies and WebSocket tunnels (headers and TLS left out)
  const counts = { h2Sessions: 0, h1Requests: 0, h2Requests: 0, upgrades: 0, errors: 0, bytesToHost: 0, bytesFromHost: 0 };
  const meter = (stream, key) => stream.on('data', chunk => { counts[key] += chunk.length; });
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true, settings: { maxConcurrentStreams: 1000 } });
  server.on('session', () => { counts.h2Sessions++; });
  server.on('request', (req, res) => {
    const authority = req.headers[':authority'] ?? req.headers.host ?? `localhost:${upstreamPort}`;
    if (req.httpVersionMajor === 2) counts.h2Requests++; else counts.h1Requests++;
    const forwarded = upstreamHeaders(req.headers, authority);
    if (precompressed?.(req.url ?? '') && /\bbr\b/.test(String(forwarded['accept-encoding']))) forwarded['accept-encoding'] = 'br, gzip';
    const upstream = client.request(/** @type {https.RequestOptions} */ ({ host: '127.0.0.1', port: upstreamPort, servername: authority.replace(/:\d+$/, ''), agent,
      method: req.method, path: req.url, headers: forwarded }), reply => {
      const headers = {};
      for (const [name, value] of Object.entries(reply.headers)) if (!HOP.has(name)) headers[name] = value;
      res.writeHead(reply.statusCode, headers);
      meter(reply, 'bytesFromHost');
      reply.pipe(res);
      reply.on('error', () => res.destroy());
    });
    upstream.on('information', info => { if (info.statusCode === 103 && typeof res.writeEarlyHints === 'function') {
      const link = info.headers.link; if (link) try { res.writeEarlyHints({ link }); } catch {} } });
    upstream.on('error', () => { counts.errors++; if (!res.headersSent) { res.writeHead(502); res.end(); } else res.destroy(); });
    req.on('aborted', () => upstream.destroy());
    meter(req, 'bytesToHost');
    req.pipe(upstream);
  });
  // HTTP/1.1 WebSocket upgrades: one raw TLS tunnel each (the host speaks the protocol).
  server.on('upgrade', (req, socket, head) => {
    counts.upgrades++;
    const authority = req.headers.host ?? `localhost:${upstreamPort}`;
    const open = () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) { counts.bytesToHost += head.length; upstream.write(head); }
      meter(upstream, 'bytesFromHost'); meter(socket, 'bytesToHost');
      upstream.pipe(socket); socket.pipe(upstream);
    };
    const upstream = plain ? net.connect({ host: '127.0.0.1', port: upstreamPort }, open)
      : tls.connect({ host: '127.0.0.1', port: upstreamPort, servername: authority.replace(/:\d+$/, ''), rejectUnauthorized: false }, open);
    const end = () => { upstream.destroy(); socket.destroy(); };
    upstream.on('error', end); socket.on('error', end); upstream.on('close', () => socket.destroy()); socket.on('close', () => upstream.destroy());
  });
  server.on('sessionError', () => { counts.errors++; });
  await new Promise((/** @type {(value?: unknown) => void} */ resolve, reject) => { server.once('error', reject); server.listen(port, host, () => resolve()); });
  return {
    port: /** @type {net.AddressInfo} */ (server.address()).port,
    certificatePin: spkiPin(cert),
    stats: () => ({ ...counts }),
    close: () => new Promise((/** @type {(value?: unknown) => void} */ resolve) => { agent.destroy(); server.close(() => resolve()); setTimeout(resolve, 2_000).unref?.(); }),
  };
}
