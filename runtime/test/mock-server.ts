/** Static publication fixture: application behavior belongs to a supplied session. */
import http from 'node:http';
import type { Page } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { REMOVAL_GATE_SCRIPT } from '../../server/src/removal-gate';
import { RUNTIME_RETRY_SCRIPT } from '../../server/src/runtime-retry';
const root = join(dirname(fileURLToPath(import.meta.url)), '../..');
const asset = (path: string) => readFileSync(join(root, 'dist/runtime/assets', path));
interface MockManifest {
  id: string;
  base: string;
  entry: string;
  runtime: { version: string; id: string; base: string };
  assets: Array<{ path: string; sha256: string; type: string }>;
}
interface RuntimeManifest {
  version: string;
  id: string;
  assets: Array<{ path: string; type: string }>;
}
interface FixtureSocketRecord {
  url: string;
  protocols?: string | string[];
  received: unknown[];
  sent: unknown[];
}
interface FixtureTransportWindow extends Window {
  __fixtureTransport?: { sockets: FixtureSocketRecord[] };
}
const runtimeManifest: RuntimeManifest = JSON.parse(asset('manifest.json').toString());
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
export interface MockTendril {
  id: string; version: number; html: string; noSw: boolean;
  branch?: string;
  /**
   * How the runtime is injected: `sync` (default) a parser-blocking tag; `host` like the host
   * does, a deferred tag followed by the removal gate (server/src/inject.ts); `deferred` the
   * deferred tag alone (a document parsed before the removal began).
   */
  injection?: 'sync' | 'host' | 'deferred';
  files: Record<string, { type: string; body: string }>;
  publications: Map<number, { html: string; files: MockTendril['files']; manifest: MockManifest }>;
}
export class MockServer {
  server!: http.Server;
  port = 0;
  readonly requests: string[] = [];
  upgrades = 0;
  readonly pages = new Map<string, MockTendril>();
  /** Page-relative path -> how many more requests for it answer 503 (transient host faults). */
  readonly faults = new Map<string, number>();
  /** Page-relative path -> milliseconds its responses are held (a slow download). */
  readonly delays = new Map<string, number>();
  get origin() { return `http://127.0.0.1:${this.port}`; }
  create(options: Partial<Pick<MockTendril, 'html' | 'noSw' | 'injection' | 'branch'>> = {}): MockTendril {
    const page = { id: `page-${this.pages.size + 1}`, version: 1, html: '<main>Owned application</main>', noSw: true,
      files: {}, publications: new Map(), ...options };
    this.pages.set(page.id, page); return page;
  }
  base(page: MockTendril) { return `/t/${page.id}/s/key/`; }
  url(page: MockTendril) { return this.origin + this.base(page); }
  runtimeUrl(page: MockTendril) { return `${this.base(page)}_tendril/runtime/${runtimeManifest.id}/`; }
  publication(page: MockTendril, version = page.version) {
    const previous = page.publications.get(version); if (previous) return previous;
    const base = this.base(page), publicationBase = `${base}_publications/${version}/`, files = structuredClone(page.files);
    const manifest = { id: String(version), base: publicationBase, entry: 'index.html',
      runtime: { version: runtimeManifest.version, id: runtimeManifest.id, base: this.runtimeUrl(page) },
      assets: [{ path: 'index.html', sha256: hash(page.html), type: 'text/html' },
        ...Object.entries(files).map(([path, file]) => ({ path, sha256: hash(file.body), type: file.type }))] };
    const cfg = { id: page.id, base, version, documentPath: 'index.html', publication: manifest,
      ...(page.branch ? { branch: { id: page.branch, base: `${base}~${page.branch}/`, defaultBranch: 'main', readable: ['main', page.branch], isPersonal: false } } : {}),
      application: { id: hash(page.id) }, features: { speech: null, shared_by: 'Fixture' } };
    const html = `<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"><base href="${publicationBase}"><script>window.__TENDRIL__=${JSON.stringify(cfg)};</script>` +
      (page.noSw ? '<script>window.__TENDRIL_NO_SW__=true</script>' : '') +
      (page.injection === 'host' || page.injection === 'deferred'
        ? `${page.injection === 'host' ? RUNTIME_RETRY_SCRIPT : ''}<script defer data-tendril-runtime src="${this.runtimeUrl(page)}tendril.js"></script>${page.injection === 'host' ? REMOVAL_GATE_SCRIPT : ''}`
        : `<script src="${this.runtimeUrl(page)}tendril.js"></script>`) + `<title>Page ${page.id}</title></head><body>${page.html}</body></html>`;
    const publication = { html, files, manifest }; page.publications.set(version, publication); return publication;
  }
  /** A receive-only, healthy publication endpoint; all other sockets remain observable failures. */
  async prepareBrowser(page: Page, fixture: MockTendril) {
    const endpoint = new URL('_tendril/publication-ready', this.url(fixture));
    endpoint.protocol = 'ws:';
    await page.routeWebSocket('**/*', route => {
      if (route.url() !== endpoint.href) { route.close({ code: 1008, reason: 'Unexpected application transport' }); return; }
      route.onMessage(() => { route.close({ code: 1008, reason: 'Publication watch is receive-only' }); });
      route.send(JSON.stringify({ type: 'publication', version: 1, current: fixture.version }));
    });
    await page.addInitScript(() => {
      const traffic: { sockets: FixtureSocketRecord[] } = { sockets: [] };
      (window as FixtureTransportWindow).__fixtureTransport = traffic;
      const NativeSocket = window.WebSocket;
      window.WebSocket = class extends NativeSocket {
        constructor(url: string | URL, protocols?: string | string[]) {
          super(url, protocols);
          const record: FixtureSocketRecord = { url: String(url), protocols, received: [], sent: [] };
          traffic.sockets.push(record);
          this.addEventListener('message', event => record.received.push(event.data));
          const send = this.send.bind(this);
          this.send = data => { record.sent.push(data); send(data); };
        }
      };
    });
  }
  async start() {
    this.server = http.createServer((req, res) => this.http(req, res));
    this.server.on('upgrade', (_req, socket) => { this.upgrades++; socket.destroy(); });
    await new Promise<void>(resolve => this.server.listen(0, '127.0.0.1', resolve));
    this.port = (this.server.address() as { port: number }).port;
  }
  async stop() { this.server.closeAllConnections(); await new Promise<void>(resolve => this.server.close(() => resolve())); }
  private http(req: http.IncomingMessage, res: http.ServerResponse) {
    const url = new URL(req.url || '/', this.origin); this.requests.push(url.pathname);
    const match = /^\/t\/([^/]+)\/s\/key\/(.*)$/.exec(url.pathname), page = match && this.pages.get(match[1]);
    if (!page) { res.writeHead(404).end('not found'); return; }
    const rel = decodeURIComponent(match![2]);
    const faults = this.faults.get(rel) ?? 0;
    if (faults > 0) { this.faults.set(rel, faults - 1); res.writeHead(503, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('unavailable'); return; }
    const delay = this.delays.get(rel) ?? 0;
    const send = (status: number, type: string, body: string | Buffer, headers: Record<string, string> = {}) => {
      const answer = () => res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...headers }).end(body);
      if (delay > 0) setTimeout(answer, delay); else answer();
    };
    if (!rel || rel === 'index.html' || (page.branch && rel === `~${page.branch}/`)) {
      return send(200, 'text/html', this.publication(page).html, { 'X-Tendril-Publication': String(page.version) });
    }
    const runtime = `_tendril/runtime/${runtimeManifest.id}/`;
    if (rel.startsWith(runtime)) {
      const path = rel.slice(runtime.length), entry = runtimeManifest.assets.find(item => item.path === path);
      if (path === 'manifest.json') return send(200, 'application/json', JSON.stringify(runtimeManifest));
      return entry ? send(200, entry.type, asset(path)) : send(404, 'text/plain', 'not found');
    }
    const pinned = /^_publications\/(\d+)\/(.*)$/.exec(rel);
    if (pinned) {
      const publication = page.publications.get(Number(pinned[1])); if (!publication) return send(404, 'text/plain', 'not found');
      const headers = { 'X-Tendril-Publication': pinned[1] };
      if (!pinned[2] || pinned[2] === 'index.html') return send(200, 'text/html', publication.html, headers);
      const file = publication.files[pinned[2]];
      return file ? send(200, file.type, file.body, headers) : send(404, 'text/plain', 'not found');
    }
    if (rel === '_tendril/sw.js') return send(200, 'text/javascript', asset('sw.js'), { 'Service-Worker-Allowed': this.base(page) });
    if (rel === '_tendril/info') return send(200, 'application/json', JSON.stringify({ id: page.id, version: page.version, publication: this.publication(page).manifest }));
    return send(404, 'text/plain', 'not found');
  }
}
