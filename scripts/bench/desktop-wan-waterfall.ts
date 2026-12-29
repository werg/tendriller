#!/usr/bin/env node
// Comprehensive multi-browser WAN waterfall benchmark & profiler for Chronolog OS Desktop.
//
// Runs 2..6 isolated cold anonymous browser contexts simultaneously under CDP WAN
// emulation (default 100 ms RTT, 10 Mbps down / 4 Mbps up) and measures EVERY supported
// Desktop app, interactive terminal app, and common CLI across multiple realistic actions
// with an explicit sub-2000 ms latency target scorecard.
//
// For every action, captures:
//   - Actor paint latency & Peer B/C receive-to-paint latency (ms)
//   - Pass/Over vs --target-ms (default 2000 ms)
//   - Worker/MessagePort RPC count, wall time, per-method breakdown & bytes transferred
//   - CAS `/getContent` fetches (count, bytes, ms)
//   - DO / host HTTP requests (by endpoint) & WebSocket frames/bytes
//   - Main-thread Long Tasks (>50 ms) & runtime pageErrors
import { chromium } from '@playwright/test';
import type { Browser, BrowserContext, CDPSession, Page, Request } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fixtureBrowserOptions, localCertificatePin } from '../first-app-fixture.ts';

interface WaterfallMethodStats {
  count: number;
  ms: number;
  maxMs: number;
  reqBytes: number;
  resBytes: number;
}

interface WaterfallWorkerSnapshot {
  toWorkerCount: number;
  fromWorkerCount: number;
  toWorkerBytes: number;
  fromWorkerBytes: number;
  rpcCompleted: number;
  rpcTotalMs: number;
  longTaskCount: number;
  longTaskMs: number;
  methods: Record<string, WaterfallMethodStats>;
}

interface KindBucket {
  count: number;
  bytes: number;
  ms: number;
  stD1Ms: number;
  stRpcMs: number;
  stTotalMs: number;
  stMget: number;
  stLget: number;
  stCget: number;
  stCput: number;
  stSput: number;
  stMput: number;
}

interface WaterfallCapture {
  httpCount: number;
  httpBytes: number;
  httpMs: number;
  byKind: Record<string, KindBucket>;
  wsSentFrames: number;
  wsSentBytes: number;
  wsRecvFrames: number;
  wsRecvBytes: number;
  worker: WaterfallWorkerSnapshot | null;
}

interface WaterfallDiff {
  httpCount: number;
  httpBytes: number;
  httpMs: number;
  byKind: Record<string, KindBucket>;
  wsSentFrames: number;
  wsSentBytes: number;
  wsRecvFrames: number;
  wsRecvBytes: number;
  rpcCount: number;
  rpcMs: number;
  toWorkerBytes: number;
  fromWorkerBytes: number;
  longTaskCount: number;
  longTaskMs: number;
  methods: Record<string, { count: number; ms: number; reqBytes: number; resBytes: number }>;
}

interface WaterfallPeer {
  label: string;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  net: {
    httpCount: number;
    httpBytes: number;
    httpMs: number;
    byKind: Record<string, KindBucket>;
    wsSentFrames: number;
    wsSentBytes: number;
    wsRecvFrames: number;
    wsRecvBytes: number;
    pageErrors: string[];
  };
  capture: () => Promise<WaterfallCapture>;
}

interface ActionResult {
  actorMs?: number;
  peerMs?: Record<string, number>;
  budgetMs?: number;
  pass: boolean;
  error?: string;
  note?: string;
  actor?: WaterfallDiff;
  observers?: Record<string, WaterfallDiff>;
  [key: string]: unknown;
}

interface ActionCallbackResult {
  actorMs?: number;
  peerMs?: Record<string, number>;
  note?: string;
  extra?: Record<string, unknown>;
}

interface RpcMessage {
  protocol?: string;
  id?: number;
  method?: string;
  args?: unknown[];
}

interface WaterfallReport {
  timestamp: string;
  config: {
    url: string;
    rttMs: number;
    downMbps: number;
    upMbps: number;
    peers: number;
    targetMs: number;
  };
  boot: Array<{ label: string; interactiveMs: number; readyMs: number; counters: WaterfallCapture }>;
  actions: Record<string, ActionResult>;
  errors: Array<{ peer: string; error: string }>;
}

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://chronolog-os.tendriller.site/' },
    rtt: { type: 'string', default: '100' },
    'down-mbps': { type: 'string', default: '10' },
    'up-mbps': { type: 'string', default: '4' },
    peers: { type: 'string', default: '3' },
    'target-ms': { type: 'string', default: '2000' },
    out: { type: 'string' },
    only: { type: 'string' }, // comma-separated groups: cli,termapps,notebook,life,files,procs,preview,chat,chess,puzzles,nethack,freedoom,workspace
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(`Usage: node scripts/bench/desktop-wan-waterfall.ts [--url URL] [--rtt 100] [--peers 3] [--target-ms 2000] [--only cli,termapps,...] [--out report.json]`);
  process.exit(0);
}

let targetUrl = new URL(values.url);
const rttMs = Number(values.rtt);
const downBps = Math.round((Number(values['down-mbps']) * 1024 * 1024) / 8);
const upBps = Math.round((Number(values['up-mbps']) * 1024 * 1024) / 8);
const peerCount = Math.max(2, Math.min(6, Number(values.peers) || 3));
const targetMs = Number(values['target-ms']) || 2000;
const onlyGroups = values.only ? new Set(values.only.split(',').map((s) => s.trim()).filter(Boolean)) : null;
const want = (group: string): boolean => !onlyGroups || onlyGroups.has(group);
const isLocal = targetUrl.hostname === '127.0.0.1' || targetUrl.hostname === 'localhost' || targetUrl.hostname.endsWith('.localhost');

// Injected before page scripts run: intercepts Chronolog's `chronolog/log-owner/v1` RPC
// traffic across Worker and MessagePort transports + main-thread Long Tasks.
const WATERFALL_INIT_SCRIPT = (): void => {
  const PROTO = 'chronolog/log-owner/v1';
  const pending = new Map<number, { label: string; start: number; reqBytes: number }>();
  const state = {
    toWorkerCount: 0,
    fromWorkerCount: 0,
    toWorkerBytes: 0,
    fromWorkerBytes: 0,
    rpcCompleted: 0,
    rpcTotalMs: 0,
    methods: Object.create(null) as Record<string, WaterfallMethodStats>,
    longTaskCount: 0,
    longTaskMs: 0,
  };

  function estimateBytes(value: unknown, depth = 0): number {
    if (value == null || depth > 8) return 4;
    const t = typeof value;
    if (t === 'string') return (value as string).length;
    if (t === 'number' || t === 'boolean') return 8;
    if (ArrayBuffer.isView(value)) return value.byteLength;
    if (value instanceof ArrayBuffer) return value.byteLength;
    if (Array.isArray(value)) {
      let sum = 2;
      const limit = Math.min(value.length, 256);
      for (let i = 0; i < limit; i++) sum += estimateBytes(value[i], depth + 1);
      if (value.length > limit) sum = Math.round((sum / limit) * value.length);
      return sum;
    }
    if (t === 'object') {
      const rec = value as Record<string, unknown>;
      let sum = 2;
      const keys = Object.keys(rec);
      const limit = Math.min(keys.length, 256);
      for (let i = 0; i < limit; i++) {
        const k = keys[i];
        sum += k.length + estimateBytes(rec[k], depth + 1);
      }
      if (keys.length > limit) sum = Math.round((sum / limit) * keys.length);
      return sum;
    }
    return 8;
  }

  function bucketOf(method: string): WaterfallMethodStats {
    return (state.methods[method] ??= { count: 0, ms: 0, maxMs: 0, reqBytes: 0, resBytes: 0 });
  }

  function methodLabel(msg: RpcMessage): string {
    const m = String(msg.method ?? 'unknown');
    if (m === 'readView.query' && Array.isArray(msg.args)) {
      const topic = String(msg.args[1] ?? '');
      const shortTopic = topic.startsWith('proc-tree/') ? 'proc-tree/*' : topic;
      const opts = msg.args[2] as { query?: string } | undefined;
      const q = opts?.query ? `:${opts.query}` : '';
      return `readView.query(${shortTopic}${q})`;
    }
    if (m === 'query' && Array.isArray(msg.args)) {
      const topic = String(msg.args[0] ?? '');
      const shortTopic = topic.startsWith('proc-tree/') ? 'proc-tree/*' : topic;
      const opts = msg.args[1] as { query?: string } | undefined;
      const q = opts?.query ? `:${opts.query}` : '';
      return `query(${shortTopic}${q})`;
    }
    return m;
  }

  function onOutbound(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const rpc = msg as RpcMessage;
    const bytes = estimateBytes(msg);
    state.toWorkerCount += 1;
    state.toWorkerBytes += bytes;
    if (rpc.protocol === PROTO && typeof rpc.id === 'number' && typeof rpc.method === 'string') {
      pending.set(rpc.id, { label: methodLabel(rpc), start: performance.now(), reqBytes: bytes });
    }
  }

  function onInbound(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const rpc = msg as RpcMessage;
    const bytes = estimateBytes(msg);
    state.fromWorkerCount += 1;
    state.fromWorkerBytes += bytes;
    if (rpc.protocol === PROTO && typeof rpc.id === 'number' && pending.has(rpc.id)) {
      const rec = pending.get(rpc.id)!;
      pending.delete(rpc.id);
      const elapsed = performance.now() - rec.start;
      state.rpcCompleted += 1;
      state.rpcTotalMs += elapsed;
      const b = bucketOf(rec.label);
      b.count += 1;
      b.ms += elapsed;
      if (elapsed > b.maxMs) b.maxMs = elapsed;
      b.reqBytes += rec.reqBytes;
      b.resBytes += bytes;
    }
  }

  function wrapPostMessage(proto: { postMessage?: (...args: unknown[]) => void } | undefined): void {
    const orig = proto?.postMessage;
    if (typeof orig !== 'function') return;
    proto!.postMessage = function wrappedPostMessage(this: unknown, message: unknown, ...rest: unknown[]) {
      try {
        onOutbound(message);
      } catch {}
      return orig.call(this, message, ...rest);
    };
  }

  const seenInbound = new WeakSet<Event>();
  function handleMessageEvent(ev: Event): void {
    if (!ev || seenInbound.has(ev)) return;
    seenInbound.add(ev);
    try {
      onInbound((ev as MessageEvent).data);
    } catch {}
  }

  function wrapInbound(proto: object | undefined): void {
    const target = proto as { addEventListener?: (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => void } | undefined;
    const origAdd = target?.addEventListener;
    if (typeof origAdd === 'function') {
      target!.addEventListener = function wrappedAdd(this: unknown, type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) {
        if (type === 'message' && listener) origAdd.call(this, 'message', handleMessageEvent);
        return origAdd.call(this, type, listener, options);
      };
    }
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'onmessage') : null;
    if (desc?.set) {
      Object.defineProperty(proto!, 'onmessage', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(this: EventTarget, fn: unknown) {
          if (typeof fn === 'function') this.addEventListener('message', handleMessageEvent);
          return desc.set!.call(this, fn);
        },
      });
    }
  }

  wrapPostMessage(Worker.prototype as unknown as { postMessage?: (...args: unknown[]) => void });
  wrapInbound(Worker.prototype);
  wrapPostMessage(MessagePort.prototype as unknown as { postMessage?: (...args: unknown[]) => void });
  wrapInbound(MessagePort.prototype);

  try {
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        state.longTaskCount += 1;
        state.longTaskMs += entry.duration;
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}

  (window as unknown as { __WAN_WATERFALL__?: { snapshot: () => WaterfallWorkerSnapshot } }).__WAN_WATERFALL__ = {
    snapshot(): WaterfallWorkerSnapshot {
      const methods: Record<string, WaterfallMethodStats> = {};
      for (const [k, v] of Object.entries(state.methods)) {
        methods[k] = {
          count: v.count,
          ms: Math.round(v.ms * 10) / 10,
          maxMs: Math.round(v.maxMs * 10) / 10,
          reqBytes: v.reqBytes,
          resBytes: v.resBytes,
        };
      }
      return {
        toWorkerCount: state.toWorkerCount,
        fromWorkerCount: state.fromWorkerCount,
        toWorkerBytes: state.toWorkerBytes,
        fromWorkerBytes: state.fromWorkerBytes,
        rpcCompleted: state.rpcCompleted,
        rpcTotalMs: Math.round(state.rpcTotalMs * 10) / 10,
        longTaskCount: state.longTaskCount,
        longTaskMs: Math.round(state.longTaskMs * 10) / 10,
        methods,
      };
    },
  };
};

function classifyPath(rawUrl: string): string {
  try {
    const p = new URL(rawUrl).pathname;
    if (p.includes('/getContent')) return 'cas:getContent';
    if (p.includes('/putContent')) return 'cas:putContent';
    if (p.includes('/holdsContent')) return 'cas:holdsContent';
    if (p.includes('/submitEntry') || p.includes('/submitEntries')) return 'log:submit';
    if (p.includes('/pull')) return 'log:pull';
    if (p.includes('/push')) return 'log:push';
    if (p.includes('/_tendril/log/')) return 'log:other';
    if (p.includes('/_tendril/assets/')) return 'asset:ext';
    if (p.includes('/_tendril/sdk/')) return 'asset:sdk';
    if (p.endsWith('.wasm')) return 'asset:wasm';
    if (p.endsWith('.mjs') || p.endsWith('.js')) return 'asset:js';
    return 'http:other';
  } catch {
    return 'http:other';
  }
}

function emptyKindBucket(): KindBucket {
  return { count: 0, bytes: 0, ms: 0, stD1Ms: 0, stRpcMs: 0, stTotalMs: 0, stMget: 0, stLget: 0, stCget: 0, stCput: 0, stSput: 0, stMput: 0 };
}

async function openInstrumentedPeer(browser: Browser, label: string): Promise<WaterfallPeer> {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1380, height: 900 },
    ignoreHTTPSErrors: isLocal,
  });
  await context.addInitScript(WATERFALL_INIT_SCRIPT);
  const page = await context.newPage();
  page.setDefaultTimeout(45_000);

  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  if (rttMs > 0) {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: rttMs,
      downloadThroughput: downBps,
      uploadThroughput: upBps,
      connectionType: 'wifi',
    });
  }

  const net = {
    httpCount: 0,
    httpBytes: 0,
    httpMs: 0,
    byKind: Object.create(null) as Record<string, KindBucket>,
    wsSentFrames: 0,
    wsSentBytes: 0,
    wsRecvFrames: 0,
    wsRecvBytes: 0,
    pageErrors: [] as string[],
  };

  const reqStart = new Map<Request, number>();
  page.on('pageerror', (err) => net.pageErrors.push(String(err?.message ?? err)));
  page.on('request', (req) => reqStart.set(req, performance.now()));
  page.on('response', async (res) => {
    const req = res.request();
    const started = reqStart.get(req) ?? performance.now();
    reqStart.delete(req);
    const ms = performance.now() - started;
    const kind = classifyPath(res.url());
    const hdrs = res.headers();
    let bytes = Number(hdrs['content-length'] ?? 0);
    if (!Number.isFinite(bytes) || bytes <= 0) {
      try {
        bytes = (await res.body()).byteLength;
      } catch {
        bytes = 0;
      }
    }
    const st = hdrs['server-timing'] ?? '';
    const stMetric = (name: string): number => Number(new RegExp(`${name};dur=([0-9.]+)`).exec(st)?.[1] ?? 0);
    net.httpCount += 1;
    net.httpBytes += bytes;
    net.httpMs += ms;
    const b = (net.byKind[kind] ??= emptyKindBucket());
    b.count += 1;
    b.bytes += bytes;
    b.ms += ms;
    b.stD1Ms += stMetric('d1');
    b.stRpcMs += stMetric('rpc');
    b.stTotalMs += stMetric('total');
    b.stMget += stMetric('mget');
    b.stLget += stMetric('lget');
    b.stCget += stMetric('cget');
    b.stCput += stMetric('cput');
    b.stSput += stMetric('sput');
    b.stMput += stMetric('mput');
  });

  cdp.on('Network.webSocketFrameSent', ({ response }) => {
    net.wsSentFrames += 1;
    net.wsSentBytes += response?.payloadData?.length ?? 0;
  });
  cdp.on('Network.webSocketFrameReceived', ({ response }) => {
    net.wsRecvFrames += 1;
    net.wsRecvBytes += response?.payloadData?.length ?? 0;
  });

  async function capture(): Promise<WaterfallCapture> {
    const worker = await page
      .evaluate(() => (window as unknown as { __WAN_WATERFALL__?: { snapshot: () => WaterfallWorkerSnapshot } }).__WAN_WATERFALL__?.snapshot?.() ?? null)
      .catch(() => null);
    const byKind: Record<string, KindBucket> = {};
    for (const [k, v] of Object.entries(net.byKind)) {
      byKind[k] = {
        count: v.count,
        bytes: v.bytes,
        ms: Math.round(v.ms),
        stD1Ms: Math.round(v.stD1Ms),
        stRpcMs: Math.round(v.stRpcMs),
        stTotalMs: Math.round(v.stTotalMs),
        stMget: Math.round(v.stMget),
        stLget: Math.round(v.stLget),
        stCget: Math.round(v.stCget),
        stCput: Math.round(v.stCput),
        stSput: Math.round(v.stSput),
        stMput: Math.round(v.stMput),
      };
    }
    return {
      httpCount: net.httpCount,
      httpBytes: net.httpBytes,
      httpMs: Math.round(net.httpMs),
      byKind,
      wsSentFrames: net.wsSentFrames,
      wsSentBytes: net.wsSentBytes,
      wsRecvFrames: net.wsRecvFrames,
      wsRecvBytes: net.wsRecvBytes,
      worker,
    };
  }

  return { label, context, page, cdp, net, capture };
}

function diffCounters(before: WaterfallCapture, after: WaterfallCapture): WaterfallDiff {
  const byKind: Record<string, KindBucket> = {};
  const kinds = new Set([...Object.keys(before.byKind ?? {}), ...Object.keys(after.byKind ?? {})]);
  for (const k of kinds) {
    const b = before.byKind?.[k] ?? emptyKindBucket();
    const a = after.byKind?.[k] ?? emptyKindBucket();
    if (a.count > b.count) {
      byKind[k] = {
        count: a.count - b.count,
        bytes: a.bytes - b.bytes,
        ms: a.ms - b.ms,
        stD1Ms: a.stD1Ms - b.stD1Ms,
        stRpcMs: a.stRpcMs - b.stRpcMs,
        stTotalMs: a.stTotalMs - b.stTotalMs,
        stMget: a.stMget - b.stMget,
        stLget: a.stLget - b.stLget,
        stCget: a.stCget - b.stCget,
        stCput: a.stCput - b.stCput,
        stSput: a.stSput - b.stSput,
        stMput: a.stMput - b.stMput,
      };
    }
  }
  const methods: Record<string, { count: number; ms: number; reqBytes: number; resBytes: number }> = {};
  if (before.worker && after.worker) {
    for (const [m, a] of Object.entries(after.worker.methods ?? {})) {
      const b = before.worker.methods?.[m] ?? { count: 0, ms: 0, reqBytes: 0, resBytes: 0 };
      if (a.count > b.count) {
        methods[m] = {
          count: a.count - b.count,
          ms: Math.round((a.ms - b.ms) * 10) / 10,
          reqBytes: a.reqBytes - b.reqBytes,
          resBytes: a.resBytes - b.resBytes,
        };
      }
    }
  }
  return {
    httpCount: after.httpCount - before.httpCount,
    httpBytes: after.httpBytes - before.httpBytes,
    httpMs: after.httpMs - before.httpMs,
    byKind,
    wsSentFrames: after.wsSentFrames - before.wsSentFrames,
    wsSentBytes: after.wsSentBytes - before.wsSentBytes,
    wsRecvFrames: after.wsRecvFrames - before.wsRecvFrames,
    wsRecvBytes: after.wsRecvBytes - before.wsRecvBytes,
    rpcCount: (after.worker?.rpcCompleted ?? 0) - (before.worker?.rpcCompleted ?? 0),
    rpcMs: Math.round(((after.worker?.rpcTotalMs ?? 0) - (before.worker?.rpcTotalMs ?? 0)) * 10) / 10,
    toWorkerBytes: (after.worker?.toWorkerBytes ?? 0) - (before.worker?.toWorkerBytes ?? 0),
    fromWorkerBytes: (after.worker?.fromWorkerBytes ?? 0) - (before.worker?.fromWorkerBytes ?? 0),
    longTaskCount: (after.worker?.longTaskCount ?? 0) - (before.worker?.longTaskCount ?? 0),
    longTaskMs: Math.round(((after.worker?.longTaskMs ?? 0) - (before.worker?.longTaskMs ?? 0)) * 10) / 10,
    methods,
  };
}

function topMethods(methods: Record<string, { count: number; ms: number; reqBytes: number; resBytes: number }> | undefined, limit = 4): string {
  return Object.entries(methods ?? {})
    .sort((a, b) => b[1].ms - a[1].ms || b[1].resBytes - a[1].resBytes)
    .slice(0, limit)
    .map(([m, v]) => `${m} x${v.count} (${v.ms}ms, ${Math.round(v.resBytes / 1024)}KiB)`)
    .join(', ');
}

function logStage(name: string, res: ActionResult): void {
  if (res.error) {
    console.log(`[FAIL] ${name}: ${res.error}`);
    return;
  }
  const ms = res.actorMs ?? 0;
  const budget = res.budgetMs ?? targetMs;
  const badge = ms <= budget ? 'PASS' : 'OVER';
  const peersStr = res.peerMs ? ' ' + Object.entries(res.peerMs).map(([k, v]) => `${k}=${v}ms`).join(' ') : '';
  const extra = res.note ? ` (${res.note})` : '';
  const a = res.actor;
  const stats = a
    ? ` | rpcs=${a.rpcCount} (${a.rpcMs}ms, fromW=${Math.round(a.fromWorkerBytes / 1024)}KiB) http=${a.httpCount} cas=${a.byKind['cas:getContent']?.count ?? 0} ws=${a.wsSentFrames}/${a.wsRecvFrames} lt=${a.longTaskMs}ms`
    : '';
  console.log(`[${badge}] ${name}: actor=${ms}ms${peersStr}${extra}${stats}`);
  if (a) {
    const top = topMethods(a.methods);
    if (top) console.log(`       RPCs: ${top}`);
  }
}

async function bootPeer(peer: WaterfallPeer): Promise<{ interactiveMs: number; readyMs: number; counters: WaterfallCapture }> {
  const start = performance.now();
  await peer.page.goto(targetUrl.href, { waitUntil: 'domcontentloaded' });
  await peer.page.waitForFunction(() => typeof (document.querySelector('#open-local-shell') as HTMLElement | null)?.onclick === 'function');
  const interactiveMs = Math.round(performance.now() - start);
  await peer.page.waitForFunction(() => performance.getEntriesByName('desktop.session-ready', 'mark').length > 0, null, { timeout: 60_000 });
  const readyMs = Math.round(performance.now() - start);
  if (await peer.page.locator('#welcome-close').isVisible().catch(() => false)) {
    await peer.page.locator('#welcome-close').click().catch(() => {});
  }
  return { interactiveMs, readyMs, counters: await peer.capture() };
}

async function clickDockButton(peer: WaterfallPeer, selector: string): Promise<void> {
  const { page } = peer;
  if (await page.locator('#welcome-close').isVisible().catch(() => false)) {
    await page.locator('#welcome-close').click().catch(() => {});
  }
  if (!(await page.locator('#sidebar').isVisible().catch(() => false))) {
    await page.locator('#dock-toggle').click().catch(() => {});
  }
  const btn = page.locator(selector).first();
  await btn.waitFor({ state: 'visible', timeout: 10_000 });
  await btn.click();
}

async function ensureSharedTerminal(peer: WaterfallPeer, { forceNew = false } = {}) {
  const { page } = peer;
  if (await page.locator('#welcome-close').isVisible().catch(() => false)) {
    await page.locator('#welcome-close').click().catch(() => {});
  }
  const prevIds = await page
    .locator('.wm-window.shared[data-win-kind="terminal"]')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.winId));
  if (!forceNew && prevIds.length > 0 && prevIds.at(-1)) {
    const id = prevIds.at(-1)!;
    const win = page.locator(`.wm-window[data-win-id="${id}"]`);
    await win.locator('.wm-titlebar').click().catch(() => {});
    await win.locator('.xterm:visible').last().waitFor({ timeout: 20_000 });
    return { id, win };
  }
  let openedNew = false;
  if (forceNew && prevIds.length > 0) {
    // Open the Terminal stack menu in the taskbar and click `+ New shared terminal`.
    const termTab = page.locator('#window-tabs button').filter({ hasText: /Terminal/i }).first();
    if (await termTab.isVisible().catch(() => false)) {
      await termTab.click();
      const newTermBtn = page.locator('#window-stack [data-new-terminal]').first();
      if (await newTermBtn.waitFor({ state: 'visible', timeout: 3_000 }).then(() => true, () => false)) {
        await newTermBtn.click();
        openedNew = true;
      }
    }
  }
  if (!openedNew) {
    if (!(await page.locator('#sidebar').isVisible().catch(() => false))) {
      await page.locator('#dock-toggle').click().catch(() => {});
    }
    // The Terminal launcher opens a shared terminal in the Shared scope chosen above (the stack menu's "+ New" is tried first)
    await page.locator('#open-local-shell').click();
  }
  const id = await page
    .waitForFunction(
      ({ old, mustBeNew }) => {
        const els = [...document.querySelectorAll('.wm-window.shared[data-win-kind="terminal"]')];
        const fresh = els.find((el) => !old.includes((el as HTMLElement).dataset.winId));
        if (fresh) return (fresh as HTMLElement).dataset.winId;
        return mustBeNew ? false : ((els.at(-1) as HTMLElement | undefined)?.dataset.winId ?? false);
      },
      { old: prevIds, mustBeNew: openedNew },
      { timeout: 20_000 },
    )
    .then((h) => h.jsonValue() as Promise<string>);
  const win = page.locator(`.wm-window[data-win-id="${id}"]`);
  if (!(await win.isVisible().catch(() => false))) {
    await page.locator(`[data-win-id="${id}"]`).first().click({ force: true }).catch(() => {});
  }
  const openBtn = win.locator('button:has-text("Open")').first();
  if (await openBtn.isVisible().catch(() => false)) await openBtn.click().catch(() => {});
  await win.locator('.xterm:visible, .cterm-screen:visible').last().waitFor({ timeout: 20_000 });
  return { id, win };
}

async function readWindowScreenText(peer: WaterfallPeer, winId: string): Promise<string> {
  return peer.page.evaluate((id) => {
    const el = document.querySelector(`.wm-window[data-win-id="${id}"]`);
    if (!el) return '';
    const panes = [...el.querySelectorAll('.cterm-screen, .xterm-rows')].filter((n) => {
      const box = n.getBoundingClientRect();
      return box.width > 0 && box.height > 0;
    });
    const sourceNodes = panes.length ? panes : [...el.querySelectorAll('.cterm-screen, .xterm-rows')];
    return sourceNodes
      .map((n) => (n.textContent ?? '').replace(/\u00a0/gu, ' '))
      .join('\n')
      .trimEnd();
  }, winId);
}

async function waitForWindowText(
  peer: WaterfallPeer,
  winId: string,
  pattern: RegExp,
  {
    timeout = 30_000,
    fromOffset = 0,
    beforeText = '',
    afterNeedle = '',
    requirePromptAfter = false,
  }: {
    timeout?: number;
    fromOffset?: number;
    beforeText?: string;
    afterNeedle?: string;
    requirePromptAfter?: boolean;
  } = {},
): Promise<void> {
  const win = peer.page.locator(`.wm-window[data-win-id="${winId}"]`);
  await win.waitFor({ state: 'attached', timeout });
  await peer.page.waitForFunction(
    ({ id, source, flags, offset, prevText, needle, needPrompt }) => {
      const el = document.querySelector(`.wm-window[data-win-id="${id}"]`);
      if (!el) return false;
      const re = new RegExp(source, flags);
      // Inspect only visible terminal panes (avoids matching hidden shell behind a live job, or vice versa).
      const panes = [...el.querySelectorAll('.cterm-screen, .xterm-rows')].filter((n) => {
        const box = n.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      });
      const sourceNodes = panes.length ? panes : [...el.querySelectorAll('.cterm-screen, .xterm-rows')];
      const full = sourceNodes
        .map((n) => (n.textContent ?? '').replace(/\u00a0/gu, ' '))
        .join('\n')
        .trimEnd();
      let slice = full;
      if (needle) {
        const at = full.lastIndexOf(needle);
        if (at >= 0) slice = full.slice(at + needle.length);
        else if (prevText && full === prevText) return false;
      } else if (offset > 0 && offset < full.length) {
        slice = full.slice(offset);
      } else if (offset > 0 && prevText && full === prevText) {
        return false;
      }
      const match = re.exec(slice);
      if (!match) return false;
      if (!needPrompt) return true;
      const afterMatch = slice.slice(match.index + match[0].length).trimEnd();
      return /(?:shared|local):\/[^\n]*\$$/u.test(afterMatch) || /\$$/u.test(afterMatch);
    },
    { id: winId, source: pattern.source, flags: pattern.flags, offset: fromOffset, prevText: beforeText, needle: afterNeedle, needPrompt: requirePromptAfter },
    { timeout },
  );
}

async function measureAction(
  actor: WaterfallPeer,
  observers: WaterfallPeer[],
  fn: (t0: number) => Promise<ActionCallbackResult | void>,
  { budgetMs = targetMs } = {},
): Promise<ActionResult> {
  const beforeActor = await actor.capture();
  const beforeObs = await Promise.all(observers.map((o) => o.capture()));
  const t0 = performance.now();
  const out = (await fn(t0)) ?? {};
  const actorMs = out.actorMs ?? Math.round(performance.now() - t0);
  const afterActor = await actor.capture();
  const afterObs = await Promise.all(observers.map((o) => o.capture()));
  return {
    actorMs,
    peerMs: out.peerMs ?? {},
    budgetMs,
    pass: actorMs <= budgetMs,
    ...(out.note ? { note: out.note } : {}),
    ...(out.extra ? out.extra : {}),
    actor: diffCounters(beforeActor, afterActor),
    observers: Object.fromEntries(observers.map((o, i) => [o.label, diffCounters(beforeObs[i], afterObs[i])])),
  };
}

async function runTerminalLine(
  actor: WaterfallPeer,
  observers: WaterfallPeer[],
  winId: string,
  line: string,
  expectRegex: RegExp,
  { timeout = 35_000, waitPeers = true, budgetMs = targetMs, requirePromptAfter = false, checkFromEnd = true } = {},
): Promise<ActionResult> {
  const win = actor.page.locator(`.wm-window[data-win-id="${winId}"]`);
  await win.locator('.xterm:visible').last().click();
  await actor.page.keyboard.type(line);
  const actorBefore = checkFromEnd ? await readWindowScreenText(actor, winId) : '';
  const obsBefore = checkFromEnd ? await Promise.all(observers.map((o) => readWindowScreenText(o, winId))) : observers.map(() => '');
  // Prefix with `$ ` for shell commands so short commands like `ls` never match substrings in output (`tools`, `sales.csv`).
  const needle = checkFromEnd ? (requirePromptAfter ? `$ ${line.slice(0, 24)}` : line.length >= 6 ? line.slice(0, 24) : '') : '';
  return measureAction(
    actor,
    observers,
    async (t0) => {
      await actor.page.keyboard.press('Enter');
      await waitForWindowText(actor, winId, expectRegex, { timeout, fromOffset: actorBefore.length, beforeText: actorBefore, afterNeedle: needle, requirePromptAfter });
      const actorMs = Math.round(performance.now() - t0);
      const peerMs: Record<string, number> = {};
      if (waitPeers) {
        await Promise.all(
          observers.map(async (obs, idx) => {
            await waitForWindowText(obs, winId, expectRegex, { timeout, fromOffset: obsBefore[idx].length, beforeText: obsBefore[idx], afterNeedle: needle, requirePromptAfter: false });
            peerMs[obs.label] = Math.round(performance.now() - t0);
          }),
        );
      }
      return { actorMs, peerMs };
    },
    { budgetMs },
  );
}

const browser = await chromium.launch(
  isLocal ? fixtureBrowserOptions({ certificatePin: await localCertificatePin(Number(targetUrl.port || 443)), port: Number(targetUrl.port || 443) }) : {},
);
const peers: WaterfallPeer[] = [];
const report: WaterfallReport = {
  timestamp: new Date().toISOString(),
  config: { url: targetUrl.href, rttMs, downMbps: Number(values['down-mbps']), upMbps: Number(values['up-mbps']), peers: peerCount, targetMs },
  boot: [],
  actions: {},
  errors: [],
};

async function runStage(name: string, fn: () => Promise<ActionResult>): Promise<ActionResult> {
  try {
    const res = await fn();
    report.actions[name] = res;
    logStage(name, res);
    return res;
  } catch (err) {
    const res: ActionResult = { error: String((err as Error)?.message ?? err).split('\n')[0], pass: false };
    report.actions[name] = res;
    logStage(name, res);
    return res;
  }
}

/**
 * The page the peers meet on. A page that opens as a private VM (the public demo does) is not
 * shared by its address: its visitor makes a Shared VM from it, and the peers open that one.
 */
async function sharedPage(url: URL): Promise<URL> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(url.href, { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, null, { timeout: 90_000 });
    if (await page.evaluate(() => document.documentElement.dataset.osMode === 'shared')) return url;
    await page.locator('#welcome-close').click({ timeout: 3_000 }).catch(() => {});
    await page.locator('#sb-session').click();
    const share = page.locator('#session-share');
    if (await share.isVisible().catch(() => false)) await share.click();
    else await page.locator('#session-switch-vm').click();
    await page.locator('#shared-rooms-dialog').waitFor({ state: 'visible', timeout: 15_000 });
    const popup = context.waitForEvent('page', { timeout: 30_000 });
    await page.locator('#sr-launch').click();
    const vm = await popup;
    await page.locator('.sr-invite-result a', { hasText: 'Enter Shared VM' }).first().waitFor({ timeout: 120_000 });
    await vm.waitForFunction(() => performance.getEntriesByName('desktop.session-ready').length > 0, null, { timeout: 90_000 });
    const shared = new URL(vm.url());
    shared.hash = '';
    return shared;
  } finally {
    await context.close();
  }
}

try {
  // 1. Cold multi-browser arrival
  targetUrl = await sharedPage(targetUrl);
  report.config.url = targetUrl.href;
  for (let i = 0; i < peerCount; i++) {
    peers.push(await openInstrumentedPeer(browser, `peer${i + 1}`));
  }
  console.log(`\n=== Chronolog OS WAN Waterfall (${targetUrl.href} | RTT=${rttMs}ms | Peers=${peerCount} | Target<${targetMs}ms) ===`);
  const boots = await Promise.all(peers.map((p) => bootPeer(p)));
  report.boot = boots.map((b, i) => ({ label: peers[i].label, ...b }));
  for (const b of report.boot) {
    console.log(
      `[BOOT] ${b.label}: interactive=${b.interactiveMs}ms ready=${b.readyMs}ms | ` +
        `http=${b.counters.httpCount} (${Math.round(b.counters.httpBytes / 1024)}KiB) ` +
        `cas=${b.counters.byKind['cas:getContent']?.count ?? 0} ` +
        `rpcs=${b.counters.worker?.rpcCompleted ?? 0} fromW=${Math.round((b.counters.worker?.fromWorkerBytes ?? 0) / 1024)}KiB ` +
        `lt=${b.counters.worker?.longTaskMs ?? 0}ms`,
    );
  }

  const [peerA, peerB, ...restPeers] = peers;
  const observers = [peerB, ...restPeers];
  const tag = randomUUID().slice(0, 8);
  const probeFile = `/mnt/shared/.wan-probe-${tag}.txt`;
  const nanoFile = `/mnt/shared/.wan-nano-${tag}.txt`;

  let termId: string | null = null;
  if (want('cli') || want('termapps')) {
    const opened = await ensureSharedTerminal(peerA, { forceNew: true });
    termId = opened.id;
    await Promise.all(observers.map((obs) => obs.page.locator(`.wm-window[data-win-id="${termId}"]`).waitFor({ state: 'attached', timeout: 20_000 })));
  }

  // 2. Common CLIs in shared terminal (every CLI waits for fresh output + shell prompt so commands never overlap)
  if (want('cli') && termId) {
    const activeTermId = termId;
    await runStage('cli.ls_cold', () => runTerminalLine(peerA, observers, activeTermId, 'ls', /apps|sales\.csv|README|demo/u, { requirePromptAfter: true }));
    await runStage('cli.ll_and_help', () =>
      runTerminalLine(peerA, observers, activeTermId, 'll /mnt/shared && help', /Built-in commands|Available commands|sales\.csv|notes\.txt/iu, { requirePromptAfter: true }),
    );
    await runStage('cli.vfs_write_cat_mv', () =>
      runTerminalLine(
        peerA,
        observers,
        activeTermId,
        `echo wan-ok-${tag} > ${probeFile} && cat ${probeFile} && mv ${probeFile} ${probeFile}.2 && mv ${probeFile}.2 ${probeFile} && echo VFS_DONE_${tag}`,
        new RegExp(`VFS_DONE_${tag}`, 'u'),
        { requirePromptAfter: true },
      ),
    );
    await runStage('cli.ls_warm', () => runTerminalLine(peerA, observers, activeTermId, 'ls', /apps|sales\.csv|README|demo/u, { requirePromptAfter: true }));
    await runStage('cli.rg_search', () =>
      runTerminalLine(peerA, observers, activeTermId, `rg -n ok-${tag} ${probeFile}`, new RegExp(`1:wan-ok-${tag}`, 'u'), { requirePromptAfter: true }),
    );
    await runStage('cli.fd_find', () => runTerminalLine(peerA, observers, activeTermId, `fd -d 2 . /mnt/shared`, /apps|demo|README|wan-probe/u, { requirePromptAfter: true }));
    await runStage('cli.jq_parse', () => runTerminalLine(peerA, observers, activeTermId, `printf '{"a":21,"b":2}\\n' | jq '.a * .b'`, /42/u, { requirePromptAfter: true }));
    await runStage('cli.js_eval', () => runTerminalLine(peerA, observers, activeTermId, `js -e "console.log('js-' + 'ok-' + (6 * 7))"`, /js-ok-42/u, { requirePromptAfter: true }));
    await runStage('cli.python_oneshot', () =>
      runTerminalLine(peerA, observers, activeTermId, `python -c "print('py' + '-cli-' + str(sum(range(101))))"`, /py-cli-5050/u, { requirePromptAfter: false }),
    );
    await runStage('cli.wcc_compile', () =>
      runTerminalLine(peerA, observers, activeTermId, `wcc --help && echo WCC_OK_${tag}`, new RegExp(`WCC_OK_${tag}`, 'u'), { requirePromptAfter: true }),
    );
    await runStage('cli.wasm_tools', () =>
      runTerminalLine(peerA, observers, activeTermId, `wasm-tools --version && echo WASMTOOLS_OK_${tag}`, new RegExp(`WASMTOOLS_OK_${tag}`, 'u'), { requirePromptAfter: true }),
    );
    await runStage('cli.tree_sitter', () =>
      runTerminalLine(peerA, observers, activeTermId, `tree-sitter --version && echo TS_OK_${tag}`, new RegExp(`TS_OK_${tag}`, 'u'), { requirePromptAfter: true }),
    );
    await runStage('cli.git_workflow', () =>
      runTerminalLine(
        peerA,
        observers,
        activeTermId,
        `mkdir -p /tmp/g-${tag} && cd /tmp/g-${tag} && git init && git status && cd /mnt/shared && echo GIT_OK_${tag}`,
        new RegExp(`GIT_OK_${tag}`, 'u'),
        { requirePromptAfter: true },
      ),
    );
    await runStage('cli.nixpkgs_lua_sed', () =>
      runTerminalLine(peerA, observers, activeTermId, `echo hello-world | sed 's/world/wasm/' && lua -e 'print("lua-ok-" .. (6*7))'`, /lua-ok-42/u, { requirePromptAfter: true }),
    );
    await runStage('cli.unknown_cmd_friendly', () =>
      runTerminalLine(peerA, observers, activeTermId, `vim notes.txt`, /nano|File Explorer|not installed|help/iu, { requirePromptAfter: true }),
    );
  }

  // 3. Interactive Terminal Apps (Python REPL, Nano, SQLite3, bc)
  if (want('termapps') && termId) {
    const activeTermId = termId;
    // 3a. Python REPL (multi-peer interdependent lines + resize)
    const pyLaunch = await runStage('termapp.python_launch', () =>
      runTerminalLine(peerA, observers, activeTermId, 'python', />>>(?:\s|$)/u, { timeout: 45_000, checkFromEnd: false }),
    );
    if (!pyLaunch.error) {
      await runStage('termapp.python_expr_peerA', () => runTerminalLine(peerA, observers, activeTermId, 'x = 12345; x * 2', /24690/u));
      await peerB.page.setViewportSize({ width: 1120, height: 780 });
      await peerB.page.waitForTimeout(200);
      await runStage('termapp.python_resize_expr_peerB', async () => {
        const r = await runTerminalLine(peerB, [peerA, ...restPeers], activeTermId, 'x + 7', /12352/u);
        const refused = await peerB.page
          .locator(`.wm-window[data-win-id="${activeTermId}"]`)
          .innerText()
          .then((t) => /Input refused/u.test(t))
          .catch(() => false);
        r.note = refused ? 'STALE_DRAFT_REFUSED' : '0 refusals';
        return r;
      });
      await runStage('termapp.python_warm_expr', () => runTerminalLine(peerA, observers, activeTermId, 'sum(range(1000))', /499500/u));
      await runStage('termapp.python_exit', () =>
        measureAction(peerA, observers, async (t0) => {
          const win = peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
          await win.locator('.xterm:visible').last().click();
          await peerA.page.keyboard.type('exit()');
          await peerA.page.keyboard.press('Enter');
          await win.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
          const actorMs = Math.round(performance.now() - t0);
          const peerMs: Record<string, number> = {};
          await Promise.all(
            observers.map(async (obs) => {
              await obs.page.locator(`.wm-window[data-win-id="${activeTermId}"] .shell-quickbar`, { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
              peerMs[obs.label] = Math.round(performance.now() - t0);
            }),
          );
          return { actorMs, peerMs };
        }),
      );
    }

    // 3b. GNU Nano (open + type + exit without save)
    const nanoOpen = await runStage('termapp.nano_open', () =>
      runTerminalLine(peerA, observers, activeTermId, `nano ${nanoFile}`, /GNU nano/u, { timeout: 30_000, checkFromEnd: false }),
    );
    if (!nanoOpen.error) {
      await runStage('termapp.nano_type', () =>
        measureAction(peerA, observers, async (t0) => {
          const win = peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
          await win.locator('.xterm:visible').last().click();
          await peerA.page.keyboard.type(`nano-marker-${tag}`);
          await waitForWindowText(peerA, activeTermId, new RegExp(`nano-marker-${tag}`, 'u'), { timeout: 20_000 });
          const actorMs = Math.round(performance.now() - t0);
          const peerMs: Record<string, number> = {};
          await Promise.all(
            observers.map(async (obs) => {
              await waitForWindowText(obs, activeTermId, new RegExp(`nano-marker-${tag}`, 'u'), { timeout: 20_000 });
              peerMs[obs.label] = Math.round(performance.now() - t0);
            }),
          );
          return { actorMs, peerMs };
        }),
      );
      await runStage('termapp.nano_exit', () =>
        measureAction(peerA, observers, async (t0) => {
          const win = peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
          await win.locator('.xterm:visible').last().click();
          await peerA.page.keyboard.press('Control+x');
          const noBtn = win.locator('.nano-exit button').filter({ hasText: /N · No|Discard/i }).first();
          if (await noBtn.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)) {
            await noBtn.click();
          } else {
            await peerA.page.keyboard.press('n');
          }
          await win.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 20_000 });
          await peerA.page.waitForTimeout(250);
          return { actorMs: Math.round(performance.now() - t0), peerMs: {} };
        }),
      );
    }

    // 3c. Interactive sqlite3 (launch + CREATE/INSERT/SELECT CRUD + exit)
    const sqlLaunch = await runStage('termapp.sqlite3_launch', () =>
      runTerminalLine(peerA, observers, activeTermId, 'sqlite3 :memory:', /sqlite>/u, { timeout: 25_000, checkFromEnd: false }),
    );
    if (!sqlLaunch.error) {
      await runStage('termapp.sqlite3_crud', () =>
        runTerminalLine(peerA, observers, activeTermId, 'CREATE TABLE t(x INT); INSERT INTO t VALUES (1000),(337); SELECT SUM(x) FROM t;', /1337/u),
      );
      await runStage('termapp.sqlite3_exit', () =>
        measureAction(peerA, [], async (t0) => {
          const win = peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
          await win.locator('.xterm:visible').last().click();
          await peerA.page.keyboard.type('.quit');
          await peerA.page.keyboard.press('Enter');
          await win.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
          return { actorMs: Math.round(performance.now() - t0), peerMs: {} };
        }),
      );
    }

    // 3d. Interactive bc
    const bcLaunch = await runStage('termapp.bc_launch', () =>
      runTerminalLine(peerA, observers, activeTermId, 'bc', /Free Software Foundation|warranty|Copyright/iu, { timeout: 25_000, checkFromEnd: false }),
    );
    if (!bcLaunch.error) {
      await runStage('termapp.bc_eval', () => runTerminalLine(peerA, observers, activeTermId, '2^10', /1024/u));
      await runStage('termapp.bc_exit', () =>
        measureAction(peerA, [], async (t0) => {
          const win = peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
          await win.locator('.xterm:visible').last().click();
          await peerA.page.keyboard.type('quit');
          await peerA.page.keyboard.press('Enter');
          await win.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
          return { actorMs: Math.round(performance.now() - t0), peerMs: {} };
        }),
      );
    }

    // 3e. Pi Agent TUI window (only when enabled for this visitor)
    const piDisabled = await peerA.page.locator('#open-pi').isDisabled().catch(() => true);
    if (!piDisabled) {
      await runStage('termapp.pi_open', () =>
        measureAction(
          peerA,
          [],
          async (t0) => {
            await clickDockButton(peerA, '#open-pi');
            const piWin = peerA.page.locator('.wm-window').filter({ hasText: /Pi/i }).last();
            await piWin.waitFor({ state: 'visible', timeout: 25_000 });
            await piWin.locator('.xterm, canvas, textarea, input').first().waitFor({ state: 'visible', timeout: 25_000 });
            const actorMs = Math.round(performance.now() - t0);
            await piWin.locator('.wm-close, button[aria-label="Close"]').first().click().catch(() => {});
            return { actorMs };
          },
          { budgetMs: 6000 },
        ),
      );
    }
  }

  // 4. Notebook App (open + run 2 Python cells + peer visibility)
  if (want('notebook')) {
    let nbId: string | null = null;
    await runStage('app.notebook_open', () =>
      measureAction(peerA, observers, async (t0) => {
        const prev = await peerA.page
          .locator('.wm-window.shared[data-app-name="notebook"]')
          .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.winId));
        await clickDockButton(peerA, '#open-notebook');
        const foundId = await peerA.page
          .waitForFunction(
            (old) => {
              const els = [...document.querySelectorAll('.wm-window.shared[data-app-name="notebook"]')];
              const fresh = els.find((e) => !old.includes((e as HTMLElement).dataset.winId)) ?? els.at(-1);
              return (fresh as HTMLElement | undefined)?.dataset.winId ?? false;
            },
            prev,
            { timeout: 20_000 },
          )
          .then((h) => h.jsonValue() as Promise<string>);
        nbId = foundId;
        const winA = peerA.page.locator(`.wm-window[data-win-id="${foundId}"]`);
        const frameA = winA.frameLocator('iframe').first();
        await frameA.locator('button[data-act="run"]').first().waitFor({ state: 'visible', timeout: 20_000 });
        const actorMs = Math.round(performance.now() - t0);
        const peerMs: Record<string, number> = {};
        const winB = peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`);
        await winB.waitFor({ state: 'attached', timeout: 15_000 });
        const hasOpenGate = await winB.locator('button:has-text("Open")').isVisible().catch(() => false);
        peerMs[peerB.label] = Math.round(performance.now() - t0);
        return { actorMs, peerMs, note: `openGateOnPeer=${hasOpenGate}` };
      }),
    );
    if (nbId) {
      const activeNbId = nbId;
      const runNbCell = async (code: string, expectText: string) =>
        measureAction(peerA, observers, async (t0) => {
          const winA = peerA.page.locator(`.wm-window[data-win-id="${activeNbId}"]`);
          const frameA = winA.frameLocator('iframe').first();
          await frameA.locator('button[data-act="add-code"]').first().click();
          const editor = frameA.locator('textarea, .cm-content, [contenteditable="true"]').last();
          await editor.waitFor({ state: 'visible', timeout: 15_000 });
          await editor.click();
          await peerA.page.keyboard.press('Control+a');
          await peerA.page.keyboard.type(code);
          await frameA.locator('button[data-act="run"]').first().click();
          await frameA.locator(`text=${expectText}`).first().waitFor({ timeout: 35_000 });
          const actorMs = Math.round(performance.now() - t0);
          const peerMs: Record<string, number> = {};
          const winB = peerB.page.locator(`.wm-window[data-win-id="${activeNbId}"]`);
          const frameB = winB.frameLocator('iframe').first();
          await frameB.locator(`text=${expectText}`).first().waitFor({ timeout: 25_000 });
          peerMs[peerB.label] = Math.round(performance.now() - t0);
          return { actorMs, peerMs };
        });
      await runStage('app.notebook_cell1_cold', () => runNbCell(`print("nb-a-${tag}", 100 + 234)`, `nb-a-${tag} 334`));
      await runStage('app.notebook_cell2_warm', () => runNbCell(`print("nb-b-${tag}", 334 * 2)`, `nb-b-${tag} 668`));
    }
  }

  // 5. Game of Life (open + draw/step + live multi-browser Hz & background RPC rate)
  if (want('life')) {
    let lifeId: string | null = null;
    await runStage('app.life_open', () =>
      measureAction(peerA, observers, async (t0) => {
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="life"]').first();
        if ((await winA.count()) === 0) {
          await clickDockButton(peerA, '#open-life');
          await winA.waitFor({ state: 'attached', timeout: 20_000 });
        }
        const foundId = await winA.getAttribute('data-win-id');
        lifeId = foundId;
        await winA.locator('canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
        const actorMs = Math.round(performance.now() - t0);
        const winB = peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`);
        await winB.locator('canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
        const peerMs: Record<string, number> = { [peerB.label]: Math.round(performance.now() - t0) };
        const openGate = await winB.locator('button:has-text("Open")').isVisible().catch(() => false);
        const lobbyHidden = await winA.evaluate((el) => (el.querySelector('.sim-people') as HTMLElement | null)?.hidden ?? true).catch(() => null);
        return { actorMs, peerMs, note: `lobbyHidden=${lobbyHidden} openGateOnPeer=${openGate}` };
      }),
    );
    if (lifeId) {
      const activeLifeId = lifeId;
      await runStage('app.life_draw_and_stream', () =>
        measureAction(peerA, observers, async (t0) => {
          const winA = peerA.page.locator(`.wm-window[data-win-id="${activeLifeId}"]`);
          const winB = peerB.page.locator(`.wm-window[data-win-id="${activeLifeId}"]`);
          // Click Soup / Play if available and draw a stroke on canvas
          const soup = winA.locator('button').filter({ hasText: /Soup|Random/i }).first();
          if (await soup.isVisible().catch(() => false)) await soup.click().catch(() => {});
          const play = winA.locator('button').filter({ hasText: /^Play$|^Resume$/i }).first();
          if (await play.isVisible().catch(() => false)) await play.click().catch(() => {});
          const canvas = winA.locator('canvas').first();
          const box = await canvas.boundingBox();
          if (box) {
            await peerA.page.mouse.move(box.x + box.width * 0.4, box.y + box.height * 0.4);
            await peerA.page.mouse.down();
            await peerA.page.mouse.move(box.x + box.width * 0.6, box.y + box.height * 0.6, { steps: 5 });
            await peerA.page.mouse.up();
          }
          const actorMs = Math.round(performance.now() - t0);
          const readGen = async (loc: typeof winB): Promise<number | null> => {
            const txt = await loc.innerText().catch(() => '');
            const m = /(?:Generation|Gen|Tick)\s*[:#]?\s*(\d+)/iu.exec(txt);
            return m ? Number(m[1]) : null;
          };
          const bgBefore = await peerB.capture();
          const g1 = await readGen(winB);
          await peerB.page.waitForTimeout(3000);
          const g2 = await readGen(winB);
          const bgAfter = await peerB.capture();
          const bg = diffCounters(bgBefore, bgAfter);
          const hz = g1 != null && g2 != null ? Math.round(((g2 - g1) / 3) * 10) / 10 : null;
          const rps = Math.round((bg.rpcCount / 3) * 10) / 10;
          const kibs = Math.round((bg.fromWorkerBytes / 1024 / 3) * 10) / 10;
          return {
            actorMs,
            peerMs: {},
            note: `peerHz=${hz} (${g1}->${g2}) bgRpcs/s=${rps} bgFromW=${kibs}KiB/s`,
            extra: { peerHz: hz, peerBgRpcsPerSec: rps, peerFromWorkerKiBPerSec: kibs, peerBg: bg },
          };
        }),
      );
    }
  }

  // 6. Files Explorer (open + preview file)
  if (want('files')) {
    await runStage('app.files_open', () =>
      measureAction(peerA, [], async (t0) => {
        await clickDockButton(peerA, '#open-files');
        const win = peerA.page.locator('.wm-window[data-win-id="local-files"]');
        await win.waitFor({ state: 'visible', timeout: 15_000 });
        await win.locator('button, li, tr').filter({ hasText: /sales\.csv|apps|README|shared/i }).first().waitFor({ timeout: 15_000 });
        return { actorMs: Math.round(performance.now() - t0) };
      }),
    );
    await runStage('app.files_open_file', () =>
      measureAction(peerA, [], async (t0) => {
        const win = peerA.page.locator('.wm-window[data-win-id="local-files"]');
        const fileRow = win.locator('.fe-node').filter({ hasText: /sales\.csv|README|\.(?:txt|md|py|json|js|mjs)$/i }).first();
        if (!(await fileRow.isVisible().catch(() => false))) {
          const sharedDir = win.locator('.fe-node[data-fe-path="/shared"]').first();
          if (await sharedDir.isVisible().catch(() => false)) await sharedDir.click();
        }
        await fileRow.waitFor({ state: 'visible', timeout: 10_000 });
        await fileRow.click();
        await win.locator('.cm-editor, textarea, pre, code, .fe-editor, .fe-preview').first().waitFor({ state: 'visible', timeout: 15_000 });
        return { actorMs: Math.round(performance.now() - t0) };
      }),
    );
  }

  // 7. Process Manager (open + live table populated)
  if (want('procs')) {
    await runStage('app.procs_open', () =>
      measureAction(peerA, [], async (t0) => {
        await clickDockButton(peerA, '#open-procs');
        const win = peerA.page.locator('.wm-window[data-win-id="local-procs"]');
        await win.locator('table.proc-table tbody tr').first().waitFor({ state: 'visible', timeout: 15_000 });
        const rows = await win.locator('table.proc-table tbody tr').count();
        return { actorMs: Math.round(performance.now() - t0), note: `rows=${rows}` };
      }),
    );
  }

  // 7b. Live Preview (open /shared/app + verify rendered app + interactive click)
  if (want('preview')) {
    await runStage('app.live_preview_open', () =>
      measureAction(peerA, [], async (t0) => {
        await clickDockButton(peerA, '#open-preview');
        const win = peerA.page.locator('.wm-window[data-win-id="local-preview"]');
        await win.waitFor({ state: 'visible', timeout: 15_000 });
        const frame = win.frameLocator('iframe').first();
        await frame.locator('#inc, h2').first().waitFor({ state: 'visible', timeout: 15_000 });
        const heading = await frame.locator('h2').first().innerText().catch(() => '');
        return { actorMs: Math.round(performance.now() - t0), note: heading.slice(0, 40) };
      }),
    );
    await runStage('app.live_preview_interact', () =>
      measureAction(peerA, [], async (t0) => {
        const win = peerA.page.locator('.wm-window[data-win-id="local-preview"]');
        const frame = win.frameLocator('iframe').first();
        const btn = frame.locator('#inc').first();
        await btn.click();
        await frame.locator('#inc:has-text("Clicks: 1")').waitFor({ timeout: 5_000 });
        return { actorMs: Math.round(performance.now() - t0) };
      }),
    );
  }

  // 7c. Room Chat (drawer open + state check)
  if (want('chat')) {
    await runStage('app.room_chat_open', () =>
      measureAction(peerA, [], async (t0) => {
        await clickDockButton(peerA, '#open-room-chat');
        const chatPanel = peerA.page
          .locator('.modal.modal-chat, tendril-chat, [data-tendril-chat], .tendril-chat, [aria-label*="Room Chat" i], [role="dialog"]:has-text("Room Chat")')
          .first();
        await chatPanel.waitFor({ state: 'visible', timeout: 10_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerA.page.keyboard.press('Escape').catch(() => {});
        await peerA.page.locator('#open-room-chat').click({ force: true }).catch(() => {});
        return { actorMs };
      }),
    );
  }

  // 8. Puzzles Picker + Diverse Puzzles (Fifteen, Net, Mines, Flood, Flip, Solo, Untangle)
  if (want('puzzles')) {
    await runStage('app.puzzles_picker', () =>
      measureAction(peerA, [], async (t0) => {
        await clickDockButton(peerA, '#open-puzzles');
        // By its search box: an open puzzle's window has the puzzle's name too
        const picker = peerA.page.locator('.wm-window').filter({ has: peerA.page.getByPlaceholder('Find a puzzle') }).last();
        await picker.waitFor({ state: 'visible', timeout: 15_000 });
        const count = await picker.locator('button').filter({ hasText: /Fifteen|Net|Mines|Solo|Flood|Flip|Untangle/i }).count();
        return { actorMs: Math.round(performance.now() - t0), note: `visiblePuzzles>=${count}` };
      }),
    );

    const runPuzzle = async (slug: string, label: string, { pressKeys = [] as string[], clickCanvas = false } = {}) => {
      let winId: string | null = null;
      await runStage(`app.puzzle_${slug}_open`, () =>
        measureAction(
          peerA,
          observers,
          async (t0) => {
            const picker = peerA.page.locator('.wm-window').filter({ has: peerA.page.getByPlaceholder('Find a puzzle') }).last();
            if (!(await picker.isVisible().catch(() => false))) {
              await clickDockButton(peerA, '#open-puzzles');
            }
            // A card is one button: its name, then what the puzzle is
            const btn = picker.locator('button').filter({ has: peerA.page.getByText(label, { exact: true }) }).first();
            await btn.waitFor({ state: 'visible', timeout: 10_000 });
            await btn.click();
            const appAttr = slug === 'fifteen' ? 'fifteen' : `puzzle-${slug}`;
            const winA = peerA.page.locator(`.wm-window.shared[data-app-name="${appAttr}"]`).last();
            await winA.waitFor({ state: 'attached', timeout: 25_000 });
            const foundId = await winA.getAttribute('data-win-id');
            winId = foundId;
            await winA.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 25_000 });
            const actorMs = Math.round(performance.now() - t0);
            const winB = peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`);
            await winB.waitFor({ state: 'attached', timeout: 15_000 });
            const peerMs: Record<string, number> = { [peerB.label]: Math.round(performance.now() - t0) };
            return { actorMs, peerMs };
          },
          { budgetMs: 4000 },
        ),
      );
      if (winId && (pressKeys.length || clickCanvas)) {
        const activeWinId = winId;
        await runStage(`app.puzzle_${slug}_move`, () =>
          measureAction(peerA, [], async (t0) => {
            const winA = peerA.page.locator(`.wm-window[data-win-id="${activeWinId}"]`);
            const canvas = winA.frameLocator('iframe').first().locator('canvas').first();
            const box = await canvas.boundingBox();
            if (box) await peerA.page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
            else await canvas.click();
            for (const k of pressKeys) await peerA.page.keyboard.press(k);
            await peerA.page.waitForTimeout(200);
            return { actorMs: Math.round(performance.now() - t0) };
          }),
        );
      }
      if (winId) {
        await peerA.page
          .locator(`.wm-window[data-win-id="${winId}"] [data-action="close"]`)
          .first()
          .click()
          .catch(() => {});
      }
    };

    await runPuzzle('fifteen', 'Fifteen', { pressKeys: ['ArrowUp', 'ArrowLeft'] });
    await runPuzzle('net', 'Net', { clickCanvas: true });
    await runPuzzle('mines', 'Mines', { clickCanvas: true });
    await runPuzzle('flood', 'Flood', { clickCanvas: true });
    await runPuzzle('flip', 'Flip', { clickCanvas: true });
    await runPuzzle('solo', 'Solo', { clickCanvas: true });
    await runPuzzle('untangle', 'Untangle', { clickCanvas: true });
  }

  // 11b. Workspace Chrome (Welcome reopen, Command Palette, Remix Workspace)
  if (want('workspace')) {
    await runStage('app.welcome_reopen', () =>
      measureAction(peerA, [], async (t0) => {
        await peerA.page.locator('#open-tour').click();
        await peerA.page.locator('#welcome').waitFor({ state: 'visible', timeout: 10_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerA.page
          .locator('#welcome .wm-close, #welcome button[data-close-welcome], #welcome button:has-text("Open Desktop"), #welcome button:has-text("Enter Desktop")')
          .first()
          .click()
          .catch(() => {});
        return { actorMs };
      }),
    );
    await runStage('app.command_palette', () =>
      measureAction(peerA, [], async (t0) => {
        await peerA.page.locator('#open-palette').click();
        const input = peerA.page.locator('#palette-input, .palette input, [role="combobox"]').first();
        await input.waitFor({ state: 'visible', timeout: 10_000 });
        await input.fill('Chess');
        const actorMs = Math.round(performance.now() - t0);
        await peerA.page.keyboard.press('Escape');
        return { actorMs };
      }),
    );
    await runStage('app.remix_workspace', () =>
      measureAction(peerA, [], async (t0) => {
        await clickDockButton(peerA, '#open-forks');
        const win = peerA.page.locator('.wm-window[data-win-id="local-forks-gallery"]');
        await win.waitFor({ state: 'visible', timeout: 10_000 });
        const actorMs = Math.round(performance.now() - t0);
        await win.locator('.wm-close, button[aria-label="Close"]').first().click().catch(() => {});
        return { actorMs };
      }),
    );
  }

  // 9. Chess (open + take seat + move)
  if (want('chess')) {
    let chessId: string | null = null;
    await runStage('app.chess_open', () =>
      measureAction(
        peerA,
        observers,
        async (t0) => {
          await clickDockButton(peerA, '#open-chess');
          const winA = peerA.page.locator('.wm-window.shared[data-app-name="chess"]').last();
          await winA.waitFor({ state: 'attached', timeout: 25_000 });
          chessId = await winA.getAttribute('data-win-id');
          await winA.locator('iframe').first().waitFor({ state: 'visible', timeout: 25_000 });
          await winA.frameLocator('iframe').first().locator('canvas, svg, table, button, .board, [data-square], #board').first().waitFor({ state: 'attached', timeout: 25_000 });
          return { actorMs: Math.round(performance.now() - t0) };
        },
        { budgetMs: 4000 },
      ),
    );
    if (chessId) {
      const activeChessId = chessId;
      await runStage('app.chess_take_seat', () =>
        measureAction(peerA, observers, async (t0) => {
          const winA = peerA.page.locator(`.wm-window[data-win-id="${activeChessId}"]`);
          const whiteBtn = winA.locator('button').filter({ hasText: /White|Sit|Join/i }).first();
          if (await whiteBtn.isVisible().catch(() => false)) await whiteBtn.click();
          await peerA.page.waitForTimeout(300);
          return { actorMs: Math.round(performance.now() - t0) };
        }),
      );
    }
  }

  // 10. NetHack (cold external bundle open + 1 move turn)
  if (want('nethack')) {
    let nhId: string | null = null;
    await runStage('app.nethack_open', () =>
      measureAction(
        peerA,
        [],
        async (t0) => {
          await clickDockButton(peerA, '#open-nethack');
          const winA = peerA.page.locator('.wm-window.shared[data-app-name="nethack"]').last();
          await winA.waitFor({ state: 'attached', timeout: 30_000 });
          nhId = await winA.getAttribute('data-win-id');
          await winA.locator('iframe').first().waitFor({ state: 'visible', timeout: 30_000 });
          // The game's first screen: it is all text, in elements of its own
          await winA.frameLocator('iframe').first().getByText(/NetHack, Copyright/u).first().waitFor({ state: 'attached', timeout: 30_000 });
          return { actorMs: Math.round(performance.now() - t0) };
        },
        { budgetMs: 6000 },
      ),
    );
    if (nhId) {
      const activeNhId = nhId;
      await runStage('app.nethack_turn', () =>
        measureAction(peerA, [], async (t0) => {
          const winA = peerA.page.locator(`.wm-window[data-win-id="${activeNhId}"]`);
          await winA.locator('iframe').first().click();
          await peerA.page.keyboard.press('l');
          await peerA.page.waitForTimeout(250);
          return { actorMs: Math.round(performance.now() - t0) };
        }),
      );
    }
  }

  // 11. Freedoom (its process starts and shows its first picture)
  if (want('freedoom')) {
    await runStage('app.freedoom_open', () =>
      measureAction(
        peerA,
        [],
        async (t0) => {
          await clickDockButton(peerA, '#open-freedoom');
          const winA = peerA.page.locator('.wm-window.shared[data-app-name="freedoom"]').last();
          await winA.waitFor({ state: 'attached', timeout: 35_000 });
          await winA.locator('canvas').first().waitFor({ state: 'visible', timeout: 35_000 });
          return { actorMs: Math.round(performance.now() - t0) };
        },
        { budgetMs: 10_000 },
      ),
    );
  }

  // 12. Busy-room cleanup in shared terminal from Peer B
  if (want('cli') && termId) {
    const activeTermId = termId;
    await runStage('cli.busy_room_cleanup', () =>
      runTerminalLine(peerB, [peerA, ...restPeers], activeTermId, `rm -f ${probeFile} ${nanoFile} && echo cleaned-${tag}`, new RegExp(`cleaned-${tag}`, 'u')),
    );
  }

  for (const p of peers) {
    for (const err of p.net.pageErrors) report.errors.push({ peer: p.label, error: err });
  }

  // Scorecard summary
  const entries = Object.entries(report.actions);
  const passed = entries.filter(([, v]) => v.pass).length;
  const over = entries.filter(([, v]) => !v.pass && !v.error);
  const failed = entries.filter(([, v]) => v.error);
  console.log(`\n=== SCORECARD: ${passed}/${entries.length} within budget | ${over.length} OVER budget | ${failed.length} FAILED | ${report.errors.length} pageErrors ===`);
  if (over.length) {
    console.log('Over budget:');
    for (const [k, v] of over.sort((a, b) => (b[1].actorMs ?? 0) - (a[1].actorMs ?? 0))) {
      console.log(`  - ${k}: ${v.actorMs}ms (target <= ${v.budgetMs}ms)`);
    }
  }
  if (report.errors.length) {
    console.log('Page errors:', JSON.stringify(report.errors.slice(0, 5)));
  }

  if (values.out) {
    await writeFile(values.out, JSON.stringify(report, null, 2));
    console.log(`Saved waterfall report to ${values.out}`);
  }
  // A failed stage, an action over its budget or a page error is a failed run: the scorecard is printed and the report saved first.
  if (over.length || failed.length || report.errors.length) {
    console.error(`WAN waterfall failed: ${over.length} over budget, ${failed.length} failed, ${report.errors.length} page errors`);
    process.exitCode = 1;
  }
} finally {
  await Promise.all(peers.map((p) => p.context.close().catch(() => {})));
  await browser.close().catch(() => {});
}
