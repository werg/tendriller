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
import type { Readable } from 'node:stream';
import { Transform } from 'node:stream';
import tls from 'node:tls';
import { promisify } from 'node:util';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

const run = promisify(execFile);
// Connection-specific headers (RFC 9113 §8.2.2) never cross the hop.
const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'transfer-encoding', 'upgrade', 'http2-settings', 'te', 'host']);

export interface LocalhostCertificate {
  key: string;
  cert: string;
}

export interface H2FrontOptions {
  upstreamPort: number;
  port?: number;
  host?: string;
  plain?: boolean;
  certificate?: LocalhostCertificate;
  precompressed?: (path: string) => boolean;
}

export interface H2FrontStats {
  h2Sessions: number;
  h1Requests: number;
  h2Requests: number;
  upgrades: number;
  errors: number;
  bytesToHost: number;
  bytesFromHost: number;
}

export interface H2FrontLine {
  kbps: number;
  latencyMs: number;
}

/** How the host answers some requests, seen from the browser. */
export interface H2FrontHost {
  /** How long the host takes for a request, in ms, on top of what it really takes. */
  readonly takesMs?: (path: string) => number;
  /** What a request gets in place of its answer: none, ever, or this status. Asked once per request. */
  readonly fault?: (path: string) => 'silent' | number | undefined;
}

export interface H2Front {
  port: number;
  certificatePin: string;
  stats(): H2FrontStats;
  setLine(next: H2FrontLine | null): void;
  /** Make the host slow or faulty for the requests from now on; null: as it is. */
  setHost(next: H2FrontHost | null): void;
  close(): Promise<void>;
}

/** A self-signed P-384 certificate for localhost, *.localhost and *.pages.localhost. */
export async function localhostCertificate({ days = 2 }: { days?: number } = {}): Promise<LocalhostCertificate> {
  const directory = ownedTempDir('h2-front-');
  try {
    const key = join(directory, 'key.pem');
    const cert = join(directory, 'cert.pem');
    await run('openssl', [
      'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:secp384r1', '-nodes', '-days', String(days),
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost,DNS:*.localhost,DNS:*.pages.localhost',
      '-keyout', key, '-out', cert,
    ]);
    return { key: await readFile(key, 'utf8'), cert: await readFile(cert, 'utf8') };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Base64 SHA-256 of a certificate's SPKI (Chrome's --ignore-certificate-errors-spki-list). */
export const spkiPin = (pem: string): string =>
  createHash('sha256')
    .update(new X509Certificate(pem).publicKey.export({ type: 'spki', format: 'der' }))
    .digest('base64');

/** Request headers for the upstream HTTP/1.1 request: h2 pseudo-headers and hop headers dropped, Host restored. */
function upstreamHeaders(headers: http2.IncomingHttpHeaders, authority: string): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!name.startsWith(':') && !HOP.has(name)) out[name] = value;
  }
  out.host = authority;
  return out;
}

/**
 * One direction of a line of `bytesPerMs`: `book(bytes)` reserves the line after what is already
 * queued and says in how many ms those bytes have arrived.
 */
function direction(bytesPerMs: number): (bytes: number) => number {
  let free = 0;
  return (bytes: number) => {
    const now = performance.now();
    free = Math.max(free, now) + bytes / bytesPerMs;
    return free - now;
  };
}

/** A stream that passes its bytes on as the line delivers them, taking turns with the others slice by slice. */
const carried = (book: (bytes: number) => number): Transform =>
  new Transform({
    transform(chunk: Buffer, _encoding, done) {
      let at = 0;
      const next = (): void => {
        if (at >= chunk.length) {
          done();
          return;
        }
        const slice = chunk.subarray(at, (at += 4096));
        setTimeout(() => {
          this.push(slice);
          next();
        }, book(slice.length));
      };
      next();
    },
  });

/**
 * What makes the local host compress as production does, for a build under `publicDirectory`: where
 * the build holds a brotli copy of a file, the request is passed on naming brotli first (Miniflare
 * sends the first coding the browser lists, gzip from Chromium, and would recompress the copy);
 * anywhere else the browser's own order stands, and the host compresses with gzip as before.
 */
export function precompressedFiles(publicDirectory: string): (path: string) => boolean {
  const releases = join(publicDirectory, '_tendril/runtime');
  return (path: string) => {
    const [, sdk, engine] = /\/_tendril\/(?:sdk\/([A-Za-z0-9_./-]+\.mjs)|runtime\/[a-f0-9]+\/(tendril\.js|wasm\/[A-Za-z0-9_.-]+\.wasm))(?:\?|$)/.exec(path) ?? [];
    const file = sdk ? `sdk/${sdk}` : engine;
    return !!file && !file.includes('..') && existsSync(releases) &&
      readdirSync(releases).some((id) => existsSync(join(releases, id, `${file}.br`)));
  };
}

/**
 * Start the front on `port` (0: any free port) forwarding to the host's port `upstreamPort`, over TLS
 * unless `plain` (standalone workerd listens in HTTP). `certificate` is made here when left out.
 * Returns { port, certificatePin, stats(), close() }. `stats()` counts sessions by protocol and the
 * bytes carried each way (`bytesToHost`, `bytesFromHost`).
 *
 * `setLine({ kbps, latencyMs })` puts one slow line between the browsers and the host, shared by
 * everything that passes from then on: `kbps` kilobits per second each way, and `latencyMs` of round
 * trip, half before a request reaches the host and half before its reply starts. Connection setup
 * and packet loss are not modelled. `setLine(null)` takes it away.
 *
 * `setHost({ takesMs, fault })` makes the host slow, or faulty: a request without an answer
 * (`'silent'`, as on a connection that died) or with an error status.
 */
export async function startH2Front({
  upstreamPort,
  port = 0,
  host = '127.0.0.1',
  plain = false,
  certificate,
  precompressed,
}: H2FrontOptions): Promise<H2Front> {
  const { key, cert } = certificate ?? await localhostCertificate();
  const client = plain ? http : https;
  const agent = plain
    ? new http.Agent({ keepAlive: true, maxSockets: 512 })
    : new https.Agent({ keepAlive: true, maxSockets: 512, rejectUnauthorized: false });
  // Bytes carried: request and response bodies and WebSocket tunnels (headers and TLS left out)
  const counts: H2FrontStats = { h2Sessions: 0, h1Requests: 0, h2Requests: 0, upgrades: 0, errors: 0, bytesToHost: 0, bytesFromHost: 0 };
  const meter = (stream: Readable, keyName: 'bytesToHost' | 'bytesFromHost'): void => {
    stream.on('data', (chunk: Buffer) => { counts[keyName] += chunk.length; });
  };
  let line: { delayMs: number; up: (bytes: number) => number; down: (bytes: number) => number } | null = null;
  let slowed: H2FrontHost | null = null;
  /** Run `work` once `bytes` of headers and the one-way delay have passed; at once without a line. */
  const after = (way: 'up' | 'down', bytes: number, work: () => void): void => {
    if (!line) {
      work();
      return;
    }
    setTimeout(work, line[way](bytes) + line.delayMs);
  };
  const through = (from: Readable, way: 'up' | 'down', to: NodeJS.WritableStream): void => {
    if (line) from.pipe(carried(line[way])).pipe(to);
    else from.pipe(to);
  };
  const server = http2.createSecureServer({ key, cert, allowHTTP1: true, settings: { maxConcurrentStreams: 1000 } });
  server.on('session', () => { counts.h2Sessions++; });
  // Headers cross compressed; a few dozen bytes each is what a request costs beside its body.
  const headerBytes = (headers: object): number => Math.ceil(JSON.stringify(headers).length / 2);
  server.on('request', (req, res) => {
    const authorityHeader = req.headers[':authority'] ?? req.headers.host ?? `localhost:${upstreamPort}`;
    const authority = Array.isArray(authorityHeader) ? authorityHeader[0] : authorityHeader;
    if (req.httpVersionMajor === 2) counts.h2Requests++;
    else counts.h1Requests++;
    after('up', headerBytes(req.headers), () => {
      if (req.aborted || res.destroyed) return;
      const path = req.url ?? '', fault = slowed?.fault?.(path), takes = slowed?.takesMs?.(path) ?? 0;
      if (fault !== undefined) {
        req.resume();
        if (fault === 'silent') return;
        res.writeHead(fault, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { code: 'host_unavailable', message: 'The page service is busy.' } }));
        return;
      }
      const forwarded = upstreamHeaders(req.headers, authority);
      if (precompressed?.(req.url ?? '') && /\bbr\b/.test(String(forwarded['accept-encoding']))) {
        forwarded['accept-encoding'] = 'br, gzip';
      }
      const reqOptions: https.RequestOptions = {
        host: '127.0.0.1',
        port: upstreamPort,
        servername: authority.replace(/:\d+$/, ''),
        agent,
        method: req.method,
        path: req.url,
        headers: forwarded,
      };
      const upstream = client.request(reqOptions, (reply) => {
        const headers: http.OutgoingHttpHeaders = {};
        for (const [name, value] of Object.entries(reply.headers)) {
          if (!HOP.has(name)) headers[name] = value;
        }
        meter(reply, 'bytesFromHost');
        reply.on('error', () => res.destroy());
        reply.pause();
        const arrive = (work: () => void): void => after('down', headerBytes(headers), work);
        const answer = (): void => arrive(() => {
          if (res.destroyed) {
            reply.destroy();
            return;
          }
          res.writeHead(reply.statusCode ?? 502, headers);
          through(reply, 'down', res);
        });
        if (takes > 0) setTimeout(answer, takes);
        else answer();
      });
      upstream.on('information', (info) => {
        if (info.statusCode === 103 && typeof res.writeEarlyHints === 'function') {
          const link = info.headers.link;
          if (link) {
            after('down', link.length, () => {
              try { res.writeEarlyHints({ link }); } catch {}
            });
          }
        }
      });
      upstream.on('error', () => {
        counts.errors++;
        if (!res.headersSent) {
          res.writeHead(502);
          res.end();
        } else {
          res.destroy();
        }
      });
      req.on('aborted', () => upstream.destroy());
      meter(req, 'bytesToHost');
      through(req, 'up', upstream);
    });
  });
  // HTTP/1.1 WebSocket upgrades: one raw TLS tunnel each (the host speaks the protocol).
  server.on('upgrade', (req, socket, head) => {
    counts.upgrades++;
    const authority = req.headers.host ?? `localhost:${upstreamPort}`;
    const open = (): void => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      upstream.write(lines.join('\r\n') + '\r\n\r\n');
      if (head?.length) {
        counts.bytesToHost += head.length;
        upstream.write(head);
      }
      meter(upstream, 'bytesFromHost');
      meter(socket, 'bytesToHost');
      through(upstream, 'down', socket);
      through(socket, 'up', upstream);
    };
    const upstream = plain
      ? net.connect({ host: '127.0.0.1', port: upstreamPort }, open)
      : tls.connect({ host: '127.0.0.1', port: upstreamPort, servername: authority.replace(/:\d+$/, ''), rejectUnauthorized: false }, open);
    const end = (): void => {
      upstream.destroy();
      socket.destroy();
    };
    upstream.on('error', end);
    socket.on('error', end);
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
  });
  server.on('sessionError', () => { counts.errors++; });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => resolve());
  });
  return {
    port: (server.address() as net.AddressInfo).port,
    certificatePin: spkiPin(cert),
    stats: () => ({ ...counts }),
    setLine: (next: H2FrontLine | null) => {
      line = next ? { delayMs: next.latencyMs / 2, up: direction(next.kbps / 8), down: direction(next.kbps / 8) } : null;
    },
    setHost: (next: H2FrontHost | null) => { slowed = next; },
    close: () => new Promise<void>((resolve) => {
      agent.destroy();
      server.close(() => resolve());
      setTimeout(resolve, 2_000).unref?.();
    }),
  };
}
