// Shared front Worker for the isolated packed host (bench, chaos and stress).
// It wraps the first-app WebSocket forwarding Worker and:
//  - records every request (route, status, time to headers, Server-Timing, injected fault);
//  - shapes traffic on demand: latency plus jitter, failed requests (503), response bodies
//    cut off mid-transfer, optionally only on routes that match a pattern;
//  - tracks forwarded WebSockets so a harness can drop them all at once.
// Faults draw from a seeded PRNG that is re-seeded on every configuration change. A run
// is still timing-dependent (which request draws which number), so faults are
// reproducible in kind and rate, not request by request.
//
// Control endpoints (front Worker only; never forwarded to the engine):
//   GET  /__bench/requests?since=SEQ   request log after SEQ
//   GET|POST /__bench/config           read or merge the shaping configuration
//   POST /__bench/sockets/drop         close every tracked WebSocket (code 1012)
//   GET  /__bench/sockets/closes?since=MS  recent closes of tracked WebSockets (side, code, reason, lifetime)
//   GET  /__bench/sockets/frames?since=MS  host-to-client text frames of tracked WebSockets (first 160 chars), with frames: true
//   GET  /__bench/sockets/stats?since=MS   tracked WebSockets: open now and at most, upgrades, messages and bytes
//                                          each way per route, and client-to-host message times after MS
//                                          (each wakes a hibernated Durable Object; bench cost model)
import { createFirstAppWebsocketProxyWorker } from '../first-app-websocket-host.ts';

export interface ShapingConfig {
  readonly latencyMs: number;
  readonly jitterMs: number;
  readonly failRate: number;
  readonly truncateRate: number;
  readonly routes: string | null;
  readonly seed: number;
}

export interface BenchRequestItem {
  seq: number;
  t: number;
  method: string;
  route: string;
  ws: boolean;
  peer?: string;
  page?: string;
  delayMs?: number;
  fault?: 'failed' | 'truncated';
  status?: number;
  error?: string;
  ms?: number;
  serverTiming?: string;
  bytes?: number;
  requestBytes?: number;
  cacheControl?: string;
  errorBody?: string;
}

export interface FaultCounts {
  failed: number;
  truncated: number;
  delayed: number;
  socketsDropped: number;
}

export interface BenchLogResponse {
  seq: number;
  dropped: number;
  faults: FaultCounts;
  items: BenchRequestItem[];
}

export interface SocketCloseEvent {
  t: number;
  route: string;
  peer?: string;
  by: 'host' | 'client';
  code: number;
  reason: string;
  lifeMs: number;
}

export interface SocketFrameEvent {
  t: number;
  route: string;
  peer?: string;
  text: string;
}

export interface SocketRouteStats {
  upgrades: number;
  open: number;
  maxOpen: number;
  messagesIn: number;
  messagesOut: number;
  bytesIn: number;
  bytesOut: number;
}

export interface SocketStatsResponse {
  upgrades: number;
  open: number;
  maxOpen: number;
  routes: Record<string, SocketRouteStats>;
  incoming: Array<{ t: number; route: string }>;
  outgoing: Array<{ t: number; route: string }>;
}

export interface HostControl {
  seq(): Promise<number>;
  since(seq: number): Promise<BenchRequestItem[]>;
  log(seq?: number): Promise<BenchLogResponse>;
  setLatency(latencyMs: number): Promise<void>;
  shape(config: Partial<ShapingConfig>): Promise<ShapingConfig & { faults: FaultCounts; sockets: number }>;
  clear(): Promise<ShapingConfig & { faults: FaultCounts; sockets: number }>;
  config(): Promise<ShapingConfig & { faults: FaultCounts; sockets: number }>;
  dropSockets(): Promise<{ dropped: number }>;
  socketCloses(since?: number): Promise<SocketCloseEvent[]>;
  socketFrames(since?: number): Promise<SocketFrameEvent[]>;
  socketStats(since?: number): Promise<SocketStatsResponse>;
  transport(): Promise<Record<string, unknown> | null>;
}

export interface RequestSummary {
  total: number;
  spanMs: number;
  perMinute: number | null;
  injected: { failed: number; truncated: number };
  workerErrors: number;
  top: Array<{ route: string; count: number; status5xx: number; faults: number }>;
  faulted: Array<{ t: number; route: string; fault: 'failed' | 'truncated'; peer?: string }>;
}

/** Shaping configuration with nothing injected. */
export const NO_SHAPING: ShapingConfig = Object.freeze({
  latencyMs: 0,
  jitterMs: 0,
  failRate: 0,
  truncateRate: 0,
  routes: null,
  seed: 1,
});

/**
 * Front Worker source. `trackSockets` wraps every forwarded WebSocket (needed for
 * `/__bench/sockets/drop`); without it only latency shaping wraps sockets.
 */
export function frontWorkerSource({ trackSockets = false, frames = false }: { trackSockets?: boolean; frames?: boolean } = {}): string {
  const inner = createFirstAppWebsocketProxyWorker();
  if (!inner.includes('export default {')) throw Error('Unexpected first-app proxy shape');
  return inner.replace('export default {', 'const innerWorker = {') + `
const benchLog = []; let benchSeq = 0; const BENCH_MAX = 100000;
const TRACK_SOCKETS = ${JSON.stringify(Boolean(trackSockets || frames))};
const LOG_FRAMES = ${JSON.stringify(Boolean(frames))};
const benchConfig = ${JSON.stringify(NO_SHAPING)};
const sockets = new Set();
// Recent WebSocket closes (which side, code, reason, lifetime) for diagnosing reconnect churn.
const socketCloses = []; const CLOSES_MAX = 2000;
const socketFrames = []; const FRAMES_MAX = 5000;
const faultCounts = { failed: 0, truncated: 0, delayed: 0, socketsDropped: 0 };
// Tracked sockets' traffic, for the server cost model (scripts/bench/cost-model.ts).
const socketStats = { upgrades: 0, open: 0, maxOpen: 0, routes: {} };
const incomingTimes = [], outgoingTimes = []; const INCOMING_MAX = 50000;
const routeStats = route => socketStats.routes[route] ??= { upgrades: 0, open: 0, maxOpen: 0, messagesIn: 0, messagesOut: 0, bytesIn: 0, bytesOut: 0 };
const frameBytes = data => typeof data === 'string' ? data.length : (data?.byteLength ?? 0);
let rngState = 1;
function reseed(seed) { rngState = (Number(seed) >>> 0) || 1; }
function random() {
  // mulberry32
  rngState = (rngState + 0x6D2B79F5) >>> 0;
  let t = rngState;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
let routePattern = null;
function applyConfig(next) {
  Object.assign(benchConfig, next);
  reseed(benchConfig.seed);
  routePattern = typeof benchConfig.routes === 'string' && benchConfig.routes ? new RegExp(benchConfig.routes) : null;
}
const sleep = ms => ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : null;
// Normalize identifiers so requests aggregate per endpoint.
function benchRoute(url) {
  const page = /^[a-z2-7]{8,}\\.pages\\.localhost$/.test(url.hostname);
  const path = url.pathname
    .replace(/\\/[a-f0-9]{64}(?=\\/|$)/g, '/:hash')
    .replace(/\\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}(?=\\/|$)/g, '/:uuid')
    .replace(/\\/[a-z2-7]{12,40}(?=\\/|$)/g, '/:id')
    .replace(/\\/\\d+(?=\\/|$)/g, '/:n');
  return (page ? 'page ' : 'service ') + path;
}
function delay() {
  const base = benchConfig.latencyMs || 0, jitter = benchConfig.jitterMs || 0;
  return Math.max(0, Math.round(base + (jitter ? (random() * 2 - 1) * jitter : 0)));
}
function forwardSocket(response, route, peer) {
  const opened = Date.now(); let recorded = false;
  // One-way latency of half the shaped RTT on each message, order preserved per direction.
  const upstream = response.webSocket;
  const [client, server] = Object.values(new WebSocketPair());
  upstream.binaryType = server.binaryType = 'arraybuffer';
  const pair = { upstream, server };
  sockets.add(pair);
  const stats = routeStats(route);
  socketStats.upgrades++; stats.upgrades++;
  socketStats.open++; stats.open++;
  socketStats.maxOpen = Math.max(socketStats.maxOpen, socketStats.open); stats.maxOpen = Math.max(stats.maxOpen, stats.open);
  let counted = true;
  const forget = () => { sockets.delete(pair); if (counted) { counted = false; socketStats.open--; stats.open--; } };
  for (const [from, to] of [[upstream, server], [server, upstream]]) {
    let last = 0;
    from.addEventListener('message', event => {
      if (from === upstream) {
        stats.messagesOut++; stats.bytesOut += frameBytes(event.data);
        if (outgoingTimes.length === INCOMING_MAX) outgoingTimes.shift();
        outgoingTimes.push({ t: Date.now(), route });
      }
      else {
        stats.messagesIn++; stats.bytesIn += frameBytes(event.data);
        if (incomingTimes.length === INCOMING_MAX) incomingTimes.shift();
        incomingTimes.push({ t: Date.now(), route });
      }
      if (LOG_FRAMES && from === upstream && typeof event.data === 'string') {
        if (socketFrames.length === FRAMES_MAX) socketFrames.shift();
        socketFrames.push({ t: Date.now(), route, ...(peer ? { peer } : {}), text: event.data.slice(0, 160) });
      }
      const half = Math.round(delay() / 2);
      // Never reorder: a message leaves no earlier than the previous one in this direction.
      const at = Math.max(Date.now() + half, last); last = at;
      const send = () => { try { to.send(event.data); } catch {} };
      if (at <= Date.now()) send(); else setTimeout(send, at - Date.now());
    });
    from.addEventListener('close', event => {
      forget();
      if (!recorded) {
        recorded = true;
        if (socketCloses.length === CLOSES_MAX) socketCloses.shift();
        socketCloses.push({ t: Date.now(), route, ...(peer ? { peer } : {}), by: from === upstream ? 'host' : 'client', code: event.code, reason: String(event.reason ?? '').slice(0, 120), lifeMs: Date.now() - opened });
      }
      const wait = Math.max(0, last - Date.now());
      setTimeout(() => {
        try {
          if (event.code === 1005) to.close(); else if (event.code === 1006) to.close(1011, 'closed abnormally');
          else to.close(event.code, event.reason);
        } catch {}
      }, wait);
    });
    from.addEventListener('error', () => { forget(); try { to.close(1011, 'failed'); } catch {} });
  }
  upstream.accept({ allowHalfOpen: true }); server.accept({ allowHalfOpen: true });
  return new Response(null, { status: 101, headers: response.headers, webSocket: client });
}
// A connection cut mid-body, as a real network does it: the declared length (or chunked
// framing) is kept and the stream fails after part of the body, so the client sees a failed
// transfer, never a silently shorter valid one.
async function truncated(response) {
  const bytes = new Uint8Array(await response.arrayBuffer());
  const cut = bytes.slice(0, Math.floor(bytes.byteLength * random()));
  const headers = new Headers(response.headers); headers.delete('Content-Encoding');
  const body = new ReadableStream({
    start(controller) { if (cut.byteLength) controller.enqueue(cut); },
    pull(controller) { controller.error(new Error('chaos: connection cut')); },
  });
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
}
const json = value => Response.json(value, { headers: { 'Cache-Control': 'no-store' } });
export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    if (url.pathname === '/__bench/requests') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return json({ seq: benchSeq, dropped: Math.max(0, benchSeq - benchLog.length), faults: faultCounts, items: benchLog.filter(item => item.seq > since) });
    }
    if (url.pathname === '/__bench/config') {
      if (request.method === 'POST') applyConfig(await request.json());
      return json({ ...benchConfig, faults: faultCounts, sockets: sockets.size });
    }
    if (url.pathname === '/__bench/sockets/frames') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return json({ frames: socketFrames.filter(item => item.t > since) });
    }
    if (url.pathname === '/__bench/sockets/stats') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return json({ ...socketStats, incoming: incomingTimes.filter(item => item.t > since), outgoing: outgoingTimes.filter(item => item.t > since) });
    }
    if (url.pathname === '/__bench/sockets/closes') {
      const since = Number(url.searchParams.get('since') ?? 0);
      return json({ closes: socketCloses.filter(item => item.t > since) });
    }
    if (url.pathname === '/__bench/sockets/drop' && request.method === 'POST') {
      const count = sockets.size;
      for (const { upstream, server } of [...sockets]) {
        try { server.close(1012, 'chaos: socket dropped'); } catch {}
        try { upstream.close(1012, 'chaos: socket dropped'); } catch {}
      }
      sockets.clear(); faultCounts.socketsDropped += count;
      return json({ dropped: count });
    }
    const websocket = request.headers.get('Upgrade')?.toLowerCase() === 'websocket';
    const item = { seq: ++benchSeq, t: Date.now(), method: request.method, route: benchRoute(url), ws: websocket };
    // Which participant (peer id prefix) a peer route belongs to, for attributing reconnect churn.
    const peer = url.searchParams.get('peerId'); if (peer) item.peer = peer.slice(0, 12);
    // Which page a page route belongs to (its subdomain), for per-page costs such as checkpoint publications.
    const pageId = /^([a-z2-7]{8,})\\.pages\\.localhost$/.exec(url.hostname)?.[1]; if (pageId) item.page = pageId;
    if (benchLog.length === BENCH_MAX) benchLog.shift();
    benchLog.push(item);
    if (url.pathname.startsWith('/__first_app')) return innerWorker.fetch(request, env, ctx);
    const shaped = !routePattern || routePattern.test(url.pathname);
    if (shaped) {
      const wait = websocket ? 0 : delay();
      if (wait) { item.delayMs = wait; faultCounts.delayed++; await sleep(wait); }
      if (!websocket && benchConfig.failRate > 0 && random() < benchConfig.failRate) {
        item.fault = 'failed'; item.status = 503; faultCounts.failed++;
        return new Response('chaos: injected failure', { status: 503, headers: { 'Retry-After': '1', 'Cache-Control': 'no-store' } });
      }
    }
    const started = Date.now();
    let response;
    try { response = await innerWorker.fetch(request, env, ctx); }
    catch (error) { item.error = String(error?.message ?? error).slice(0, 200); throw error; }
    item.ms = Date.now() - started;
    item.status = response.status;
    const timing = response.headers.get('Server-Timing'); if (timing) item.serverTiming = timing.slice(0, 600);
    const length = response.headers.get('Content-Length'); if (length) item.bytes = Number(length);
    const sent = request.headers.get('Content-Length'); if (sent) item.requestBytes = Number(sent);
    const cache = response.headers.get('Cache-Control'); if (cache) item.cacheControl = cache.slice(0, 80);
    // A refusal's reason (the first 160 characters of a 4xx/5xx body), so a bench can say why
    if (response.status >= 400 && !response.webSocket) {
      try { item.errorBody = (await response.clone().text()).slice(0, 160); } catch {}
    }
    if (response.webSocket) return (TRACK_SOCKETS || (shaped && (benchConfig.latencyMs > 0 || benchConfig.jitterMs > 0))) ? forwardSocket(response, item.route, item.peer) : response;
    if (shaped && benchConfig.truncateRate > 0 && response.body && random() < benchConfig.truncateRate) {
      item.fault = 'truncated'; faultCounts.truncated++;
      return truncated(response);
    }
    return response;
  },
};
`;
}

/** Client for the front Worker's control endpoints. */
export function hostControl(service: string): HostControl {
  const get = async <T>(path: string): Promise<T> => {
    const response = await fetch(service + path, { cache: 'no-store' });
    if (!response.ok) throw Error(`front worker ${path}: ${response.status}`);
    return (await response.json()) as T;
  };
  const post = async <T>(path: string, body?: unknown): Promise<T> => {
    const response = await fetch(service + path, { method: 'POST', body: JSON.stringify(body ?? {}) });
    if (!response.ok) throw Error(`front worker ${path}: ${response.status}`);
    return (await response.json()) as T;
  };
  return {
    async seq() { return (await get<BenchLogResponse>('/__bench/requests?since=1e15')).seq; },
    async since(seq) { return (await get<BenchLogResponse>('/__bench/requests?since=' + seq)).items; },
    async log(seq = 0) { return get<BenchLogResponse>('/__bench/requests?since=' + seq); },
    async setLatency(latencyMs) { await post('/__bench/config', { latencyMs }); },
    shape(config) { return post('/__bench/config', config); },
    clear() { return post('/__bench/config', NO_SHAPING); },
    config() { return get('/__bench/config'); },
    dropSockets() { return post('/__bench/sockets/drop'); },
    async socketCloses(since = 0) { return (await get<{ closes: SocketCloseEvent[] }>('/__bench/sockets/closes?since=' + since)).closes; },
    async socketFrames(since = 0) { return (await get<{ frames: SocketFrameEvent[] }>('/__bench/sockets/frames?since=' + since)).frames; },
    socketStats(since = 0) { return get<SocketStatsResponse>('/__bench/sockets/stats?since=' + since); },
    async transport() {
      const response = await fetch(service + '/__first_app_transport', { cache: 'no-store' });
      if (!response.ok) return null;
      const { requestActivity: _omit, ...counters } = (await response.json()) as Record<string, unknown>;
      return counters;
    },
  };
}

/** Request counts per route (and injected faults) in a slice of the request log. */
export function summarizeRequests(items: BenchRequestItem[]): RequestSummary {
  const routes: Record<string, { count: number; status5xx: number; faults: number }> = {};
  let failed = 0;
  let truncated = 0;
  let errors = 0;
  for (const item of items) {
    const route = (routes[item.route] ??= { count: 0, status5xx: 0, faults: 0 });
    route.count++;
    if ((item.status ?? 0) >= 500) route.status5xx++;
    if (item.fault) {
      route.faults++;
      if (item.fault === 'failed') failed++;
      else if (item.fault === 'truncated') truncated++;
    }
    if (item.error) errors++;
  }
  const firstItem = items[0];
  const lastItem = items.at(-1);
  const span = items.length > 1 && firstItem && lastItem ? lastItem.t - firstItem.t : 0;
  return {
    total: items.length,
    spanMs: span,
    perMinute: span > 0 ? Math.round(items.length / (span / 60_000)) : null,
    injected: { failed, truncated },
    workerErrors: errors,
    top: Object.entries(routes)
      .sort((a, b) => b[1].count - a[1].count)
      .slice(0, 15)
      .map(([route, value]) => ({ route, ...value })),
    // Every injected fault (bounded), so a stuck tab can be traced to the request that failed.
    faulted: items
      .filter((item): item is BenchRequestItem & { fault: 'failed' | 'truncated' } => Boolean(item.fault))
      .slice(0, 300)
      .map((item) => ({ t: item.t, route: item.route, fault: item.fault, ...(item.peer ? { peer: item.peer } : {}) })),
  };
}
