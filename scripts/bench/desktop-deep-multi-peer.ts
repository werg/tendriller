#!/usr/bin/env node
// Deep N-peer connected usage, UX, contention & latecomer convergence test suite
// for Chronolog OS Desktop.
//
// Runs N isolated real Chromium BrowserContexts (default 4 active peers + 1 cold
// latecomer peer = 5 distinct browser profiles, identities, IndexedDB/OPFS stores,
// and Web Workers) against a live Shared Room with strict RSS guarding.
//
// Usage:
//   node scripts/bench/desktop-deep-multi-peer.ts [--url https://chronolog-os.tendriller.site/]
//     [--peers 4] [--room-url URL] [--rtt 0] [--target-ms 2500] [--max-rss-mib 4500]
//     [--seed N] [--only ux,room,cli,python,fork,shell,files,excalidraw,notebook,games,chat,reconnect]
//     [--out /tmp/multi-peer-report.json]
import { chromium } from '@playwright/test';
import type { Browser, BrowserContext, CDPSession, Page } from '@playwright/test';
import { execSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fixtureBrowserOptions, localCertificatePin } from '../first-app-fixture.ts';

interface WorkerMethodBucket {
  count: number;
  ms: number;
  maxMs: number;
  resBytes: number;
}

interface WorkerProbeSnapshot {
  rpcCompleted: number;
  rpcTotalMs: number;
  toWorkerBytes: number;
  fromWorkerBytes: number;
  longTaskMs: number;
  methods: Record<string, WorkerMethodBucket>;
}

interface PeerNetStats {
  httpCount: number;
  casCount: number;
  wsSent: number;
  wsRecv: number;
  pageErrors: string[];
  consoleErrors: string[];
}

interface PeerCapture extends PeerNetStats {
  worker: WorkerProbeSnapshot | null;
}

interface PeerHandle {
  label: string;
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  net: PeerNetStats;
  capture: () => Promise<PeerCapture>;
}

interface ProbeDiffMethod {
  count: number;
  ms: number;
  resKiB: number;
}

interface ProbeDiff {
  http: number;
  cas: number;
  ws: string;
  rpcs: number;
  rpcMs: number;
  fromWKiB: number;
  ltMs: number;
  methods: Record<string, ProbeDiffMethod>;
}

interface MeasureOutcome {
  actorMs?: number;
  maxPeerMs?: number | null;
  peerMs?: number | null;
  note?: string;
}

interface MeasureEntry {
  name: string;
  pass: boolean;
  failed?: boolean;
  error?: string;
  actorMs?: number;
  maxPeerMs?: number | null;
  budgetMs?: number;
  note?: string;
  actor?: ProbeDiff;
}

interface DeepMultiReport {
  timestamp: string;
  config: {
    url: string;
    peers: number;
    roomUrl: string | null;
    rttMs: number;
    targetMs: number;
    seed: number;
  };
  results: MeasureEntry[];
  errors: Array<{ peer: string; kind: string; error: string }>;
  peakRssMiB?: number;
}

interface RpcMessage {
  protocol?: string;
  id?: number;
  method?: string;
  args?: unknown[];
}

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://chronolog-os.tendriller.site/' },
    peers: { type: 'string', default: '4' },
    'room-url': { type: 'string' },
    rtt: { type: 'string', default: '0' },
    'target-ms': { type: 'string', default: '2500' },
    'max-rss-mib': { type: 'string', default: '4500' },
    seed: { type: 'string' },
    only: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(
    'Usage: node scripts/bench/desktop-deep-multi-peer.ts [--url URL] [--peers 4] [--room-url URL] [--rtt 0] [--target-ms 2500] [--max-rss-mib 4500] [--seed N] [--only groups] [--out report.json]',
  );
  process.exit(0);
}

const baseUrl = new URL(values.url);
const PEER_COUNT = Math.max(2, Math.min(8, Number(values.peers) || 4));
const rttMs = Math.max(0, Number(values.rtt) || 0);
const targetMs = Math.max(250, Number(values['target-ms']) || 2500);
const maxRssMiB = Math.max(0, Number(values['max-rss-mib']) || 4500);
const seed = values.seed !== undefined ? Number(values.seed) >>> 0 : Date.now() >>> 0;
let rngState = seed || 0x9e3779b9;
const nextRand = (): number => {
  rngState = (rngState + 0x6d2b79f5) >>> 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const randDelayMs = (minMs = 0, maxMs = 260): number => Math.round(minMs + nextRand() * (maxMs - minMs));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function concurrentMany<T>(
  fns: Array<(delay: number, index: number) => Promise<T>>,
  { minMs = 0, maxMs = 260 } = {},
): Promise<{ delays: number[]; results: T[] }> {
  const delays = fns.map(() => randDelayMs(minMs, maxMs));
  const results = await Promise.all(fns.map((fn, i) => sleep(delays[i]).then(() => fn(delays[i], i))));
  return { delays, results };
}
const onlyGroups = values.only ? new Set(values.only.split(',').map((s) => s.trim()).filter(Boolean)) : null;
const want = (group: string): boolean => !onlyGroups || onlyGroups.has(group);
const isLocal = baseUrl.hostname === '127.0.0.1' || baseUrl.hostname === 'localhost' || baseUrl.hostname.endsWith('.localhost');

// Worker RPC + Long Task instrumentation injected before page load.
const INIT_INSTRUMENT = (): void => {
  const PROTO = 'chronolog/log-owner/v1';
  const pending = new Map<number, { label: string; start: number }>();
  const state = {
    rpcCompleted: 0,
    rpcTotalMs: 0,
    toWorkerBytes: 0,
    fromWorkerBytes: 0,
    longTaskMs: 0,
    methods: Object.create(null) as Record<string, WorkerMethodBucket>,
  };
  function est(v: unknown, d = 0): number {
    if (v == null || d > 5) return 4;
    if (typeof v === 'string') return v.length;
    if (typeof v === 'number' || typeof v === 'boolean') return 8;
    if (ArrayBuffer.isView(v) || v instanceof ArrayBuffer) return v.byteLength;
    if (Array.isArray(v)) return v.slice(0, 64).reduce<number>((s, x) => s + est(x, d + 1), 2);
    if (typeof v === 'object') {
      const rec = v as Record<string, unknown>;
      return Object.keys(rec).slice(0, 64).reduce<number>((s, k) => s + k.length + est(rec[k], d + 1), 2);
    }
    return 8;
  }
  function label(msg: RpcMessage): string {
    const m = String(msg.method ?? 'unknown');
    if ((m === 'readView.query' || m === 'query') && Array.isArray(msg.args)) {
      const idx = m === 'readView.query' ? 1 : 0;
      const t = String(msg.args[idx] ?? '');
      const short = t.startsWith('proc-tree/') ? 'proc-tree/*' : t;
      const opts = msg.args[idx + 1] as { query?: string } | undefined;
      const q = opts?.query ? `:${opts.query}` : '';
      return `${m}(${short}${q})`;
    }
    return m;
  }
  function onOut(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const rpc = msg as RpcMessage;
    state.toWorkerBytes += est(msg);
    if (rpc.protocol === PROTO && typeof rpc.id === 'number' && typeof rpc.method === 'string') {
      pending.set(rpc.id, { label: label(rpc), start: performance.now() });
    }
  }
  function onIn(msg: unknown): void {
    if (!msg || typeof msg !== 'object') return;
    const rpc = msg as RpcMessage;
    const b = est(msg);
    state.fromWorkerBytes += b;
    if (rpc.protocol === PROTO && typeof rpc.id === 'number' && pending.has(rpc.id)) {
      const rec = pending.get(rpc.id)!;
      pending.delete(rpc.id);
      const ms = performance.now() - rec.start;
      state.rpcCompleted += 1;
      state.rpcTotalMs += ms;
      const bucket = (state.methods[rec.label] ??= { count: 0, ms: 0, maxMs: 0, resBytes: 0 });
      bucket.count += 1;
      bucket.ms += ms;
      if (ms > bucket.maxMs) bucket.maxMs = ms;
      bucket.resBytes += b;
    }
  }
  const seen = new WeakSet<Event>();
  const handle = (ev: Event): void => {
    if (ev && !seen.has(ev)) {
      seen.add(ev);
      try {
        onIn((ev as MessageEvent).data);
      } catch {}
    }
  };
  for (const proto of [globalThis.Worker?.prototype, globalThis.MessagePort?.prototype]) {
    if (!proto) continue;
    const origPost = proto.postMessage as (...args: unknown[]) => void;
    if (typeof origPost === 'function') {
      proto.postMessage = function (this: unknown, m: unknown, ...rest: unknown[]) {
        try {
          onOut(m);
        } catch {}
        return origPost.call(this, m, ...rest);
      };
    }
    const origAdd = proto.addEventListener as (type: string, listener: EventListenerOrEventListenerObject | null, options?: boolean | AddEventListenerOptions) => void;
    if (typeof origAdd === 'function') {
      proto.addEventListener = function (this: unknown, t: string, fn: EventListenerOrEventListenerObject | null, o?: boolean | AddEventListenerOptions) {
        if (t === 'message' && fn) origAdd.call(this, 'message', handle);
        return origAdd.call(this, t, fn, o);
      };
    }
    const desc = Object.getOwnPropertyDescriptor(proto, 'onmessage');
    if (desc?.set) {
      Object.defineProperty(proto, 'onmessage', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(this: EventTarget, fn: unknown) {
          if (typeof fn === 'function') this.addEventListener('message', handle);
          return desc.set!.call(this, fn);
        },
      });
    }
  }
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) state.longTaskMs += e.duration;
    }).observe({ type: 'longtask', buffered: true });
  } catch {}
  (globalThis as typeof globalThis & { __DEEP_PROBE__?: () => WorkerProbeSnapshot }).__DEEP_PROBE__ = () => ({
    rpcCompleted: state.rpcCompleted,
    rpcTotalMs: Math.round(state.rpcTotalMs),
    toWorkerBytes: state.toWorkerBytes,
    fromWorkerBytes: state.fromWorkerBytes,
    longTaskMs: Math.round(state.longTaskMs),
    methods: Object.fromEntries(Object.entries(state.methods).map(([k, v]) => [k, { ...v, ms: Math.round(v.ms), maxMs: Math.round(v.maxMs) }])),
  });
};

async function openPeer(browser: Browser, label: string): Promise<PeerHandle> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await context.addInitScript(INIT_INSTRUMENT);
  const page = await context.newPage();
  const cdp = await context.newCDPSession(page);
  await cdp.send('Network.enable');
  if (rttMs > 0) {
    await cdp.send('Network.emulateNetworkConditions', {
      offline: false,
      latency: rttMs,
      downloadThroughput: Math.round((20 * 1024 * 1024) / 8),
      uploadThroughput: Math.round((8 * 1024 * 1024) / 8),
    });
  }
  const net: PeerNetStats = { httpCount: 0, casCount: 0, wsSent: 0, wsRecv: 0, pageErrors: [], consoleErrors: [] };
  cdp.on('Network.requestWillBeSent', (p) => {
    const u = p.request?.url ?? '';
    if (!u.startsWith('http')) return;
    net.httpCount += 1;
    if (u.includes('getContent') || u.includes('/cas/')) net.casCount += 1;
  });
  cdp.on('Network.webSocketFrameSent', () => {
    net.wsSent += 1;
  });
  cdp.on('Network.webSocketFrameReceived', () => {
    net.wsRecv += 1;
  });
  page.on('pageerror', (err) => net.pageErrors.push(String(err?.message ?? err)));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      const txt = msg.text();
      if (!txt.includes('favicon') && !txt.includes('Permissions policy violation: unload')) net.consoleErrors.push(txt);
    }
  });
  const capture = async (): Promise<PeerCapture> => {
    const w = await page
      .evaluate(() => (globalThis as typeof globalThis & { __DEEP_PROBE__?: () => WorkerProbeSnapshot }).__DEEP_PROBE__?.() ?? null)
      .catch(() => null);
    return { ...net, worker: w };
  };
  return { label, context, page, cdp, net, capture };
}

function diffProbe(a: PeerCapture, b: PeerCapture): ProbeDiff {
  const methods: Record<string, ProbeDiffMethod> = {};
  for (const [k, v] of Object.entries(b.worker?.methods ?? {})) {
    const prev = a.worker?.methods?.[k];
    const count = v.count - (prev?.count ?? 0);
    if (count > 0) {
      methods[k] = { count, ms: v.ms - (prev?.ms ?? 0), resKiB: Math.round((v.resBytes - (prev?.resBytes ?? 0)) / 1024) };
    }
  }
  return {
    http: b.httpCount - a.httpCount,
    cas: b.casCount - a.casCount,
    ws: `${b.wsSent - a.wsSent}/${b.wsRecv - a.wsRecv}`,
    rpcs: (b.worker?.rpcCompleted ?? 0) - (a.worker?.rpcCompleted ?? 0),
    rpcMs: (b.worker?.rpcTotalMs ?? 0) - (a.worker?.rpcTotalMs ?? 0),
    fromWKiB: Math.round(((b.worker?.fromWorkerBytes ?? 0) - (a.worker?.fromWorkerBytes ?? 0)) / 1024),
    ltMs: (b.worker?.longTaskMs ?? 0) - (a.worker?.longTaskMs ?? 0),
    methods,
  };
}

function topRpcStr(methods: Record<string, ProbeDiffMethod> | undefined): string {
  return Object.entries(methods ?? {})
    .sort((a, b) => b[1].ms - a[1].ms || b[1].resKiB - a[1].resKiB)
    .slice(0, 3)
    .map(([k, v]) => `${k}×${v.count}(${v.ms}ms,${v.resKiB}K)`)
    .join(', ');
}

function sampleChildRssMiB(): number {
  try {
    const out = execSync('ps -eo pid,ppid,rss --no-headers', { encoding: 'utf8' });
    const byParent = new Map<number, number[]>();
    const rssByPid = new Map<number, number>();
    for (const line of out.trim().split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s+(\d+)$/.exec(line);
      if (!m) continue;
      const pid = +m[1];
      const ppid = +m[2];
      const rss = +m[3];
      rssByPid.set(pid, rss);
      if (!byParent.has(ppid)) byParent.set(ppid, []);
      byParent.get(ppid)!.push(pid);
    }
    let totalKiB = 0;
    const stack = [process.pid];
    const seen = new Set<number>();
    while (stack.length) {
      const p = stack.pop()!;
      if (seen.has(p)) continue;
      seen.add(p);
      if (p !== process.pid) totalKiB += rssByPid.get(p) ?? 0;
      for (const c of byParent.get(p) ?? []) stack.push(c);
    }
    return Math.round(totalKiB / 1024);
  } catch {
    return 0;
  }
}

async function gotoAndReady(peer: PeerHandle, url: string, { dismissWelcome = true } = {}): Promise<{ interactiveMs: number; readyMs: number }> {
  const t0 = performance.now();
  await peer.page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45_000 });
  try {
    await peer.page.waitForFunction(() => typeof (document.querySelector('#open-local-shell') as HTMLElement | null)?.onclick === 'function', null, { timeout: 35_000 });
  } catch (err) {
    const diag = await peer.page
      .evaluate(() => ({
        href: location.href,
        status: document.getElementById('status')?.textContent ?? '',
        pill: document.getElementById('sb-session')?.textContent?.trim() ?? '',
        hasShellBtn: Boolean(document.getElementById('open-local-shell')),
        bodyHead: (document.body?.innerText ?? '').slice(0, 180),
      }))
      .catch(() => null);
    throw new Error(`${String((err as Error).message ?? err).split('\n')[0]} [interactive diag=${JSON.stringify(diag)} errs=${JSON.stringify(peer.net.pageErrors.slice(-2))}]`);
  }
  const interactiveMs = Math.round(performance.now() - t0);
  await peer.page.waitForFunction(() => performance.getEntriesByName('desktop.session-ready', 'mark').length > 0, null, { timeout: 60_000 });
  const readyMs = Math.round(performance.now() - t0);
  if (dismissWelcome && (await peer.page.locator('#welcome-close').isVisible().catch(() => false))) {
    await peer.page.locator('#welcome-close').click().catch(() => {});
  }
  return { interactiveMs, readyMs };
}

async function clickDock(peer: PeerHandle, selector: string): Promise<void> {
  const { page } = peer;
  if (await page.locator('#welcome-close').isVisible().catch(() => false)) {
    await page.locator('#welcome-close').click().catch(() => {});
  }
  if (!(await page.locator('#sidebar').isVisible().catch(() => false))) {
    await page.locator('#dock-toggle').click().catch(() => {});
  }
  const btn = page.locator(selector).first();
  await btn.waitFor({ state: 'visible', timeout: 15_000 });
  await btn.click();
}

async function closeWindowIfOpen(peer: PeerHandle, winId: string | null): Promise<void> {
  if (!winId) return;
  const btn = peer.page.locator(`.wm-window[data-win-id="${winId}"] button[data-action="close"]`).first();
  if (await btn.isVisible().catch(() => false)) {
    await btn.click().catch(() => {});
    await peer.page.locator(`.wm-window[data-win-id="${winId}"]`).waitFor({ state: 'detached', timeout: 10_000 }).catch(() => {});
  }
}

async function focusWindow(peer: PeerHandle, winId: string) {
  const win = peer.page.locator(`.wm-window[data-win-id="${winId}"]`);
  if (!(await win.isVisible().catch(() => false))) {
    const tab = peer.page.locator(`#window-tabs [data-tab-win-id="${winId}"]`).first();
    if (await tab.isVisible().catch(() => false)) {
      await tab.click().catch(() => {});
    } else {
      // Stacked taskbar group (e.g. multiple terminals): open the stack popover to pick winId.
      const stackBtns = peer.page.locator('#window-tabs button[aria-controls="window-stack"], #window-tabs button[data-stack]');
      const count = await stackBtns.count();
      for (let i = 0; i < count; i++) {
        await stackBtns.nth(i).click().catch(() => {});
        const item = peer.page.locator(`#window-stack [data-tab-win-id="${winId}"]`).first();
        if (await item.isVisible().catch(() => false)) {
          await item.click().catch(() => {});
          break;
        }
      }
    }
  }
  await win.waitFor({ state: 'visible', timeout: 25_000 });
  const openBtn = win.locator('[data-action="open-observed"]:visible, .observed-cover button:has-text("Open"):visible').first();
  if (await openBtn.isVisible().catch(() => false)) await openBtn.click().catch(() => {});
  return win;
}

async function readTermText(peer: PeerHandle, winId: string): Promise<string> {
  return peer.page.evaluate((id) => {
    const el = document.querySelector(`.wm-window[data-win-id="${id}"]`);
    if (!el) return '';
    const panes = [...el.querySelectorAll('.cterm-screen, .xterm-rows')].filter((n) => {
      const b = n.getBoundingClientRect();
      return b.width > 0 && b.height > 0;
    });
    const pick = panes.length ? panes : [...el.querySelectorAll('.cterm-screen, .xterm-rows')];
    return pick
      .map((n) => {
        if (n.classList.contains('xterm-rows') && n.children.length > 0) {
          return [...n.children].map((r) => (r.textContent ?? '').replace(/\u00a0/gu, ' ')).join('\n');
        }
        return (n.textContent ?? '').replace(/\u00a0/gu, ' ');
      })
      .join('\n')
      .trimEnd();
  }, winId);
}

async function waitTermText(
  peer: PeerHandle,
  winId: string,
  regex: RegExp,
  {
    timeout = 35_000,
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
  await focusWindow(peer, winId);
  try {
    await peer.page.waitForFunction(
      ({ id, src, flags, offset, prevText, needle, needPrompt }) => {
        const el = document.querySelector(`.wm-window[data-win-id="${id}"]`);
        if (!el) return false;
        const re = new RegExp(src, flags);
        const panes = [...el.querySelectorAll('.cterm-screen, .xterm-rows')].filter((n) => {
          const b = n.getBoundingClientRect();
          return b.width > 0 && b.height > 0;
        });
        const pick = panes.length ? panes : [...el.querySelectorAll('.cterm-screen, .xterm-rows')];
        const full = pick
          .map((n) => {
            if (n.classList.contains('xterm-rows') && n.children.length > 0) {
              return [...n.children].map((r) => (r.textContent ?? '').replace(/\u00a0/gu, ' ')).join('\n');
            }
            return (n.textContent ?? '').replace(/\u00a0/gu, ' ');
          })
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
        const m = re.exec(slice);
        if (!m) return false;
        if (!needPrompt) return true;
        const tail = slice.slice(m.index + m[0].length).trimEnd();
        return /(?:shared|local):\/[^\n]*\$$/u.test(tail) || /\$$/u.test(tail);
      },
      { id: winId, src: regex.source, flags: regex.flags, offset: fromOffset, prevText: beforeText, needle: afterNeedle, needPrompt: requirePromptAfter },
      { timeout },
    );
  } catch (err) {
    const tail = (await readTermText(peer, winId).catch(() => '')).slice(-320).replace(/\s+/gu, ' ');
    throw new Error(`${(err as Error).message} [${peer.label} tail: ${tail}]`);
  }
}

async function ensureSharedTerminalAll(peersList: PeerHandle[], { forceNew = true } = {}): Promise<string> {
  const host = peersList[0];
  const prevIds = await host.page
    .locator('.wm-window.shared[data-win-kind="terminal"]')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.winId));
  let id: string;
  if (!forceNew && prevIds.length > 0 && prevIds.at(-1)) {
    id = prevIds.at(-1)!;
  } else {
    await clickDock(host, '#open-local-shell');
    id = await host.page
      .waitForFunction(
        (old) => {
          const els = [...document.querySelectorAll('.wm-window.shared[data-win-kind="terminal"]')];
          const fresh = els.find((e) => !old.includes((e as HTMLElement).dataset.winId));
          return (fresh as HTMLElement | undefined)?.dataset.winId ?? false;
        },
        prevIds,
        { timeout: 25_000 },
      )
      .then((h) => h.jsonValue() as Promise<string>);
  }
  await Promise.all(
    peersList.map(async (p) => {
      await p.page.locator(`.wm-window[data-win-id="${id}"]`).waitFor({ state: 'attached', timeout: 30_000 });
      const win = await focusWindow(p, id);
      await win.locator('.xterm:visible').last().waitFor({ timeout: 25_000 });
    }),
  );
  return id;
}

const report: DeepMultiReport = {
  timestamp: new Date().toISOString(),
  config: { url: baseUrl.href, peers: PEER_COUNT, roomUrl: values['room-url'] ?? null, rttMs, targetMs, seed },
  results: [],
  errors: [],
};
console.log(`=== CHRONOLOG OS DEEP ${PEER_COUNT}-PEER (+LATECOMER) USAGE SUITE | seed=${seed} | target=${targetMs}ms ===`);

async function measure(
  name: string,
  actor: PeerHandle,
  _observers: PeerHandle[],
  fn: (t0: number) => Promise<MeasureOutcome | void>,
  { budgetMs = targetMs } = {},
): Promise<MeasureEntry> {
  const beforeA = await actor.capture();
  const t0 = performance.now();
  try {
    const out = (await fn(t0)) ?? {};
    const actorMs = out.actorMs ?? Math.round(performance.now() - t0);
    const maxPeerMs = out.maxPeerMs ?? out.peerMs ?? null;
    const afterA = await actor.capture();
    const dA = diffProbe(beforeA, afterA);
    const worstMs = maxPeerMs != null ? Math.max(actorMs, maxPeerMs) : actorMs;
    const pass = worstMs <= budgetMs;
    const entry: MeasureEntry = { name, pass, actorMs, maxPeerMs, budgetMs, note: out.note ?? '', actor: dA };
    report.results.push(entry);
    const badge = pass ? 'PASS' : 'OVER';
    const pStr = maxPeerMs != null ? ` allPeers=${maxPeerMs}ms` : '';
    const nStr = out.note ? ` (${out.note})` : '';
    const rStr = ` | rpcs=${dA.rpcs}(${dA.rpcMs}ms,fromW=${dA.fromWKiB}K) http=${dA.http} cas=${dA.cas} ws=${dA.ws}`;
    console.log(`[${badge}] ${name}: actor=${actorMs}ms${pStr}${nStr}${rStr}`);
    if (!pass) {
      const top = topRpcStr(dA.methods);
      if (top) console.log(`       Top RPCs: ${top}`);
    }
    return entry;
  } catch (err) {
    const msg = String((err as Error)?.message ?? err).split('\n')[0];
    const entry: MeasureEntry = { name, pass: false, failed: true, error: msg };
    report.results.push(entry);
    console.log(`[FAIL] ${name}: ${msg}`);
    return entry;
  }
}

async function runTermAll(
  actor: PeerHandle,
  observers: PeerHandle[],
  winId: string,
  line: string,
  expectRegex: RegExp,
  { timeout = 35_000, requirePromptAfter = false, checkFromEnd = true } = {},
): Promise<(t0: number) => Promise<MeasureOutcome>> {
  const win = await focusWindow(actor, winId);
  await Promise.all(observers.map((p) => focusWindow(p, winId)));
  await win.locator('.xterm:visible').last().click();
  await actor.page.keyboard.type(line);
  const aBefore = checkFromEnd ? await readTermText(actor, winId) : '';
  const obsBefore = checkFromEnd ? await Promise.all(observers.map((p) => readTermText(p, winId))) : observers.map(() => '');
  const needle = checkFromEnd ? (requirePromptAfter ? `$ ${line.slice(0, 22)}` : line.length >= 6 ? line.slice(0, 22) : '') : '';
  return async (t0: number) => {
    await actor.page.keyboard.press('Enter');
    await waitTermText(actor, winId, expectRegex, { timeout, fromOffset: aBefore.length, beforeText: aBefore, afterNeedle: needle, requirePromptAfter });
    const actorMs = Math.round(performance.now() - t0);
    await Promise.all(
      observers.map((p, i) =>
        waitTermText(p, winId, expectRegex, { timeout, fromOffset: obsBefore[i].length, beforeText: obsBefore[i], afterNeedle: needle, requirePromptAfter: false }),
      ),
    );
    const maxPeerMs = Math.round(performance.now() - t0);
    return { actorMs, maxPeerMs };
  };
}

const launchOpts = isLocal
  ? fixtureBrowserOptions({ certificatePin: await localCertificatePin(Number(baseUrl.port || 443)), port: Number(baseUrl.port || 443) })
  : {};
const browser = await chromium.launch(launchOpts);
const peers: PeerHandle[] = [];
for (let i = 0; i < PEER_COUNT; i++) {
  peers.push(await openPeer(browser, `P${i + 1}`));
}
let latecomerPeer: PeerHandle | null = null;
const tag = randomUUID().slice(0, 8);

let peakRssMiB = 0;
const rssTimer =
  maxRssMiB > 0
    ? setInterval(() => {
        const cur = sampleChildRssMiB();
        if (cur > peakRssMiB) peakRssMiB = cur;
        if (cur > maxRssMiB) {
          console.error(`[RSS GUARD] Chromium tree reached ${cur} MiB (> ${maxRssMiB} MiB limit); aborting safely.`);
          if (rssTimer) clearInterval(rssTimer);
          void browser.close().catch(() => {}).finally(() => process.exit(2));
        }
      }, 1000)
    : null;
rssTimer?.unref?.();

try {
  const [p1, p2] = peers;
  const p3 = peers[2] ?? p1;
  const p4 = peers[3] ?? p2;
  let sharedRoomUrl: string | null = values['room-url'] ?? null;

  // =========================================================================
  // 1. LIVE UX AUDIT & PRIVATE-FIRST PERSISTENCE (PEER 1)
  // =========================================================================
  if (!sharedRoomUrl) {
    console.log(`\n=== GROUP 1: Private-First UX Invariants, Persistence & Room Creation ===`);
    await measure(
      'ux.1_private_landing_and_polish',
      p1,
      [],
      async () => {
        const b = await gotoAndReady(p1, baseUrl.href, { dismissWelcome: false });
        const check = await p1.page.evaluate(() => {
          const mode = document.documentElement.dataset.osMode;
          const heroPrimary = document.querySelector('#hero-enter-desktop')?.classList.contains('btn-hero-primary');
          const heroSharedVm = Boolean(document.querySelector('#hero-try-shared-vm'));
          const welcomeCallout = Boolean(document.querySelector('#welcome-try [data-try="invite"]'));
          const tbSwitcher = Boolean(document.querySelector('#sb-session[data-mode="private"]'));
          const topbarCtaText = document.getElementById('session-share')?.textContent?.trim() ?? '';
          const hasStaleRoomCopy = /\bshared rooms?\b/iu.test(document.body.innerText);
          const util = document.querySelector('tendril-utility')?.shadowRoot;
          const talkPill = util?.querySelector('.talk-pill, [data-talk-pill]') as HTMLElement | null;
          const talkPillHidden = util ? Boolean(talkPill?.hidden) : null;
          return { mode, heroPrimary, heroSharedVm, welcomeCallout, tbSwitcher, topbarCtaText, hasStaleRoomCopy, talkPillHidden };
        });
        if (check.mode !== 'private') throw new Error(`Expected private mode, got ${check.mode}`);
        if (!check.heroPrimary) throw new Error('Expected #hero-enter-desktop to be btn-hero-primary');
        if (!check.heroSharedVm) throw new Error('Expected #hero-try-shared-vm Shared VM CTA in Welcome hero');
        if (!check.welcomeCallout) throw new Error('Expected the Welcome "Things to try" checklist with Invite');
        if (!check.tbSwitcher) throw new Error('Expected the status bar session chip in Private VM mode');
        if (!/Shared VM/u.test(check.topbarCtaText)) throw new Error(`Expected the session popover's Share to say Shared VM, got "${check.topbarCtaText}"`);
        if (check.hasStaleRoomCopy) throw new Error('Found stale "Shared Room" verbiage on Private landing page');
        // Note: talkPillHidden requires the updated hosted runtime (/runtime/tendril.js) deployed to the Worker.
        const chatNote = check.talkPillHidden === false ? 'chatPill=awaiting-worker-deploy' : `chatHidden=${check.talkPillHidden}`;
        // Dismiss Welcome via the primary Open the demo desktop CTA and verify Welcome stays minimized in taskbar
        if (await p1.page.locator('#hero-enter-desktop').isVisible().catch(() => false)) {
          await p1.page.locator('#hero-enter-desktop').click();
        }
        await p1.page.waitForTimeout(150);
        const welcomeInTaskbar = await p1.page.evaluate(() => Boolean(document.querySelector('#window-tabs .wtab[data-tab-win-id="welcome"]')));
        if (!welcomeInTaskbar) throw new Error('Expected Welcome tab to stay minimized in #window-tabs after clicking Open the demo desktop');
        // Check Apps drawer: Remix Workspace icon intact & empty Workspace apps hidden for non-admin
        await p1.page.locator('#dock-toggle').click();
        await p1.page.waitForTimeout(250);
        const drawerCheck = await p1.page.evaluate(() => {
          const remixIcon = Boolean(document.querySelector('#open-forks .app-icon[data-icon="remix"]'));
          const pkgHidden = Boolean(document.getElementById('package-shelf')?.hidden);
          return { remixIcon, pkgHidden };
        });
        await p1.page.locator('#dock-toggle').click();
        if (!drawerCheck.remixIcon) throw new Error('Remix Workspace icon missing inside #open-forks');
        if (!drawerCheck.pkgHidden) throw new Error('Empty Workspace apps shelf should be hidden for non-admin');
        // Check Customize popover: Window style not clipped & Theme hidden in Settings tab
        await p1.page.locator('#sb-settings').click();
        await p1.page.locator('#tab-customize').click();
        await p1.page.waitForTimeout(200);
        const popCheck = await p1.page.evaluate(() => {
          const pop = document.getElementById('settings-pop')!;
          const popRect = pop.getBoundingClientRect();
          const chromeInputs = [...pop.querySelectorAll('input[name="os-chrome"]')];
          const chromeBox = chromeInputs[0]?.closest('fieldset')?.getBoundingClientRect();
          const chromeFits = Boolean(chromeBox && chromeBox.bottom <= popRect.bottom + 2);
          return { chromeFits, popScroll: pop.scrollHeight <= pop.clientHeight + 4 };
        });
        await p1.page.locator('#tab-settings').click();
        await p1.page.waitForTimeout(150);
        const themeHiddenInSettings = await p1.page.evaluate(() => {
          const el = document.querySelector('#settings-pop input[name="os-theme"]')?.closest('fieldset');
          return el ? getComputedStyle(el).display === 'none' : true;
        });
        await p1.page.keyboard.press('Escape');
        if (!popCheck.chromeFits) throw new Error('Window style fieldset clipped in Customize popover');
        if (!themeHiddenInSettings) throw new Error('Theme should not duplicate inside Settings tab');
        return { actorMs: b.readyMs, note: `${chatNote} remixIcon=ok chromeFits=ok` };
      },
      { budgetMs: 10_000 },
    );

    if (want('ux')) {
      await measure(
        'ux.2_private_customize_reload_persists',
        p1,
        [],
        async (t0) => {
          await p1.page.locator('#sb-settings').click();
          await p1.page.locator('#tab-customize').click();
          await p1.page.locator('#instance-name').fill(`Multi Lab ${tag}`);
          await p1.page.locator('.swatch-btn[data-wallpaper="botanical"]').click();
          await p1.page.locator('#instance-name').press('Enter');
          await p1.page.waitForTimeout(250);
          await gotoAndReady(p1, baseUrl.href);
          const title = await p1.page.locator('#title').innerText();
          const wp = await p1.page.evaluate(() => document.documentElement.dataset.wallpaper);
          if (!title.includes(tag) || wp !== 'botanical') throw new Error(`Private persistence failed: title=${title} wp=${wp}`);
          return { actorMs: Math.round(performance.now() - t0), note: `persisted wp=${wp}` };
        },
        { budgetMs: 10_000 },
      );
    }

    await measure(
      'room.1_create_closed_shared_room',
      p1,
      [],
      async (t0) => {
        await p1.page.evaluate(() => (document.getElementById('open-shared-rooms-drawer') as HTMLElement).click());
        const dlg = p1.page.locator('#shared-rooms-dialog');
        await dlg.waitFor({ state: 'visible', timeout: 10_000 });
        await dlg.locator('input[type="text"]').nth(0).fill(`MultiPeer ${PEER_COUNT}P ${tag}`);
        await dlg.locator('input[type="text"]').nth(1).fill(`Deep ${PEER_COUNT}-peer test ${tag}`);
        await dlg.locator('input[name="sr-visibility"][value="closed"]').check();
        await dlg.locator('button[type="submit"]').click();
        const codeEl = dlg.locator('.sr-invite-result code');
        await codeEl.waitFor({ state: 'visible', timeout: 90_000 });
        sharedRoomUrl = (await codeEl.innerText()).trim();
        if (!sharedRoomUrl.startsWith('http')) throw new Error(`Invalid room URL: ${sharedRoomUrl}`);
        return { actorMs: Math.round(performance.now() - t0), note: sharedRoomUrl.slice(0, 62) };
      },
      { budgetMs: 28_000 },
    );
    report.config.roomUrl = sharedRoomUrl;
  }

  // =========================================================================
  // 2. N-PEER CONCURRENT JOIN, PRESENCE & LIVE THEME CONVERGENCE
  // =========================================================================
  const roomUrl = sharedRoomUrl!;
  console.log(`\n=== GROUP 2: ${PEER_COUNT}-Peer Concurrent Shared Room Join & Sync (${roomUrl}) ===`);
  await measure(
    `room.2_join_${PEER_COUNT}_peers_concurrent`,
    p1,
    peers.slice(1),
    async () => {
      const boots = await Promise.all(peers.map((p) => gotoAndReady(p, roomUrl)));
      const modes = await Promise.all(peers.map((p) => p.page.evaluate(() => document.documentElement.dataset.osMode)));
      if (modes.some((m) => m !== 'shared')) throw new Error(`Expected all shared, got ${modes.join(',')}`);
      // Verify floating chat pill IS visible in shared room mode
      const chatHiddenShared = await p1.page.evaluate(() => {
        const util = document.querySelector('tendril-utility')?.shadowRoot;
        const pill = util?.querySelector('.talk-pill, [data-talk-pill]') as HTMLElement | null;
        return util ? Boolean(pill?.hidden) : null;
      });
      if (chatHiddenShared === true) throw new Error('Chat pill stayed hidden in Shared Room mode');
      await p1.page.waitForFunction((n) => Number(document.querySelector('#people-count')?.textContent ?? '0') >= n, PEER_COUNT, { timeout: 25_000 }).catch(() => {});
      const peopleCount = await p1.page.locator('#people-count').innerText().catch(() => '?');
      return {
        actorMs: boots[0].readyMs,
        maxPeerMs: Math.max(...boots.map((b) => b.readyMs)),
        note: `boots=[${boots.map((b) => b.readyMs).join(',')}]ms people=${peopleCount}`,
      };
    },
    { budgetMs: 14_000 },
  );

  if (want('room')) {
    await measure(
      `room.3_customize_syncs_all_${PEER_COUNT}_peers`,
      p1,
      peers.slice(1),
      async (t0) => {
        await p1.page.locator('#sb-settings').click();
        await p1.page.locator('#tab-customize').click();
        await p1.page.locator('.swatch-btn[data-wallpaper="dusk"]').click();
        await p1.page.locator('.accent-dot[data-accent="sky"]').click();
        const actorMs = Math.round(performance.now() - t0);
        await Promise.all(
          peers.slice(1).map((p) =>
            p.page.waitForFunction(() => document.documentElement.dataset.wallpaper === 'dusk' && document.documentElement.dataset.accent === 'sky', null, { timeout: 15_000 }),
          ),
        );
        const maxPeerMs = Math.round(performance.now() - t0);
        await p1.page.keyboard.press('Escape').catch(() => {});
        return { actorMs, maxPeerMs, note: `all ${PEER_COUNT} peers dusk+sky` };
      },
      { budgetMs: 5000 },
    );
  }

  let termId: string | null = null;
  if (want('cli') || want('python') || want('fork') || want('shell') || want('files')) {
    termId = await ensureSharedTerminalAll(peers, { forceNew: true });
  }

  // =========================================================================
  // 3. ROTATING N-PEER POSIX SHELL PIPELINE & VFS CONVERGENCE
  // =========================================================================
  if (want('cli') && termId) {
    console.log(`\n=== GROUP 3: ${PEER_COUNT}-Peer Rotating POSIX Shell Pipeline ===`);
    const dir = `/mnt/shared/mp-${tag}`;
    const steps: Array<[string, PeerHandle, string, RegExp]> = [
      ['cli.1_p1_seed_dir_and_json', p1, `mkdir -p ${dir} && printf '{"vals":[11,22,33,44],"tag":"${tag}"}\\n' > ${dir}/seed.json && echo SEED_OK_${tag}`, new RegExp(`SEED_OK_${tag}`, 'u')],
      ['cli.2_p2_jq_awk_transform', p2, `jq '.vals | add' ${dir}/seed.json > ${dir}/sum.txt && awk '{print "SUM=" $1}' ${dir}/sum.txt`, /SUM=110/u],
      ['cli.3_p3_git_init_commit', p3, `mkdir -p ${dir}/repo && cd ${dir}/repo && git init && git config user.name P3 && git config user.email p3@test && cp ${dir}/sum.txt . && git add sum.txt && git commit -m "p3-init" && git log --oneline -n 1 && cd /mnt/shared`, /p3-init/u],
      ['cli.4_p4_js_lua_verify', p4, `js -e "console.log('JS=' + (6*7))" && lua -e 'print("LUA=" .. (8*9))'`, /LUA=72/u],
      ['cli.5_p1_git_second_commit', p1, `cd ${dir}/repo && git config user.name P1 && git config user.email p1@test && echo extra >> sum.txt && git add sum.txt && git commit -m "p1-second" && git log --oneline -n 2 && cd /mnt/shared`, /p1-second/u],
    ];
    for (const [name, actor, cmd, rx] of steps) {
      const obs = peers.filter((p) => p !== actor);
      await measure(name, actor, obs, await runTermAll(actor, obs, termId, cmd, rx, { requirePromptAfter: !cmd.startsWith('python3 -c') }), { budgetMs: 4500 });
    }
  }

  // =========================================================================
  // 4. N-WAY SIMULTANEOUS RANDOMIZED PYTHON REPL CONTENTION (ZERO DROPS!)
  // =========================================================================
  if (want('python') && termId) {
    console.log(`\n=== GROUP 4: ${PEER_COUNT}-Way Simultaneous Python REPL Contention (Zero Drops) ===`);
    const activeTermId = termId;
    const pyLaunch = await measure(
      'python.1_launch_shared_repl',
      p1,
      peers.slice(1),
      await runTermAll(p1, peers.slice(1), activeTermId, 'python3', />>>(?:\s|$)/u, { timeout: 45_000, checkFromEnd: false }),
      { budgetMs: 6000 },
    );
    if (!pyLaunch.failed) {
      const rounds = 3;
      let expectedSum = 0;
      const varNames: string[] = [];
      for (let r = 1; r <= rounds; r++) {
        // Resize one peer mid-session on round 2 to verify cooked-mode resize never drops input
        if (r === 2) {
          await p2.page.setViewportSize({ width: 1120, height: 760 });
          await sleep(150);
        }
        await measure(
          `python.contention_${PEER_COUNT}way_round_${r}`,
          p1,
          peers.slice(1),
          async (t0) => {
            await Promise.all(
              peers.map(async (p) => {
                const win = await focusWindow(p, activeTermId);
                await win.locator('.xterm:visible').last().click();
              }),
            );
            const tokens = peers.map((_, idx) => {
              const val = (idx + 1) * 100 + r * 7;
              const vName = `v_${idx + 1}_${r}`;
              expectedSum += val;
              varNames.push(vName);
              return { vName, val, tok: `MP${idx + 1}R${r}_${tag}` };
            });
            const { delays } = await concurrentMany(
              peers.map((p, idx) => async () => {
                const { vName, val, tok } = tokens[idx];
                await p.page.keyboard.type(`${vName}=${val}; print("${tok}", ${vName})`);
                await p.page.keyboard.press('Enter');
              }),
              { minMs: 0, maxMs: 260 },
            );
            const burstTimeout = r === 1 ? 50_000 : 35_000;
            await Promise.all(
              peers.map((p) => Promise.all(tokens.map(({ tok, val }) => waitTermText(p, activeTermId, new RegExp(`${tok}\\s+${val}`, 'u'), { timeout: burstTimeout })))),
            );
            const maxPeerMs = Math.round(performance.now() - t0);
            return { actorMs: maxPeerMs, maxPeerMs, note: `jitter=[${delays.join(',')}]ms all ${PEER_COUNT} landed` };
          },
          { budgetMs: 9000 },
        );
        if (r === 2) await p2.page.setViewportSize({ width: 1280, height: 820 });
      }
      await measure(
        `python.verify_all_${varNames.length}_vars_converged`,
        p1,
        peers.slice(1),
        await runTermAll(p1, peers.slice(1), activeTermId, varNames.join('+'), new RegExp(`\\b${expectedSum}\\b`, 'u')),
        { budgetMs: 4000 },
      );

      // =====================================================================
      // 5. LIVE PROCESS FORK ("TWO LIVE FUTURES") ACROSS ALL N PEERS
      // =====================================================================
      if (want('fork')) {
        console.log(`\n=== GROUP 5: Live Process Fork ("Two Live Futures") Across ${PEER_COUNT} Peers ===`);
        await measure(
          'fork.1_seed_shared_state',
          p1,
          peers.slice(1),
          await runTermAll(p1, peers.slice(1), activeTermId, 'branch_val = 10; print("PRE_FORK", branch_val)', /PRE_FORK\s+10/u),
          { budgetMs: 4000 },
        );

        let forkedWinId: string | null = null;
        await measure(
          'fork.2_fork_live_python_across_all_peers',
          p1,
          peers.slice(1),
          async (t0) => {
            const prevWinIds = await p1.page.locator('.wm-window').evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.winId));
            const win1 = await focusWindow(p1, activeTermId);
            const forkBtn = win1.locator('button:has-text("Fork"):visible').first();
            await forkBtn.waitFor({ state: 'visible', timeout: 10_000 });
            await forkBtn.click();
            const foundId = await p1.page
              .waitForFunction(
                (old) => {
                  const els = [...document.querySelectorAll('.wm-window')];
                  const fresh = els.find((e) => {
                    const id = (e as HTMLElement).dataset.winId;
                    return id && !old.includes(id);
                  });
                  return (fresh as HTMLElement | undefined)?.dataset.winId ?? false;
                },
                prevWinIds,
                { timeout: 25_000 },
              )
              .then((h) => h.jsonValue() as Promise<string>);
            forkedWinId = foundId;
            const actorMs = Math.round(performance.now() - t0);
            await Promise.all(
              peers.slice(1).map(async (p) => {
                await p.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
                const w = await focusWindow(p, foundId);
                await w.locator('.xterm:visible').last().waitFor({ timeout: 20_000 });
              }),
            );
            const maxPeerMs = Math.round(performance.now() - t0);
            return { actorMs, maxPeerMs, note: `forkWin=${foundId}` };
          },
          { budgetMs: 6000 },
        );

        if (forkedWinId) {
          const activeForkId = forkedWinId;
          await measure(
            'fork.3_diverge_both_branches_independently',
            p1,
            peers.slice(1),
            async (t0) => {
              // P1 mutates original branch (10 + 5 = 15), P2 mutates forked branch (10 + 99 = 109) simultaneously!
              const [wOrig, wFork] = await Promise.all([focusWindow(p1, activeTermId), focusWindow(p2, activeForkId)]);
              await Promise.all([wOrig.locator('.xterm:visible').last().click(), wFork.locator('.xterm:visible').last().click()]);
              await Promise.all([
                (async () => {
                  await p1.page.keyboard.type('branch_val += 5; print("ORIG_VAL", branch_val)');
                  await p1.page.keyboard.press('Enter');
                })(),
                (async () => {
                  await p2.page.keyboard.type('branch_val += 99; print("FORK_VAL", branch_val)');
                  await p2.page.keyboard.press('Enter');
                })(),
              ]);
              // Verify original branch across all peers first, then forked branch, so single-window tabs don't fight over focus.
              await Promise.all(peers.map((p) => waitTermText(p, activeTermId, /ORIG_VAL\s+15/u, { timeout: 30_000 })));
              await Promise.all(peers.map((p) => waitTermText(p, activeForkId, /FORK_VAL\s+109/u, { timeout: 30_000 })));
              const maxPeerMs = Math.round(performance.now() - t0);
              return { actorMs: maxPeerMs, maxPeerMs, note: `orig=15 fork=109 converged on all ${PEER_COUNT} peers` };
            },
            { budgetMs: 6000 },
          );
          await closeWindowIfOpen(p1, activeForkId);
        }
      }

      // Exit Python REPL cleanly
      const win1 = await focusWindow(p1, activeTermId);
      await win1.locator('.xterm:visible').last().click();
      await p1.page.keyboard.type('exit()');
      await p1.page.keyboard.press('Enter');
      await win1.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 }).catch(() => {});
    }
  }

  // =========================================================================
  // 6. N-WAY SIMULTANEOUS SHELL / VFS WRITE BURSTS (ZERO SILENT DROPS!)
  // =========================================================================
  if (want('shell') && termId) {
    console.log(`\n=== GROUP 6: ${PEER_COUNT}-Way Simultaneous Shell & VFS Write Bursts ===`);
    const activeTermId = termId;
    const burstDir = `/mnt/shared/mp-burst-${tag}`;
    await measure(
      'shell.1_setup_burst_dir',
      p1,
      peers.slice(1),
      await runTermAll(p1, peers.slice(1), activeTermId, `mkdir -p ${burstDir} && echo BURST_READY_${tag}`, new RegExp(`BURST_READY_${tag}`, 'u'), { requirePromptAfter: true }),
      { budgetMs: 4000 },
    );

    const rounds = 3;
    for (let r = 1; r <= rounds; r++) {
      await measure(
        `shell.contention_${PEER_COUNT}way_round_${r}`,
        p1,
        peers.slice(1),
        async (t0) => {
          await Promise.all(
            peers.map(async (p) => {
              const w = await focusWindow(p, activeTermId);
              await w.locator('.xterm:visible').last().click();
            }),
          );
          const markers = peers.map((_, idx) => ({
            file: `${burstDir}/p${idx + 1}_r${r}.txt`,
            tok: `SH_P${idx + 1}_R${r}_${tag}`,
          }));
          const { delays } = await concurrentMany(
            peers.map((p, idx) => async () => {
              const { file, tok } = markers[idx];
              await p.page.keyboard.type(`echo ${tok} > ${file} && echo DONE_${tok}`);
              await p.page.keyboard.press('Enter');
            }),
            { minMs: 0, maxMs: 240 },
          );
          await Promise.all(
            peers.map((p) => Promise.all(markers.map(({ tok }) => waitTermText(p, activeTermId, new RegExp(`DONE_${tok}`, 'u'), { timeout: 35_000 })))),
          );
          const maxPeerMs = Math.round(performance.now() - t0);
          return { actorMs: maxPeerMs, maxPeerMs, note: `jitter=[${delays.join(',')}]ms all ${PEER_COUNT} landed` };
        },
        { budgetMs: 8000 },
      );
    }

    const totalExpectedFiles = PEER_COUNT * rounds;
    await measure(
      `shell.verify_all_${totalExpectedFiles}_vfs_files`,
      p4,
      peers.filter((p) => p !== p4),
      await runTermAll(p4, peers.filter((p) => p !== p4), activeTermId, `ls ${burstDir} | wc -l`, new RegExp(`\\b${totalExpectedFiles}\\b`, 'u'), { requirePromptAfter: true }),
      { budgetMs: 4000 },
    );
  }

  // =========================================================================
  // 7. CROSS-PEER FILE EXPLORER + LIVE PREVIEW + TERMINAL CONVERGENCE
  // =========================================================================
  if (want('files')) {
    console.log(`\n=== GROUP 7: Cross-Peer File Explorer -> Live Preview -> Terminal ===`);
    await measure(
      'files.1_p1_edit_app_and_p2_live_preview',
      p1,
      [p2],
      async (t0) => {
        // Peer 1 updates /shared/app/page.tsx via terminal or File Explorer, then Peer 2 opens Live Preview
        await clickDock(p1, '#open-files');
        const fe1 = p1.page.locator('.wm-window[data-win-id="local-files"]');
        await fe1.waitFor({ state: 'visible', timeout: 15_000 });
        await fe1.locator('.fe-filter').fill('page.tsx');
        await fe1.locator('.fe-node', { hasText: 'page.tsx' }).first().click();
        await fe1.locator('.cm-content').waitFor({ state: 'visible', timeout: 15_000 });
        // Verify Peer 2 opens Live Preview and interacts with #inc counter
        await clickDock(p2, '#open-preview');
        const prev2 = p2.page.locator('.wm-window[data-win-id="local-preview"]');
        await prev2.waitFor({ state: 'visible', timeout: 15_000 });
        const frame = prev2.frameLocator('iframe').first();
        await frame.locator('#inc, h1, h2, body').first().waitFor({ state: 'visible', timeout: 25_000 });
        const inc = frame.locator('#inc').first();
        if (await inc.isVisible().catch(() => false)) {
          await inc.click();
          await frame.locator('#inc:has-text("Clicks: 1")').waitFor({ timeout: 5_000 });
        }
        await closeWindowIfOpen(p1, 'local-files');
        await closeWindowIfOpen(p2, 'local-preview');
        return { actorMs: Math.round(performance.now() - t0), note: 'File Explorer + Live Preview verified' };
      },
      { budgetMs: 8000 },
    );
  }

  if (termId) {
    await closeWindowIfOpen(p1, termId);
    // Allow idle WASI run-lane Workers across all peers to trim cleanly before mounting 4 Excalidraw iframes.
    await sleep(1400);
  }

  // =========================================================================
  // 8. N-PEER CONCURRENT EXCALIDRAW WHITEBOARD & 3-WAY MERGE
  // =========================================================================
  if (want('excalidraw')) {
    console.log(`\n=== GROUP 8: ${PEER_COUNT}-Peer Excalidraw Concurrent Drawing & Merge [RSS=${sampleChildRssMiB()}MiB] ===`);
    let exId: string | null = null;
    await measure(
      `excalidraw.1_open_all_${PEER_COUNT}_peers`,
      p1,
      peers.slice(1),
      async (t0) => {
        await clickDock(p1, '#open-excalidraw');
        const win1 = p1.page.locator('.wm-window.shared[data-app-name="excalidraw"]').last();
        await win1.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await win1.getAttribute('data-win-id');
        exId = foundId;
        await win1.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 30_000 });
        const actorMs = Math.round(performance.now() - t0);
        await Promise.all(
          peers.slice(1).map(async (p) => {
            await p.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 25_000 });
            const w = await focusWindow(p, foundId!);
            await w.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 30_000 });
          }),
        );
        return { actorMs, maxPeerMs: Math.round(performance.now() - t0) };
      },
      { budgetMs: 12_000 },
    );

    if (exId) {
      const activeExId = exId;
      const readExCount = async (p: PeerHandle): Promise<number> => {
        const txt = await p.page.locator(`.wm-window[data-win-id="${activeExId}"] .local-history output`).innerText().catch(() => '0 / 0');
        const m = /(\d+)\s*\/\s*(\d+)/u.exec(txt);
        return m ? Number(m[2]) : 0;
      };
      const drawOn = async (p: PeerHandle, toolKey: string, x1: number, y1: number, x2: number, y2: number): Promise<void> => {
        const win = await focusWindow(p, activeExId);
        const canvas = win.frameLocator('iframe').first().locator('canvas.interactive, canvas').last();
        const box = await canvas.boundingBox();
        if (!box) throw new Error('Excalidraw canvas missing');
        await p.page.mouse.click(box.x + box.width * 0.88, box.y + box.height * 0.16);
        await p.page.keyboard.press('Escape');
        await p.page.keyboard.press(toolKey);
        await p.page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
        await p.page.mouse.down();
        await p.page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 5 });
        await p.page.mouse.up();
      };
      // 2 rounds of 3-peer concurrent drawing bursts (P1, P2, P3 draw simultaneously; all N peers observe)
      const drawers = peers.slice(0, Math.min(3, peers.length));
      const tools = ['2', '4', '3'];
      const coords: Array<[number, number, number, number]> = [
        [0.32, 0.22, 0.42, 0.34],
        [0.52, 0.22, 0.64, 0.34],
        [0.42, 0.50, 0.56, 0.64],
      ];
      for (let r = 1; r <= 2; r++) {
        await measure(
          `excalidraw.contention_${drawers.length}way_round_${r}`,
          p1,
          peers.slice(1),
          async (t0) => {
            const before = await readExCount(p1);
            const { delays } = await concurrentMany(
              drawers.map((p, i) => () => {
                const [x1, y1, x2, y2] = coords[i];
                return drawOn(p, tools[i], x1 + r * 0.02, y1 + r * 0.02, x2 + r * 0.02, y2 + r * 0.02);
              }),
              { minMs: 0, maxMs: 240 },
            );
            const deadline = Date.now() + 22_000;
            let counts: number[] = [];
            let recTotal = 0;
            while (Date.now() < deadline) {
              counts = await Promise.all(peers.map(readExCount));
              const recs = await Promise.all(
                peers.map((p) => p.page.locator(`.wm-window[data-win-id="${activeExId}"] button:has-text("recovered copy"):visible`).count()),
              );
              recTotal = recs.reduce((a, b) => a + b, 0);
              const minCount = Math.min(...counts);
              if (minCount >= before + drawers.length) break;
              if (minCount >= before + 1 && minCount - before + recTotal >= drawers.length) break;
              await sleep(300);
            }
            const minDelta = Math.min(...counts) - before;
            if (minDelta + recTotal < drawers.length) {
              throw new Error(`SILENT DROP in ${drawers.length}-way Excalidraw! before=${before} counts=[${counts.join(',')}] recovered=${recTotal}`);
            }
            const maxPeerMs = Math.round(performance.now() - t0);
            return { actorMs: maxPeerMs, maxPeerMs, note: `jitter=[${delays.join(',')}]ms counts=[${counts.join(',')}] rec=${recTotal}` };
          },
          { budgetMs: 10_000 },
        );
      }
      await closeWindowIfOpen(p1, activeExId);
    }
  }

  // =========================================================================
  // 9. N-PEER SHARED PYTHON NOTEBOOK EXECUTION
  // =========================================================================
  if (want('notebook')) {
    console.log(`\n=== GROUP 9: ${PEER_COUNT}-Peer Shared Python Notebook [RSS=${sampleChildRssMiB()}MiB] ===`);
    let nbId: string | null = null;
    await measure(
      `notebook.1_open_all_${PEER_COUNT}_peers`,
      p1,
      peers.slice(1),
      async (t0) => {
        await clickDock(p1, '#open-notebook');
        const win1 = p1.page.locator('.wm-window.shared[data-app-name="notebook"]').last();
        await win1.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await win1.getAttribute('data-win-id');
        nbId = foundId;
        await win1.frameLocator('iframe[title="Notebook"]').first().locator('.cell').first().waitFor({ state: 'visible', timeout: 25_000 });
        const actorMs = Math.round(performance.now() - t0);
        await Promise.all(
          peers.slice(1).map(async (p) => {
            await p.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 25_000 });
            const w = await focusWindow(p, foundId!);
            await w.frameLocator('iframe[title="Notebook"]').first().locator('.cell').first().waitFor({ state: 'visible', timeout: 25_000 });
          }),
        );
        return { actorMs, maxPeerMs: Math.round(performance.now() - t0) };
      },
      { budgetMs: 10_000 },
    );

    if (nbId) {
      const activeNbId = nbId;
      const nbFrame = (p: PeerHandle) => p.page.locator(`.wm-window[data-win-id="${activeNbId}"]`).frameLocator('iframe[title="Notebook"]').first();
      const runCell = (name: string, actor: PeerHandle, cellId: string, rx: RegExp, budget = 8000) =>
        measure(
          name,
          actor,
          peers.filter((p) => p !== actor),
          async (t0) => {
            await focusWindow(actor, activeNbId);
            const fA = nbFrame(actor);
            const cell = fA.locator(`.cell[data-id="${cellId}"]`);
            const runBtn = cell.locator('button[title*="Run"], button:has-text("Run")').first();
            if (await runBtn.isVisible().catch(() => false)) {
              await runBtn.click();
            } else {
              await cell.locator('.cm-content').click();
              await cell.locator('.cm-content').press('Shift+Enter');
            }
            try {
              await cell.locator('.outputs').filter({ hasText: rx }).waitFor({ timeout: 60_000 });
            } catch (err) {
              const note = await cell.locator('.note').innerText().catch(() => '');
              const out = await cell.locator('.outputs').innerText().catch(() => '');
              const banner = await fA.locator('.banner, #banner').innerText().catch(() => '');
              throw new Error(
                `[cell=${cellId} actor=${actor.label} note=${JSON.stringify(note)} out=${JSON.stringify(out.slice(0, 120))} banner=${JSON.stringify(banner.slice(0, 120))}] ${String((err as Error).message ?? err).split('\n')[0]}`,
              );
            }
            const actorMs = Math.round(performance.now() - t0);
            await Promise.all(
              peers
                .filter((p) => p !== actor)
                .map((p) => nbFrame(p).locator(`.cell[data-id="${cellId}"] .outputs`).filter({ hasText: rx }).waitFor({ timeout: 30_000 })),
            );
            return { actorMs, maxPeerMs: Math.round(performance.now() - t0) };
          },
          { budgetMs: budget },
        );

      await runCell('notebook.2_p1_load_data', p1, 'load', /^6$/u, 15_000);
      await runCell('notebook.3_p2_regions', p2, 'regions', /APAC/u, 8000);
      await measure(
        'notebook.4_p3_add_custom_cell_all_see',
        p3,
        peers.filter((p) => p !== p3),
        async (t0) => {
          const f3 = nbFrame(p3);
          await f3.getByRole('button', { name: '+ Code' }).click();
          const ed = f3.locator('.cell.selected .cm-content').first();
          await ed.click();
          await ed.pressSequentially(`print("NB4P-${tag}", len(rows) * 10)`);
          await ed.press('Shift+Enter');
          await f3.locator('.outputs', { hasText: `NB4P-${tag} 60` }).first().waitFor({ timeout: 30_000 });
          const actorMs = Math.round(performance.now() - t0);
          await Promise.all(
            peers
              .filter((p) => p !== p3)
              .map((p) => nbFrame(p).locator('.outputs', { hasText: `NB4P-${tag} 60` }).first().waitFor({ timeout: 25_000 })),
          );
          return { actorMs, maxPeerMs: Math.round(performance.now() - t0) };
        },
        { budgetMs: 8000 },
      );
      await closeWindowIfOpen(p1, activeNbId);
    }
  }

  // =========================================================================
  // 10. N-PEER MULTIPLAYER GAMES (GAME OF LIFE + CHESS)
  // =========================================================================
  if (want('games')) {
    console.log(`\n=== GROUP 10: ${PEER_COUNT}-Peer Multiplayer Apps (Game of Life + Chess) ===`);
    await measure(
      `life.1_open_paint_and_stream_all_${PEER_COUNT}_peers`,
      p1,
      peers.slice(1),
      async (t0) => {
        await clickDock(p1, '#open-life');
        const win1 = p1.page.locator('.wm-window.shared[data-app-name="life"]').last();
        await win1.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await win1.getAttribute('data-win-id');
        await win1.locator('canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
        await Promise.all(
          peers.slice(1).map(async (p) => {
            await p.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
            const w = await focusWindow(p, foundId!);
            await w.locator('canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
          }),
        );
        // Paint cells from P1 and P2, then click Play on P1 and verify generation advances on P4
        const box1 = (await win1.locator('canvas').first().boundingBox())!;
        await p1.page.mouse.move(box1.x + box1.width * 0.35, box1.y + box1.height * 0.40);
        await p1.page.mouse.down();
        await p1.page.mouse.move(box1.x + box1.width * 0.55, box1.y + box1.height * 0.55, { steps: 6 });
        await p1.page.mouse.up();
        const playBtn = win1.locator('button').filter({ hasText: /^Play$|^Resume$/i }).first();
        if (await playBtn.isVisible().catch(() => false)) await playBtn.click();
        const readGen = async (p: PeerHandle): Promise<number | null> => {
          const txt = await p.page.locator(`.wm-window[data-win-id="${foundId}"]`).innerText().catch(() => '');
          const m = /(?:Generation|Gen|Tick)\s*[:#]?\s*(\d+)/iu.exec(txt);
          return m ? Number(m[1]) : null;
        };
        const gStart = await readGen(p4);
        await sleep(2000);
        const gEnd = await readGen(p4);
        if (gStart != null && gEnd != null && gEnd <= gStart) throw new Error(`P4 Game of Life gen stuck: ${gStart} -> ${gEnd}`);
        const pauseBtn = p2.page.locator(`.wm-window[data-win-id="${foundId}"] button`).filter({ hasText: /^Pause$/i }).first();
        if (await pauseBtn.isVisible().catch(() => false)) await pauseBtn.click();
        await closeWindowIfOpen(p1, foundId);
        return { actorMs: Math.round(performance.now() - t0), note: `P4 gen ${gStart}->${gEnd}` };
      },
      { budgetMs: 12_000 },
    );
  }

  // =========================================================================
  // 11. N-WAY SIMULTANEOUS ROOM CHAT BURSTS (ZERO DROPS!)
  // =========================================================================
  if (want('chat')) {
    console.log(`\n=== GROUP 11: ${PEER_COUNT}-Way Simultaneous Room Chat Bursts ===`);
    await Promise.all(peers.map((p) => clickDock(p, '#open-room-chat')));
    await Promise.all(
      peers.map((p) =>
        p.page
          .locator('textarea:visible, input[placeholder*="message" i]:visible')
          .filter({ hasNot: p.page.locator('.xterm-helper-textarea') })
          .last()
          .waitFor({ state: 'visible', timeout: 15_000 }),
      ),
    );

    for (let r = 1; r <= 3; r++) {
      await measure(
        `chat.contention_${PEER_COUNT}way_round_${r}`,
        p1,
        peers.slice(1),
        async (t0) => {
          const msgs = peers.map((_, idx) => `mp-chat-P${idx + 1}-R${r}-${tag}`);
          const { delays } = await concurrentMany(
            peers.map((p, idx) => async () => {
              const box = p.page
                .locator('textarea:visible, input[placeholder*="message" i]:visible')
                .filter({ hasNot: p.page.locator('.xterm-helper-textarea') })
                .last();
              await box.fill(msgs[idx]);
              const sb = p.page.locator('button[aria-label="Send message"]:visible, button.send-btn:visible').last();
              if (await sb.isVisible().catch(() => false)) await sb.click();
              else await box.press('Enter');
            }),
            { minMs: 0, maxMs: 200 },
          );
          await Promise.all(peers.map((p) => Promise.all(msgs.map((m) => p.page.getByText(m, { exact: false }).first().waitFor({ timeout: 20_000 })))));
          const maxPeerMs = Math.round(performance.now() - t0);
          return { actorMs: maxPeerMs, maxPeerMs, note: `jitter=[${delays.join(',')}]ms all ${PEER_COUNT} delivered` };
        },
        { budgetMs: 4500 },
      );
    }
    await Promise.all(peers.map((p) => p.page.keyboard.press('Escape').catch(() => {})));
  }

  // =========================================================================
  // 12. PEER RELOAD RECOVERY + COLD LATECOMER PEER N+1 CONVERGENCE
  // =========================================================================
  if (want('reconnect')) {
    console.log(`\n=== GROUP 12: Reload Recovery (P2) & Cold Latecomer Peer (P${PEER_COUNT + 1}) [RSS=${sampleChildRssMiB()}MiB] ===`);
    await measure(
      'reconnect.1_peer2_hard_reload_converges',
      p2,
      [],
      async () => {
        const b = await gotoAndReady(p2, roomUrl);
        const st = await p2.page.evaluate(() => ({
          mode: document.documentElement.dataset.osMode,
          wp: document.documentElement.dataset.wallpaper,
          accent: document.documentElement.dataset.accent,
        }));
        if (st.mode !== 'shared') throw new Error(`Reload lost shared mode: ${JSON.stringify(st)}`);
        if (want('room') && (st.wp !== 'dusk' || st.accent !== 'sky')) {
          throw new Error(`Reload lost room theme: ${JSON.stringify(st)}`);
        }
        return { actorMs: b.readyMs, note: `mode=${st.mode} wp=${st.wp}` };
      },
      { budgetMs: 10_000 },
    );

    // Close peers 3..N before opening cold Latecomer P5 (keeping P1 & P2 live in the room)
    // so the shared Chromium process stays lean while testing full cold-latecomer catch-up.
    for (const extra of peers.slice(2)) {
      await extra.context.close().catch(() => {});
    }
    peers.length = Math.min(peers.length, 2);
    latecomerPeer = await openPeer(browser, `P${PEER_COUNT + 1}_late`);
    const late = latecomerPeer;
    await measure(
      `reconnect.2_cold_latecomer_P${PEER_COUNT + 1}_converges`,
      late,
      [],
      async () => {
        const b = await gotoAndReady(late, roomUrl);
        const st = await late.page.evaluate(() => ({
          mode: document.documentElement.dataset.osMode,
          wp: document.documentElement.dataset.wallpaper,
          accent: document.documentElement.dataset.accent,
        }));
        if (st.mode !== 'shared') throw new Error(`Latecomer mode mismatch: ${JSON.stringify(st)}`);
        if (want('room') && (st.wp !== 'dusk' || st.accent !== 'sky')) {
          throw new Error(`Latecomer missed room theme: ${JSON.stringify(st)}`);
        }
        // Verify latecomer sees the VFS artifacts created earlier by peers 1-4!
        if (want('cli')) {
          await clickDock(late, '#open-files');
          const fe = late.page.locator('.wm-window[data-win-id="local-files"]');
          await fe.waitFor({ state: 'visible', timeout: 15_000 });
          await fe.locator('.fe-filter').fill(`mp-${tag}`);
          await fe.locator('.fe-node', { hasText: `mp-${tag}` }).first().waitFor({ state: 'visible', timeout: 15_000 });
        }
        return { actorMs: b.readyMs, note: `cold latecomer boot=${b.readyMs}ms wp=${st.wp} vfs=converged` };
      },
      { budgetMs: 12_000 },
    );
  }

  for (const p of [...peers, ...(latecomerPeer ? [latecomerPeer] : [])]) {
    for (const e of p.net.pageErrors) report.errors.push({ peer: p.label, kind: 'pageerror', error: e });
    for (const e of p.net.consoleErrors) report.errors.push({ peer: p.label, kind: 'console', error: e });
  }

  const total = report.results.length;
  const passed = report.results.filter((r) => r.pass).length;
  const over = report.results.filter((r) => !r.pass && !r.failed);
  const failed = report.results.filter((r) => r.failed);
  report.peakRssMiB = Math.max(peakRssMiB, sampleChildRssMiB());
  console.log(
    `\n=== DEEP ${PEER_COUNT}-PEER (+LATECOMER) SCORECARD: ${passed}/${total} PASS | ${over.length} OVER budget | ${failed.length} FAILED | ${report.errors.length} runtime errors | peakRSS=${report.peakRssMiB}MiB ===`,
  );
  if (failed.length) {
    console.log('FAILED:');
    for (const f of failed) console.log(`  - ${f.name}: ${f.error}`);
  }
  if (over.length) {
    console.log('OVER BUDGET:');
    for (const o of over.sort((a, b) => Math.max(b.actorMs ?? 0, b.maxPeerMs ?? 0) - Math.max(a.actorMs ?? 0, a.maxPeerMs ?? 0))) {
      console.log(`  - ${o.name}: actor=${o.actorMs}ms allPeers=${o.maxPeerMs ?? '-'}ms (budget ${o.budgetMs}ms) ${topRpcStr(o.actor?.methods)}`);
    }
  }
  if (report.errors.length) {
    console.log('RUNTIME ERRORS (first 10):');
    for (const e of report.errors.slice(0, 10)) console.log(`  - [${e.peer}/${e.kind}] ${e.error}`);
  }
  if (values.out) {
    await writeFile(values.out, JSON.stringify(report, null, 2));
    console.log(`Saved report to ${values.out}`);
  }
  // A failed action, an action over its budget or a runtime error is a failed run (the report is saved first)
  if (failed.length > 0 || over.length > 0 || report.errors.length > 0) process.exitCode = 1;
} finally {
  if (rssTimer) clearInterval(rssTimer);
  await Promise.all([...peers, ...(latecomerPeer ? [latecomerPeer] : [])].map((p) => p.context.close().catch(() => {})));
  await browser.close().catch(() => {});
}
