#!/usr/bin/env node
// Deep two-peer connected end-to-end functional & latency test harness for Chronolog OS Desktop.
//
// Tests real Chromium browser Peer A & Peer B connected to the same live Shared Room
// (optionally created fresh via the Private-First -> Shared Rooms Hub flow!) with at least
// 5 stacked, interdependent interactions per app, CLI group, and terminal app.
//
// Usage:
//   node scripts/bench/desktop-deep-two-peer.ts [--url https://chronolog-os.tendriller.site/]
//     [--room-url URL] [--rtt 0] [--target-ms 2000] [--only room,cli,python,nano,sqlite,bc,files,notebook,excalidraw,life,chess,freedoom,puzzles,nethack,chat]
//     [--out /tmp/deep-report.json]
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
  peerMs?: number | null;
  note?: string;
}

interface MeasureEntry {
  name: string;
  pass: boolean;
  failed?: boolean;
  error?: string;
  actorMs?: number;
  peerMs?: number | null;
  budgetMs?: number;
  note?: string;
  actor?: ProbeDiff;
  peer?: ProbeDiff | null;
}

interface DeepTwoReport {
  timestamp: string;
  config: {
    url: string;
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
    'room-url': { type: 'string' },
    rtt: { type: 'string', default: '0' },
    'target-ms': { type: 'string', default: '2000' },
    'max-rss-mib': { type: 'string', default: '4096' },
    seed: { type: 'string' },
    only: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log('Usage: node scripts/bench/desktop-deep-two-peer.ts [--url URL] [--room-url URL] [--rtt 0] [--target-ms 2000] [--seed N] [--only group1,group2] [--out report.json]');
  process.exit(0);
}

const baseUrl = new URL(values.url);
const rttMs = Math.max(0, Number(values.rtt) || 0);
const targetMs = Math.max(250, Number(values['target-ms']) || 2000);
const maxRssMiB = Math.max(0, Number(values['max-rss-mib']) || 4096);
const seed = values.seed !== undefined ? Number(values.seed) >>> 0 : Date.now() >>> 0;
let rngState = seed || 0x9e3779b9;
const nextRand = (): number => {
  rngState = (rngState + 0x6d2b79f5) >>> 0;
  let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const randDelayMs = (minMs = 0, maxMs = 220): number => Math.round(minMs + nextRand() * (maxMs - minMs));
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function concurrentJitter<T, U>(
  fnA: (delay: number) => Promise<T>,
  fnB: (delay: number) => Promise<U>,
  { minMs = 0, maxMs = 220 } = {},
): Promise<{ delayA: number; delayB: number; a: T; b: U }> {
  const delayA = randDelayMs(minMs, maxMs);
  const delayB = randDelayMs(minMs, maxMs);
  const [a, b] = await Promise.all([sleep(delayA).then(() => fnA(delayA)), sleep(delayB).then(() => fnB(delayB))]);
  return { delayA, delayB, a, b };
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
    if (ArrayBuffer.isView(v)) return v.byteLength;
    if (v instanceof ArrayBuffer) return v.byteLength;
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
    const b = est(msg);
    state.toWorkerBytes += b;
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
  const context = await browser.newContext({ viewport: { width: 1360, height: 860 } });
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
      if (!txt.includes('favicon')) net.consoleErrors.push(txt);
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

async function gotoAndReady(peer: PeerHandle, url: string): Promise<{ interactiveMs: number; readyMs: number }> {
  const t0 = performance.now();
  await peer.page.goto(url, { waitUntil: 'domcontentloaded' });
  await peer.page.waitForFunction(() => typeof (document.querySelector('#open-local-shell') as HTMLElement | null)?.onclick === 'function', null, { timeout: 30_000 });
  const interactiveMs = Math.round(performance.now() - t0);
  await peer.page.waitForFunction(() => performance.getEntriesByName('desktop.session-ready', 'mark').length > 0, null, { timeout: 60_000 });
  const readyMs = Math.round(performance.now() - t0);
  if (await peer.page.locator('#welcome-close').isVisible().catch(() => false)) {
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
    if (await tab.isVisible().catch(() => false)) await tab.click().catch(() => {});
  }
  await win.waitFor({ state: 'visible', timeout: 20_000 });
  const openBtn = win.locator('[data-action="open-observed"]:visible, button:has-text("Open"):visible').first();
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
    return (panes.length ? panes : [...el.querySelectorAll('.cterm-screen, .xterm-rows')])
      .map((n) => (n.textContent ?? '').replace(/\u00a0/gu, ' '))
      .join('\n')
      .trimEnd();
  }, winId);
}

async function waitTermText(
  peer: PeerHandle,
  winId: string,
  regex: RegExp,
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
        const full = (panes.length ? panes : [...el.querySelectorAll('.cterm-screen, .xterm-rows')])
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

async function ensureSharedTerminal(peerA: PeerHandle, peerB: PeerHandle, { forceNew = false } = {}): Promise<string> {
  const prevIds = await peerA.page
    .locator('.wm-window.shared[data-win-kind="terminal"]')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).dataset.winId));
  if (!forceNew && prevIds.length > 0 && prevIds.at(-1)) {
    const id = prevIds.at(-1)!;
    await focusWindow(peerA, id);
    await focusWindow(peerB, id);
    return id;
  }
  await clickDock(peerA, '#open-local-shell');
  const id = await peerA.page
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
  for (const p of [peerA, peerB]) {
    await p.page.locator(`.wm-window[data-win-id="${id}"]`).waitFor({ state: 'attached', timeout: 25_000 });
    const win = await focusWindow(p, id);
    const backBtn = win.locator('.shell-quickbar button:has-text("Back to shell")').first();
    if (await backBtn.isVisible().catch(() => false)) {
      await backBtn.click().catch(() => {});
      await win.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 15_000 }).catch(() => {});
    }
    await win.locator('.xterm:visible').last().waitFor({ timeout: 25_000 });
  }
  return id;
}

const report: DeepTwoReport = {
  timestamp: new Date().toISOString(),
  config: { url: baseUrl.href, roomUrl: values['room-url'] ?? null, rttMs, targetMs, seed },
  results: [],
  errors: [],
};
console.log(`Seed: ${seed} (re-run with --seed ${seed} to reproduce exact contention timings)`);

async function measure(
  name: string,
  actor: PeerHandle,
  peer: PeerHandle | null,
  fn: (t0: number) => Promise<MeasureOutcome | void>,
  { budgetMs = targetMs } = {},
): Promise<MeasureEntry> {
  const beforeA = await actor.capture();
  const beforeB = peer ? await peer.capture() : null;
  const t0 = performance.now();
  try {
    const out = (await fn(t0)) ?? {};
    const actorMs = out.actorMs ?? Math.round(performance.now() - t0);
    const peerMs = out.peerMs ?? null;
    const afterA = await actor.capture();
    const afterB = peer ? await peer.capture() : null;
    const dA = diffProbe(beforeA, afterA);
    const dB = peer && beforeB && afterB ? diffProbe(beforeB, afterB) : null;
    const worstMs = peerMs != null ? Math.max(actorMs, peerMs) : actorMs;
    const pass = worstMs <= budgetMs;
    const entry: MeasureEntry = { name, pass, actorMs, peerMs, budgetMs, note: out.note ?? '', actor: dA, peer: dB };
    report.results.push(entry);
    const badge = pass ? 'PASS' : 'OVER';
    const pStr = peerMs != null ? ` peer=${peerMs}ms` : '';
    const nStr = out.note ? ` (${out.note})` : '';
    const rStr = ` | rpcs=${dA.rpcs}(${dA.rpcMs}ms,fromW=${dA.fromWKiB}K) http=${dA.http} cas=${dA.cas} ws=${dA.ws} lt=${dA.ltMs}ms`;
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

async function runTermCmd(
  actor: PeerHandle,
  observer: PeerHandle,
  winId: string,
  line: string,
  expectRegex: RegExp,
  { timeout = 35_000, requirePromptAfter = false, checkFromEnd = true } = {},
): Promise<(t0: number) => Promise<MeasureOutcome>> {
  const win = await focusWindow(actor, winId);
  await focusWindow(observer, winId);
  await win.locator('.xterm:visible').last().click();
  await actor.page.keyboard.type(line);
  const aBefore = checkFromEnd ? await readTermText(actor, winId) : '';
  const bBefore = checkFromEnd ? await readTermText(observer, winId) : '';
  const needle = checkFromEnd ? (requirePromptAfter ? `$ ${line.slice(0, 22)}` : line.length >= 6 ? line.slice(0, 22) : '') : '';
  return async (t0: number) => {
    await actor.page.keyboard.press('Enter');
    await waitTermText(actor, winId, expectRegex, { timeout, fromOffset: aBefore.length, beforeText: aBefore, afterNeedle: needle, requirePromptAfter });
    const actorMs = Math.round(performance.now() - t0);
    await waitTermText(observer, winId, expectRegex, { timeout, fromOffset: bBefore.length, beforeText: bBefore, afterNeedle: needle, requirePromptAfter: false });
    const peerMs = Math.round(performance.now() - t0);
    return { actorMs, peerMs };
  };
}

const launchOpts = isLocal
  ? fixtureBrowserOptions({ certificatePin: await localCertificatePin(Number(baseUrl.port || 443)), port: Number(baseUrl.port || 443) })
  : {};
const [browserA, browserB] = await Promise.all([chromium.launch(launchOpts), chromium.launch(launchOpts)]);
const peerA = await openPeer(browserA, 'peerA');
const peerB = await openPeer(browserB, 'peerB');
const tag = randomUUID().slice(0, 8);

// Monitor total Chromium child-tree RSS so heavy runs report peak memory and abort cleanly
// before risking host OOM.
let peakRssMiB = 0;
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
const rssTimer =
  maxRssMiB > 0
    ? setInterval(() => {
        const cur = sampleChildRssMiB();
        if (cur > peakRssMiB) peakRssMiB = cur;
        if (cur > maxRssMiB) {
          console.error(`[RSS GUARD] Child Chromium tree reached ${cur} MiB (> ${maxRssMiB} MiB limit); aborting safely.`);
          if (rssTimer) clearInterval(rssTimer);
          void Promise.all([browserA.close().catch(() => {}), browserB.close().catch(() => {})]).finally(() => process.exit(2));
        }
      }, 1000)
    : null;
rssTimer?.unref?.();

try {
  let sharedRoomUrl: string | null = values['room-url'] ?? null;

  // =========================================================================
  // 1. PRIVATE-FIRST -> CUSTOMIZATION -> SHARED ROOM CREATION & 2-PEER JOIN
  // =========================================================================
  if (!sharedRoomUrl) {
    console.log(`\n=== GROUP 1: Private-First OS, Persistence & Shared Room Creation (${baseUrl.href}) ===`);
    await measure(
      'room.1_private_landing',
      peerA,
      null,
      async () => {
        const b = await gotoAndReady(peerA, baseUrl.href);
        const mode = await peerA.page.evaluate(() => document.documentElement.dataset.osMode);
        if (mode !== 'private') throw new Error(`Expected private landing, got osMode=${mode}`);
        return { actorMs: b.readyMs, note: `interactive=${b.interactiveMs}ms mode=${mode}` };
      },
      { budgetMs: 8000 },
    );

    if (want('room')) {
      await measure(
        'room.2_private_customize_and_reload',
        peerA,
        null,
        async (t0) => {
          await peerA.page.locator('#sb-settings').click();
          await peerA.page.locator('#tab-customize').click();
          await peerA.page.locator('#instance-name').fill(`Private Lab ${tag}`);
          await peerA.page.locator('#instance-description').fill(`Persisted notes ${tag}`);
          await peerA.page.locator('.swatch-btn[data-wallpaper="nebula"]').click();
          await peerA.page.locator('#instance-description').press('Enter');
          await peerA.page.waitForTimeout(300);
          await gotoAndReady(peerA, baseUrl.href);
          const title = await peerA.page.locator('#title').innerText();
          const wp = await peerA.page.evaluate(() => document.documentElement.dataset.wallpaper);
          if (!title.includes(tag) || wp !== 'nebula') throw new Error(`Private persistence mismatch: title="${title}" wp="${wp}"`);
          return { actorMs: Math.round(performance.now() - t0), note: `restored wp=${wp}` };
        },
        { budgetMs: 8000 },
      );

      await measure(
        'room.3_private_context_menu_and_palette',
        peerA,
        null,
        async (t0) => {
          // Minimize any open terminal so empty desktop is visible
          for (const btn of await peerA.page.locator('.wm-titlebar button[data-action="minimize"]').all()) {
            await btn.click().catch(() => {});
          }
          await peerA.page.locator('#empty-hint').waitFor({ state: 'visible', timeout: 8_000 });
          await peerA.page.locator('#desktop').click({ button: 'right', position: { x: 420, y: 260 } });
          await peerA.page.locator('#desk-context-menu').waitFor({ state: 'visible', timeout: 5_000 });
          await peerA.page.locator('#desk-context-menu button[data-ctx="palette"]').click();
          await peerA.page.locator('#palette-input').waitFor({ state: 'visible', timeout: 5_000 });
          await peerA.page.locator('#palette-input').fill('Toggle Dark');
          await peerA.page.keyboard.press('Enter');
          await peerA.page.waitForTimeout(150);
          return { actorMs: Math.round(performance.now() - t0), note: 'ctxMenu + Cmd+K theme toggle ok' };
        },
        { budgetMs: 4000 },
      );
    }

    await measure(
      'room.4_create_shared_room_fork',
      peerA,
      null,
      async (t0) => {
        await peerA.page.evaluate(() => (document.getElementById('open-shared-rooms-drawer') as HTMLElement).click());
        const dlg = peerA.page.locator('#shared-rooms-dialog');
        await dlg.waitFor({ state: 'visible', timeout: 10_000 });
        await dlg.locator('input[type="text"]').nth(0).fill(`Deep Test Room ${tag}`);
        await dlg.locator('input[type="text"]').nth(1).fill(`Automated 2-peer verification ${tag}`);
        // Use Closed (invite-only) so test rooms don't spam the public listing
        await dlg.locator('input[name="sr-visibility"][value="closed"]').check();
        await dlg.locator('button[type="submit"]').click();
        const codeEl = dlg.locator('.sr-invite-result code');
        await codeEl.waitFor({ state: 'visible', timeout: 90_000 });
        sharedRoomUrl = (await codeEl.innerText()).trim();
        if (!sharedRoomUrl.startsWith('http')) throw new Error(`Invalid room URL: ${sharedRoomUrl}`);
        return { actorMs: Math.round(performance.now() - t0), note: sharedRoomUrl.slice(0, 65) };
      },
      { budgetMs: 25_000 },
    );

    if (!sharedRoomUrl) {
      const st = await peerA.page.evaluate(() => document.querySelector('#shared-rooms-dialog .sr-create-status')?.textContent ?? '').catch(() => '');
      throw new Error(`Cannot proceed without sharedRoomUrl (dialog status: ${st})`);
    }
    report.config.roomUrl = sharedRoomUrl;
  }

  const roomUrl = sharedRoomUrl!;
  console.log(`\n=== CONNECTING PEER A & PEER B TO SHARED ROOM: ${roomUrl} ===`);
  await measure(
    'room.5_peers_join_shared_room',
    peerA,
    peerB,
    async () => {
      const [aBoot, bBoot] = await Promise.all([gotoAndReady(peerA, roomUrl), gotoAndReady(peerB, roomUrl)]);
      const modeA = await peerA.page.evaluate(() => document.documentElement.dataset.osMode);
      const modeB = await peerB.page.evaluate(() => document.documentElement.dataset.osMode);
      if (modeA !== 'shared' || modeB !== 'shared') throw new Error(`Expected shared mode on both peers, got A=${modeA} B=${modeB}`);
      // Wait for presence count to reflect 2 peers
      await peerA.page.waitForFunction(() => Number(document.querySelector('#people-count')?.textContent ?? '0') >= 2, null, { timeout: 20_000 }).catch(() => {});
      const peopleA = await peerA.page.locator('#people-count').innerText().catch(() => '?');
      return { actorMs: aBoot.readyMs, peerMs: bBoot.readyMs, note: `people=${peopleA}` };
    },
    { budgetMs: 12_000 },
  );

  if (want('room')) {
    await measure(
      'room.6_shared_customization_syncs_peerB',
      peerA,
      peerB,
      async (t0) => {
        await peerA.page.locator('#sb-settings').click();
        await peerA.page.locator('#tab-customize').click();
        await peerA.page.locator('.swatch-btn[data-wallpaper="dusk"]').click();
        await peerA.page.locator('.accent-dot[data-accent="sky"]').click();
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.waitForFunction(() => document.documentElement.dataset.wallpaper === 'dusk' && document.documentElement.dataset.accent === 'sky', null, { timeout: 15_000 });
        const peerMs = Math.round(performance.now() - t0);
        await peerA.page.keyboard.press('Escape').catch(() => {});
        return { actorMs, peerMs, note: 'wallpaper=dusk accent=sky synced' };
      },
      { budgetMs: 4000 },
    );
  }

  // Open a clean shared terminal for CLI + Terminal App + Contention groups
  let termId: string | null = null;
  if (want('cli') || want('python') || want('nano') || want('sqlite') || want('bc') || want('contention')) {
    termId = await ensureSharedTerminal(peerA, peerB, { forceNew: true });
  }

  // =========================================================================
  // 2. COMMON SHELL COMMANDS (STACKED BIDIRECTIONAL PEER A <-> PEER B)
  // =========================================================================
  if (want('cli') && termId) {
    console.log('\n=== GROUP 2: Common Shell Commands (Stacked Bidirectional Peer A <-> Peer B) ===');
    const dir = `/mnt/shared/deep-${tag}`;
    const f1 = `${dir}/data.txt`;
    const f2 = `${dir}/copy.txt`;
    const fJson = `${dir}/info.json`;

    const cliSteps: Array<[string, PeerHandle, PeerHandle, string, RegExp]> = [
      // File & directory stack (6 stacked ops alternating A/B)
      ['cli.1_ls_cold', peerA, peerB, 'ls /mnt/shared', /apps|sales\.csv|README|demo|app/u],
      ['cli.2_mkdir_touch_write', peerA, peerB, `mkdir -p ${dir} && printf "cherry\\napple\\nbanana\\napple\\n" > ${f1} && stat ${f1} && echo MK_OK_${tag}`, new RegExp(`MK_OK_${tag}`, 'u')],
      ['cli.3_peerB_ll_cat_wc', peerB, peerA, `ll ${dir} && wc -l ${f1}`, /4/u],
      ['cli.4_peerA_cp_mv_file', peerA, peerB, `cp ${f1} ${f2}.tmp && mv ${f2}.tmp ${f2} && diff -u ${f1} ${f2} && echo DIFF_CLEAN_${tag}`, new RegExp(`DIFF_CLEAN_${tag}`, 'u')],
      ['cli.5_peerB_find_fd', peerB, peerA, `find ${dir} -type f && fd -d 2 data ${dir}`, /data\.txt/u],
      ['cli.6_peerA_cd_pwd_la', peerA, peerB, `cd ${dir} && pwd && la && cd /mnt/shared`, new RegExp(`deep-${tag}`, 'u')],
      // Text & pipelines stack (6 stacked ops alternating A/B)
      ['cli.7_peerB_sort_uniq_head_tail', peerB, peerA, `sort ${f1} | uniq -c | head -n 3 && tail -n 1 ${f1}`, /2\s+apple/u],
      ['cli.8_peerA_rg_grep', peerA, peerB, `rg -n banana ${f1} && grep -c apple ${f1}`, /3:banana/u],
      ['cli.9_peerB_sed_awk_tr_cut', peerB, peerA, `sed 's/apple/APRICOT/g' ${f1} | awk '{print NR ":" $1}' | tr a-z A-Z | cut -d: -f2 | head -n 2`, /APRICOT/u],
      ['cli.10_peerA_tee_diff', peerA, peerB, `printf "cherry\\napple\\nmango\\napple\\n" | tee ${f2} >/dev/null && diff -u ${f1} ${f2} | grep -E '^[-+]' | head -n 4`, /\+mango/u],
      ['cli.11_peerB_jq_pipeline', peerB, peerA, `printf '{"nums":[3,7,11,19],"tag":"${tag}"}\\n' > ${fJson} && jq '.nums | add' ${fJson}`, /40/u],
      ['cli.12_peerA_xargs_wc', peerA, peerB, `printf "${f1}\\n${f2}\\n" | xargs wc -l`, /8|total/u],
      // Languages, Git & tooling stack (6 stacked ops alternating A/B)
      ['cli.13_peerB_js_read_vfs', peerB, peerA, `js -e "console.log('js-sum=' + [10,20,12].reduce((a,b)=>a+b,0))"`, /js-sum=42/u],
      ['cli.14_peerA_python_read_peerB_json', peerA, peerB, `python3 -c "import json; d=json.load(open('${fJson}')); print('py-sum', sum(d['nums']), d['tag'])"`, new RegExp(`py-sum 40 ${tag}`, 'u')],
      ['cli.15_peerB_git_init_add_commit_log', peerB, peerA, `mkdir -p ${dir}/repo && cd ${dir}/repo && git init && git config user.name PeerB && git config user.email b@test && echo v1 > README.md && git add README.md && git commit -m "first" && git log --oneline -n 1 && cd /mnt/shared`, /first/u],
      ['cli.16_peerA_git_second_commit_diff', peerA, peerB, `cd ${dir}/repo && git config user.name PeerA && git config user.email a@test && echo v2 >> README.md && git add README.md && git commit -m "second" && git log --oneline -n 2 && cd /mnt/shared`, /second/u],
      ['cli.17_peerB_tools_lua_wcc_wasmtools', peerB, peerA, `lua -e 'print("lua=" .. (7*9))' && wcc --help >/dev/null && wasm-tools --version && tree-sitter --help >/dev/null && echo TOOLS_OK_${tag}`, new RegExp(`TOOLS_OK_${tag}`, 'u')],
      ['cli.18_peerA_help_and_unknown_hint', peerA, peerB, `vim ${f1}`, /nano|File Explorer|not installed/iu],
      ['cli.19_peerB_rm_cleanup_check', peerB, peerA, `rm -rf ${dir}/repo ${f2} && ls ${dir} && echo RM_OK_${tag}`, new RegExp(`RM_OK_${tag}`, 'u')],
    ];

    for (const [name, actor, obs, cmd, rx] of cliSteps) {
      await measure(name, actor, obs, await runTermCmd(actor, obs, termId, cmd, rx, { requirePromptAfter: !cmd.startsWith('python3 -c') }));
    }
  }

  // =========================================================================
  // 3. INTERACTIVE PYTHON REPL (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('python') && termId) {
    console.log('\n=== GROUP 3: Interactive Python REPL (6 Stacked Peer A <-> Peer B Interactions) ===');
    const activeTermId = termId;
    const py1 = await measure('python.1_launch_repl', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'python3', />>>(?:\s|$)/u, { timeout: 45_000, checkFromEnd: false }), { budgetMs: 6000 });
    if (py1.pass || !py1.failed) {
      await measure('python.2_peerA_define_state', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'total = 100; items = ["alpha", "beta"]; len(items)', /\b2\b/u));
      // Peer B resizes viewport before entering input (regression check for resize breaking cooked line input!)
      await peerB.page.setViewportSize({ width: 1180, height: 800 });
      await peerB.page.waitForTimeout(200);
      await measure('python.3_peerB_resize_mutate_state', peerB, peerA, async (t0) => {
        const res = await (await runTermCmd(peerB, peerA, activeTermId, 'items.append("gamma"); len(items)', /\b3\b/u))(t0);
        const txt = await peerB.page.locator(`.wm-window[data-win-id="${activeTermId}"]`).innerText().catch(() => '');
        if (/Input refused/iu.test(txt)) throw new Error('StaleDraft Input refused after peer resize!');
        return { ...res, note: '0 refusals after resize' };
      });
      await peerB.page.setViewportSize({ width: 1360, height: 860 });
      await measure('python.4_peerA_define_fn', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'report = lambda k: f"{k}:{len(items)}:{total*2}"; "fn_ok"', /fn_ok/u));
      await measure('python.5_peerB_call_peerA_fn', peerB, peerA, await runTermCmd(peerB, peerA, activeTermId, 'report("stacked")', /stacked:3:200/u));
      await measure('python.6_peerA_stdlib_and_exit', peerA, peerB, async (t0) => {
        const res1 = await (await runTermCmd(peerA, peerB, activeTermId, 'import math; math.factorial(6)', /\b720\b/u))(t0);
        const winA = peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
        await winA.locator('.xterm:visible').last().click();
        await peerA.page.keyboard.type('exit()');
        await peerA.page.keyboard.press('Enter');
        await winA.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
        await peerB.page.locator(`.wm-window[data-win-id="${activeTermId}"] .shell-quickbar`, { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
        return { actorMs: res1.actorMs, peerMs: res1.peerMs, note: 'exited cleanly' };
      });
    }
  }

  // =========================================================================
  // 4. INTERACTIVE GNU NANO (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('nano') && termId) {
    console.log('\n=== GROUP 4: Interactive GNU Nano (6 Stacked Peer A <-> Peer B Interactions) ===');
    const activeTermId = termId;
    const nanoPath = `/mnt/shared/deep-nano-${tag}.txt`;
    const n1 = await measure('nano.1_open_file', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, `nano ${nanoPath}`, /GNU nano/u, { timeout: 30_000, checkFromEnd: false }), { budgetMs: 4000 });
    if (!n1.failed) {
      const typeNano = (actor: PeerHandle, obs: PeerHandle, text: string, marker: string) => async (t0: number): Promise<MeasureOutcome> => {
        const win = await focusWindow(actor, activeTermId);
        await win.locator('.xterm:visible').last().click();
        await actor.page.keyboard.type(text);
        await actor.page.keyboard.press('Enter');
        await waitTermText(actor, activeTermId, new RegExp(marker, 'u'), { timeout: 20_000 });
        const actorMs = Math.round(performance.now() - t0);
        await waitTermText(obs, activeTermId, new RegExp(marker, 'u'), { timeout: 20_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      };
      await measure('nano.2_peerA_type_line1', peerA, peerB, typeNano(peerA, peerB, `line1-A-${tag}`, `line1-A-${tag}`));
      await measure('nano.3_peerB_type_line2', peerB, peerA, typeNano(peerB, peerA, `line2-B-${tag}`, `line2-B-${tag}`));
      await measure('nano.4_peerA_type_line3', peerA, peerB, typeNano(peerA, peerB, `line3-A-${tag}`, `line3-A-${tag}`));
      await measure(
        'nano.5_peerA_save_and_exit',
        peerA,
        peerB,
        async (t0) => {
          const winA = await focusWindow(peerA, activeTermId);
          await winA.locator('.xterm:visible').last().click();
          await peerA.page.keyboard.press('Control+x');
          // Handle either custom .nano-exit bar or native Y/Enter prompt
          const saveBtn = winA.locator('.nano-exit button').filter({ hasText: /Y · Save|Save/i }).first();
          if (await saveBtn.waitFor({ state: 'visible', timeout: 4_000 }).then(() => true, () => false)) {
            await saveBtn.click();
          } else {
            await peerA.page.keyboard.press('y');
            await peerA.page.waitForTimeout(250);
            await peerA.page.keyboard.press('Enter');
          }
          await winA.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
          const actorMs = Math.round(performance.now() - t0);
          await peerB.page.locator(`.wm-window[data-win-id="${activeTermId}"] .shell-quickbar`, { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
          const peerMs = Math.round(performance.now() - t0);
          return { actorMs, peerMs };
        },
        { budgetMs: 5000 },
      );
      await measure('nano.6_peerB_verify_saved_vfs', peerB, peerA, await runTermCmd(peerB, peerA, activeTermId, `cat ${nanoPath} && wc -l ${nanoPath}`, new RegExp(`line3-A-${tag}`, 'u'), { requirePromptAfter: true }));
    }
  }

  // =========================================================================
  // 5. INTERACTIVE SQLITE3 (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('sqlite') && termId) {
    console.log('\n=== GROUP 5: Interactive SQLite3 (6 Stacked Peer A <-> Peer B Interactions) ===');
    const activeTermId = termId;
    const s1 = await measure('sqlite.1_launch_db', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'sqlite3', /memory\s*->|SQLite.*->|sqlite>/u, { timeout: 25_000, checkFromEnd: false }), { budgetMs: 4000 });
    if (!s1.failed) {
      await measure('sqlite.2_peerA_create_table', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, "CREATE TABLE kv(k TEXT PRIMARY KEY, v INT); SELECT name FROM sqlite_master WHERE type='table';", /\bkv\b/u));
      await measure('sqlite.3_peerA_insert_rows', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, "INSERT INTO kv VALUES ('a',10),('b',20); SELECT COUNT(*) FROM kv;", /\b2\b/u));
      await measure('sqlite.4_peerB_insert_and_update', peerB, peerA, await runTermCmd(peerB, peerA, activeTermId, "INSERT INTO kv VALUES ('c',30); UPDATE kv SET v=v+5 WHERE k='a'; SELECT v FROM kv WHERE k='a';", /\b15\b/u));
      await measure('sqlite.5_peerA_select_ordered', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'SELECT k, v FROM kv ORDER BY k;', /c\s*[|│]\s*30/u));
      await measure('sqlite.6_peerB_sum_and_quit', peerB, peerA, async (t0) => {
        const res = await (await runTermCmd(peerB, peerA, activeTermId, 'SELECT SUM(v) FROM kv;', /\b65\b/u))(t0);
        const winB = peerB.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
        await winB.locator('.xterm:visible').last().click();
        await peerB.page.keyboard.type('.quit');
        await peerB.page.keyboard.press('Enter');
        await winB.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
        await peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"] .shell-quickbar`, { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
        return { actorMs: res.actorMs, peerMs: res.peerMs, note: 'db saved & exited' };
      });
    }
  }

  // =========================================================================
  // 6. INTERACTIVE BC CALCULATOR (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('bc') && termId) {
    console.log('\n=== GROUP 6: Interactive bc (6 Stacked Peer A <-> Peer B Interactions) ===');
    const activeTermId = termId;
    const b1 = await measure('bc.1_launch', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'bc', /Free Software Foundation|warranty|Copyright/iu, { timeout: 25_000, checkFromEnd: false }), { budgetMs: 4000 });
    if (!b1.failed) {
      await measure('bc.2_peerA_set_vars', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'a=17; a*2', /\b34\b/u));
      await measure('bc.3_peerB_use_peerA_var', peerB, peerA, await runTermCmd(peerB, peerA, activeTermId, 'b=a*3; b', /\b51\b/u));
      await measure('bc.4_peerA_define_fn', peerA, peerB, await runTermCmd(peerA, peerB, activeTermId, 'define sq(x) { return x*x; }; sq(7)', /\b49\b/u));
      await measure('bc.5_peerB_call_fn', peerB, peerA, await runTermCmd(peerB, peerA, activeTermId, 'sq(b) + 9', /\b2610\b/u));
      await measure('bc.6_peerA_power_and_quit', peerA, peerB, async (t0) => {
        const res = await (await runTermCmd(peerA, peerB, activeTermId, '2^16 - 1', /\b65535\b/u))(t0);
        const winA = peerA.page.locator(`.wm-window[data-win-id="${activeTermId}"]`);
        await winA.locator('.xterm:visible').last().click();
        await peerA.page.keyboard.type('quit');
        await peerA.page.keyboard.press('Enter');
        await winA.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
        await peerB.page.locator(`.wm-window[data-win-id="${activeTermId}"] .shell-quickbar`, { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 25_000 });
        return { actorMs: res.actorMs, peerMs: res.peerMs, note: 'exited cleanly' };
      });
    }
  }

  // Close terminal window so stage stays uncluttered for GUI apps
  if (termId) await closeWindowIfOpen(peerA, termId);

  // =========================================================================
  // 7. FILE EXPLORER + LIVE PREVIEW (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('files')) {
    console.log('\n=== GROUP 7: File Explorer & Live Preview (6 Stacked Peer A <-> Peer B Interactions) ===');
    const feFile = `deep-fe-${tag}.md`;
    await measure('files.1_peerA_open_explorer', peerA, null, async (t0) => {
      await clickDock(peerA, '#open-files');
      const win = peerA.page.locator('.wm-window[data-win-id="local-files"]');
      await win.waitFor({ state: 'visible', timeout: 15_000 });
      await win.locator('.fe-node').first().waitFor({ state: 'visible', timeout: 15_000 });
      return { actorMs: Math.round(performance.now() - t0) };
    });

    await measure(
      'files.2_peerA_create_and_save_file',
      peerA,
      null,
      async (t0) => {
        const win = peerA.page.locator('.wm-window[data-win-id="local-files"]');
        await win.locator('button[data-fe-action="new-file"]').click();
        const input = win.locator('.fe-create-bar input');
        await input.fill(feFile);
        await win.locator('button[data-fe-action="create-confirm"]').click();
        await win.locator('.fe-file-path', { hasText: feFile }).waitFor({ timeout: 15_000 });
        const cm = win.locator('.cm-content').first();
        await cm.waitFor({ state: 'visible', timeout: 15_000 });
        await cm.click();
        await peerA.page.keyboard.type(`# Deep Explorer Sync ${tag}\nWritten by Peer A`);
        await win.locator('button[data-fe-action="save"]').click();
        await win.locator('.fe-file-sub', { hasText: /Saved|text\/markdown/i }).waitFor({ timeout: 15_000 });
        return { actorMs: Math.round(performance.now() - t0) };
      },
      { budgetMs: 4000 },
    );

    await measure(
      'files.3_peerB_open_and_read_peerA_file',
      peerB,
      null,
      async (t0) => {
        await clickDock(peerB, '#open-files');
        const win = peerB.page.locator('.wm-window[data-win-id="local-files"]');
        await win.waitFor({ state: 'visible', timeout: 15_000 });
        await win.locator('.fe-filter').fill(feFile);
        const row = win.locator('.fe-node', { hasText: feFile }).first();
        await row.waitFor({ state: 'visible', timeout: 15_000 });
        await row.click();
        await win.locator('.cm-content', { hasText: `Deep Explorer Sync ${tag}` }).waitFor({ timeout: 15_000 });
        return { actorMs: Math.round(performance.now() - t0) };
      },
      { budgetMs: 4000 },
    );

    await measure(
      'files.4_peerB_edit_and_peerA_sees_update',
      peerB,
      peerA,
      async (t0) => {
        const winB = peerB.page.locator('.wm-window[data-win-id="local-files"]');
        const cmB = winB.locator('.cm-content').first();
        await cmB.click();
        await peerB.page.keyboard.press('End');
        await peerB.page.keyboard.press('Enter');
        await peerB.page.keyboard.type(`Edited by Peer B ${tag}`);
        await winB.locator('button[data-fe-action="save"]').click();
        await winB.locator('button[data-fe-action="save"]:disabled').waitFor({ timeout: 15_000 });
        const actorMs = Math.round(performance.now() - t0);
        const winA = peerA.page.locator('.wm-window[data-win-id="local-files"]');
        await winA.locator('button[data-fe-action="refresh"]').click();
        await winA.locator('.fe-node', { hasText: feFile }).first().click().catch(() => {});
        await winA.locator('.cm-content', { hasText: `Edited by Peer B ${tag}` }).waitFor({ timeout: 15_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      },
      { budgetMs: 4000 },
    );

    await measure(
      'files.5_open_live_preview_from_explorer',
      peerA,
      null,
      async (t0) => {
        const winA = peerA.page.locator('.wm-window[data-win-id="local-files"]');
        await winA.locator('.fe-filter').fill('app');
        const appFile = winA.locator('.fe-node').filter({ hasText: /index\.html|page\.tsx|app\.js/i }).first();
        if (await appFile.isVisible().catch(() => false)) {
          await appFile.click();
          const prevBtn = winA.locator('button[data-fe-action="live-preview"]');
          if (await prevBtn.isVisible().catch(() => false)) {
            await prevBtn.click();
          } else {
            await clickDock(peerA, '#open-preview');
          }
        } else {
          await clickDock(peerA, '#open-preview');
        }
        const prevWin = peerA.page.locator('.wm-window[data-win-id="local-preview"]');
        await prevWin.waitFor({ state: 'visible', timeout: 15_000 });
        const frame = prevWin.frameLocator('iframe').first();
        await frame.locator('#inc, h1, h2, body').first().waitFor({ state: 'visible', timeout: 20_000 });
        return { actorMs: Math.round(performance.now() - t0) };
      },
      { budgetMs: 5000 },
    );

    await measure('files.6_live_preview_5_stacked_interactions', peerA, null, async (t0) => {
      const prevWin = peerA.page.locator('.wm-window[data-win-id="local-preview"]');
      const frame = prevWin.frameLocator('iframe').first();
      const inc = frame.locator('#inc').first();
      if (await inc.isVisible().catch(() => false)) {
        for (let i = 1; i <= 5; i++) {
          await inc.click();
          await frame.locator(`#inc:has-text("Clicks: ${i}")`).waitFor({ timeout: 5_000 });
        }
        return { actorMs: Math.round(performance.now() - t0), note: '5 clicks verified (Clicks: 5)' };
      }
      return { actorMs: Math.round(performance.now() - t0), note: 'rendered without #inc counter' };
    });

    await closeWindowIfOpen(peerA, 'local-files');
    await closeWindowIfOpen(peerA, 'local-preview');
    await closeWindowIfOpen(peerB, 'local-files');
  }

  // =========================================================================
  // 8. PYTHON NOTEBOOK (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('notebook')) {
    console.log('\n=== GROUP 8: Python Notebook (6 Stacked Peer A <-> Peer B Interactions) ===');
    let nbId: string | null = null;
    await measure(
      'notebook.1_open_shared',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-notebook');
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="notebook"]').last();
        await winA.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await winA.getAttribute('data-win-id');
        nbId = foundId;
        await winA.frameLocator('iframe[title="Notebook"]').first().locator('.cell').first().waitFor({ state: 'visible', timeout: 25_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
        const winB = await focusWindow(peerB, foundId!);
        await winB.frameLocator('iframe[title="Notebook"]').first().locator('.cell').first().waitFor({ state: 'visible', timeout: 25_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      },
      { budgetMs: 6000 },
    );

    if (nbId) {
      const activeNbId = nbId;
      const nbFrame = (p: PeerHandle) => p.page.locator(`.wm-window[data-win-id="${activeNbId}"]`).frameLocator('iframe[title="Notebook"]').first();
      const runCellById = (actor: PeerHandle, obs: PeerHandle, cellId: string, expectRx: RegExp, budget = targetMs) =>
        measure(
          `notebook.run_${cellId}_${actor.label}`,
          actor,
          obs,
          async (t0) => {
            const fA = nbFrame(actor);
            const fB = nbFrame(obs);
            const cellA = fA.locator(`.cell[data-id="${cellId}"]`);
            await cellA.locator('.cm-content').click();
            await cellA.locator('.cm-content').press('Shift+Enter');
            try {
              await cellA.locator('.outputs').filter({ hasText: expectRx }).waitFor({ timeout: 60_000 });
            } catch (err) {
              const note = await cellA.locator('.note').innerText().catch(() => '');
              const out = await cellA.locator('.outputs').innerText().catch(() => '');
              const banner = await fA.locator('.banner, #banner').innerText().catch(() => '');
              throw new Error(
                `[cell=${cellId} actor=${actor.label} note=${JSON.stringify(note)} out=${JSON.stringify(out.slice(0, 120))} banner=${JSON.stringify(banner.slice(0, 120))}] ${String((err as Error).message ?? err).split('\n')[0]}`,
              );
            }
            const actorMs = Math.round(performance.now() - t0);
            await fB.locator(`.cell[data-id="${cellId}"] .outputs`).filter({ hasText: expectRx }).waitFor({ timeout: 30_000 });
            const peerMs = Math.round(performance.now() - t0);
            return { actorMs, peerMs };
          },
          { budgetMs: budget },
        );

      await runCellById(peerA, peerB, 'load', /^6$/u, 15_000);
      await runCellById(peerB, peerA, 'regions', /APAC/u, 6000);
      await measure(
        'notebook.4_peerA_run_walk_setup',
        peerA,
        peerB,
        async (t0) => {
          const fA = nbFrame(peerA);
          const fB = nbFrame(peerB);
          await fA.locator('.cell[data-id="walk-setup"] .cm-content').click();
          await fA.locator('.cell[data-id="walk-setup"] .cm-content').press('Shift+Enter');
          await fA.locator('.cell[data-id="walk-setup"] .prompt', { hasText: /\[3\]:/u }).waitFor({ timeout: 30_000 });
          const actorMs = Math.round(performance.now() - t0);
          await fB.locator('.cell[data-id="walk-setup"] .prompt', { hasText: /\[3\]:/u }).waitFor({ timeout: 25_000 });
          const peerMs = Math.round(performance.now() - t0);
          return { actorMs, peerMs };
        },
        { budgetMs: 4000 },
      );
      await runCellById(peerA, peerB, 'walk', /25 steps/u, 4000);
      await runCellById(peerB, peerA, 'walk', /50 steps/u, 4000);
      await measure(
        'notebook.6_peerA_add_custom_cell',
        peerA,
        peerB,
        async (t0) => {
          const fA = nbFrame(peerA);
          const fB = nbFrame(peerB);
          await fA.getByRole('button', { name: '+ Code' }).click();
          const ed = fA.locator('.cell.selected .cm-content').first();
          await ed.click();
          await ed.pressSequentially(`print("nb-stacked-${tag}", len(path))`);
          await ed.press('Shift+Enter');
          await fA.locator('.outputs', { hasText: `nb-stacked-${tag}` }).first().waitFor({ timeout: 30_000 });
          const actorMs = Math.round(performance.now() - t0);
          await fB.locator('.outputs', { hasText: `nb-stacked-${tag}` }).first().waitFor({ timeout: 25_000 });
          const peerMs = Math.round(performance.now() - t0);
          return { actorMs, peerMs };
        },
        { budgetMs: 4000 },
      );

      await closeWindowIfOpen(peerA, activeNbId);
    }
  }

  // =========================================================================
  // 9. EXCALIDRAW (6 STACKED PEER A <-> PEER B DRAWING INTERACTIONS)
  // =========================================================================
  if (want('excalidraw')) {
    console.log('\n=== GROUP 9: Excalidraw (6 Stacked Peer A <-> Peer B Interactions) ===');
    let exId: string | null = null;
    await measure(
      'excalidraw.1_open_shared',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-excalidraw');
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="excalidraw"]').last();
        await winA.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await winA.getAttribute('data-win-id');
        exId = foundId;
        await winA.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 30_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
        const winB = await focusWindow(peerB, foundId!);
        await winB.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 30_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      },
      { budgetMs: 8000 },
    );

    if (exId) {
      const activeExId = exId;
      const readHistoryCount = async (p: PeerHandle): Promise<number> => {
        const txt = await p.page.locator(`.wm-window[data-win-id="${activeExId}"] .local-history output`).innerText().catch(() => '0 / 0');
        const m = /(\d+)\s*\/\s*(\d+)/u.exec(txt);
        return m ? Number(m[2]) : 0;
      };
      const drawStroke = (stepName: string, actor: PeerHandle, obs: PeerHandle, toolKey: string, x1: number, y1: number, x2: number, y2: number) =>
        measure(
          stepName,
          actor,
          obs,
          async (t0) => {
            const beforeCount = await readHistoryCount(actor);
            const winA = await focusWindow(actor, activeExId);
            const canvas = winA.frameLocator('iframe').first().locator('canvas.interactive, canvas').last();
            const box = await canvas.boundingBox();
            if (!box) throw new Error('Excalidraw canvas boundingBox null');
            // Click clear right-hand canvas area & press Escape to deselect any previous shape
            // (closing Excalidraw's left Properties panel) before picking the next tool.
            await actor.page.mouse.click(box.x + box.width * 0.88, box.y + box.height * 0.18);
            await actor.page.keyboard.press('Escape');
            await actor.page.keyboard.press(toolKey);
            await actor.page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
            await actor.page.mouse.down();
            await actor.page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 6 });
            await actor.page.mouse.up();
            try {
              await actor.page.waitForFunction(
                ({ id, prev }) => {
                  const out = document.querySelector(`.wm-window[data-win-id="${id}"] .local-history output`)?.textContent ?? '';
                  const m = /(\d+)\s*\/\s*(\d+)/u.exec(out);
                  return Boolean(m && Number(m[2]) > prev);
                },
                { id: activeExId, prev: beforeCount },
                { timeout: 15_000 },
              );
            } catch (err) {
              const detail = await winA.locator('.local-detail').innerText().catch(() => '');
              const hist = await winA.locator('.local-history output').innerText().catch(() => '');
              const st = await winA
                .frameLocator('iframe')
                .first()
                .locator('canvas')
                .first()
                .evaluate(() => {
                  const api = (window as unknown as { excalidrawAPI?: { getSceneElements?: () => unknown[]; getAppState?: () => { activeTool?: { type?: string } } } }).excalidrawAPI;
                  return {
                    els: api?.getSceneElements?.()?.length,
                    tool: api?.getAppState?.()?.activeTool?.type,
                  };
                })
                .catch(() => null);
              throw new Error(`${(err as Error).message} [hist=${hist} before=${beforeCount} detail=${JSON.stringify(detail)} st=${JSON.stringify(st)}]`);
            }
            const actorMs = Math.round(performance.now() - t0);
            const newCount = await readHistoryCount(actor);
            await obs.page.waitForFunction(
              ({ id, wantCount }) => {
                const out = document.querySelector(`.wm-window[data-win-id="${id}"] .local-history output`)?.textContent ?? '';
                const m = /(\d+)\s*\/\s*(\d+)/u.exec(out);
                return Boolean(m && Number(m[2]) >= wantCount);
              },
              { id: activeExId, wantCount: newCount },
              { timeout: 15_000 },
            );
            const peerMs = Math.round(performance.now() - t0);
            return { actorMs, peerMs, note: `history=${newCount}` };
          },
          { budgetMs: 4000 },
        );

      await drawStroke('excalidraw.2_peerA_rect', peerA, peerB, '2', 0.36, 0.25, 0.50, 0.40);
      await drawStroke('excalidraw.3_peerB_ellipse', peerB, peerA, '4', 0.56, 0.25, 0.72, 0.40);
      await drawStroke('excalidraw.4_peerA_diamond', peerA, peerB, '3', 0.36, 0.50, 0.50, 0.66);
      await drawStroke('excalidraw.5_peerB_arrow', peerB, peerA, '5', 0.50, 0.33, 0.56, 0.33);
      await drawStroke('excalidraw.6_peerA_freehand', peerA, peerB, '7', 0.60, 0.52, 0.78, 0.68);
      await closeWindowIfOpen(peerA, activeExId);
    }
  }

  // =========================================================================
  // 10. GAME OF LIFE (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('life')) {
    console.log('\n=== GROUP 10: Game of Life (6 Stacked Peer A <-> Peer B Interactions) ===');
    let lifeId: string | null = null;
    await measure(
      'life.1_open_shared_no_lobby',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-life');
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="life"]').last();
        await winA.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await winA.getAttribute('data-win-id');
        lifeId = foundId;
        await winA.locator('canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
        const winB = await focusWindow(peerB, foundId!);
        await winB.locator('canvas').first().waitFor({ state: 'visible', timeout: 20_000 });
        const peerMs = Math.round(performance.now() - t0);
        const overlay = await winA.locator('.sim-overlay:visible').count();
        return { actorMs, peerMs, note: `overlayCount=${overlay}` };
      },
      { budgetMs: 4000 },
    );

    if (lifeId) {
      const activeLifeId = lifeId;
      const readGen = async (p: PeerHandle): Promise<number | null> => {
        const txt = await p.page.locator(`.wm-window[data-win-id="${activeLifeId}"]`).innerText().catch(() => '');
        const m = /(?:Generation|Gen|Tick)\s*[:#]?\s*(\d+)/iu.exec(txt);
        return m ? Number(m[1]) : null;
      };
      const paintLife = (name: string, actor: PeerHandle, obs: PeerHandle, x1: number, y1: number, x2: number, y2: number) =>
        measure(name, actor, obs, async (t0) => {
          const winA = await focusWindow(actor, activeLifeId);
          const canvas = winA.locator('canvas').first();
          const box = await canvas.boundingBox();
          if (!box) throw new Error('Life canvas missing');
          await actor.page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
          await actor.page.mouse.down();
          await actor.page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 6 });
          await actor.page.mouse.up();
          await actor.page.waitForTimeout(250);
          return { actorMs: Math.round(performance.now() - t0), peerMs: Math.round(performance.now() - t0) };
        });

      await paintLife('life.2_peerA_paint_cells', peerA, peerB, 0.30, 0.35, 0.50, 0.55);
      await paintLife('life.3_peerB_paint_cells', peerB, peerA, 0.55, 0.35, 0.70, 0.55);
      await measure(
        'life.4_peerA_play_stream_peerB',
        peerA,
        peerB,
        async (t0) => {
          const winA = await focusWindow(peerA, activeLifeId);
          const playBtn = winA.locator('button').filter({ hasText: /^Play$|^Resume$/i }).first();
          if (await playBtn.isVisible().catch(() => false)) await playBtn.click();
          const g1 = await readGen(peerB);
          await peerB.page.waitForTimeout(2000);
          const g2 = await readGen(peerB);
          if (g1 != null && g2 != null && g2 <= g1) throw new Error(`Peer B generation stuck: ${g1} -> ${g2}`);
          return { actorMs: Math.round(performance.now() - t0), note: `peerB gen ${g1}->${g2}` };
        },
        { budgetMs: 4000 },
      );
      await measure('life.5_peerB_pause', peerB, peerA, async (t0) => {
        const winB = await focusWindow(peerB, activeLifeId);
        const pauseBtn = winB.locator('button').filter({ hasText: /^Pause$/i }).first();
        if (await pauseBtn.isVisible().catch(() => false)) await pauseBtn.click();
        await peerA.page.waitForTimeout(400);
        return { actorMs: Math.round(performance.now() - t0) };
      });
      await measure('life.6_peerA_step_or_resume', peerA, peerB, async (t0) => {
        const winA = await focusWindow(peerA, activeLifeId);
        const gBefore = await readGen(peerB);
        const stepBtn = winA.locator('button').filter({ hasText: /^Step$|^Play$|^Resume$/i }).first();
        if (await stepBtn.isVisible().catch(() => false)) await stepBtn.click();
        await peerB.page.waitForTimeout(600);
        const gAfter = await readGen(peerB);
        return { actorMs: Math.round(performance.now() - t0), note: `gen ${gBefore}->${gAfter}` };
      });
      await closeWindowIfOpen(peerA, activeLifeId);
    }
  }

  // =========================================================================
  // 11. CHESS (6 STACKED PEER A <-> PEER B AUTO-SEAT & MOVES)
  // =========================================================================
  if (want('chess')) {
    console.log('\n=== GROUP 11: Chess (6 Stacked Peer A <-> Peer B Auto-Seat & Moves) ===');
    let chessId: string | null = null;
    await measure(
      'chess.1_open_and_auto_seats',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-chess');
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="chess"]').last();
        await winA.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await winA.getAttribute('data-win-id');
        chessId = foundId;
        const frameA = winA.frameLocator('iframe[title="Chess"]').first();
        await frameA.locator('#board rect[data-square="d7"]').waitFor({ state: 'visible', timeout: 25_000 });
        // Peer A auto-claims White (slot 0)
        await frameA.locator('#seats .seat[data-slot="0"][data-state="mine"]').waitFor({ timeout: 15_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
        const winB = await focusWindow(peerB, foundId!);
        const frameB = winB.frameLocator('iframe[title="Chess"]').first();
        await frameB.locator('#board rect[data-square="d7"]').waitFor({ state: 'visible', timeout: 25_000 });
        // Peer B auto-claims Black (slot 1)!
        await frameB.locator('#seats .seat[data-slot="1"][data-state="mine"]').waitFor({ timeout: 15_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs, note: 'auto-seats White(A)+Black(B)' };
      },
      { budgetMs: 6000 },
    );

    if (chessId) {
      const activeChessId = chessId;
      const chessMove = (name: string, actor: PeerHandle, obs: PeerHandle, from: string, to: string, expectMoveText: RegExp) =>
        measure(name, actor, obs, async (t0) => {
          const fA = (await focusWindow(actor, activeChessId)).frameLocator('iframe[title="Chess"]').first();
          const fB = (await focusWindow(obs, activeChessId)).frameLocator('iframe[title="Chess"]').first();
          await fA.locator(`#board rect[data-square="${from}"]`).click();
          await fA.locator(`#board rect[data-square="${to}"]`).click();
          await fA.locator('#moves .m.last', { hasText: expectMoveText }).waitFor({ timeout: 15_000 });
          const actorMs = Math.round(performance.now() - t0);
          await fB.locator('#moves .m.last', { hasText: expectMoveText }).waitFor({ timeout: 15_000 });
          const peerMs = Math.round(performance.now() - t0);
          return { actorMs, peerMs, note: `${from}->${to}` };
        });

      // Demo position: Two Knights Defense after 4.Ng5 (Black to move)
      await chessMove('chess.2_peerB_black_d7d5', peerB, peerA, 'd7', 'd5', /d5/u);
      await chessMove('chess.3_peerA_white_e4d5', peerA, peerB, 'e4', 'd5', /exd5/u);
      await chessMove('chess.4_peerB_black_c6a5', peerB, peerA, 'c6', 'a5', /Na5/u);
      await chessMove('chess.5_peerA_white_c4b5', peerA, peerB, 'c4', 'b5', /Bb5/u);
      await chessMove('chess.6_peerB_black_c7c6', peerB, peerA, 'c7', 'c6', /c6/u);
      await closeWindowIfOpen(peerA, activeChessId);
    }
  }

  // =========================================================================
  // 12. FREEDOOM (6 STACKED PEER A <-> PEER B AUTO-SEAT & GAMEPLAY)
  // =========================================================================
  if (want('freedoom')) {
    console.log('\n=== GROUP 12: Freedoom (6 Stacked Peer A <-> Peer B Auto-Seat & Gameplay) ===');
    let doomId: string | null = null;
    await measure(
      'freedoom.1_open_and_start_overlay',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-freedoom');
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="freedoom"]').last();
        await winA.waitFor({ state: 'attached', timeout: 35_000 });
        const foundId = await winA.getAttribute('data-win-id');
        doomId = foundId;
        await winA.locator('canvas').first().waitFor({ state: 'visible', timeout: 40_000 });
        const startBtn = winA.locator('[data-sim="play"]:visible').first();
        if (await startBtn.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)) await startBtn.click();
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 25_000 });
        const winB = await focusWindow(peerB, foundId!);
        await winB.locator('canvas').first().waitFor({ state: 'visible', timeout: 40_000 });
        const joinBtnB = winB.locator('[data-sim="play"]:visible').first();
        if (await joinBtnB.waitFor({ state: 'visible', timeout: 8_000 }).then(() => true, () => false)) await joinBtnB.click();
        await winB.locator('.sim-overlay').waitFor({ state: 'hidden', timeout: 10_000 }).catch(() => {});
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      },
      { budgetMs: 15_000 },
    );

    if (doomId) {
      const activeDoomId = doomId;
      const doomInput = (name: string, actor: PeerHandle, key: string, holdMs = 180) =>
        measure(name, actor, null, async (t0) => {
          const win = await focusWindow(actor, activeDoomId);
          await win.locator('canvas').first().click({ position: { x: 120, y: 120 } });
          await actor.page.keyboard.down(key);
          await actor.page.waitForTimeout(holdMs);
          await actor.page.keyboard.up(key);
          return { actorMs: Math.round(performance.now() - t0), note: `key=${key}` };
        });
      await doomInput('freedoom.2_peerA_forward', peerA, 'ArrowUp');
      await doomInput('freedoom.3_peerB_turn', peerB, 'ArrowRight');
      await doomInput('freedoom.4_peerA_fire', peerA, 'Control');
      await doomInput('freedoom.5_peerB_forward', peerB, 'ArrowUp');
      await doomInput('freedoom.6_peerA_use', peerA, 'Space');
      await closeWindowIfOpen(peerA, activeDoomId);
    }
  }

  // =========================================================================
  // 13. PUZZLES (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('puzzles')) {
    console.log('\n=== GROUP 13: Puzzles (6 Stacked Peer A <-> Peer B Interactions) ===');
    let puzId: string | null = null;
    await measure(
      'puzzles.1_picker_and_fifteen_open',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-puzzles');
        const picker = peerA.page.locator('.wm-window').filter({ has: peerA.page.locator('.puzzle-picker') }).last();
        await picker.waitFor({ state: 'visible', timeout: 15_000 });
        await picker.locator('button[data-puzzle="fifteen"]').first().click();
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="fifteen"]').last();
        await winA.waitFor({ state: 'attached', timeout: 25_000 });
        const foundId = await winA.getAttribute('data-win-id');
        puzId = foundId;
        await winA.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 25_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
        const winB = await focusWindow(peerB, foundId!);
        await winB.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 25_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      },
      { budgetMs: 6000 },
    );

    if (puzId) {
      const activePuzId = puzId;
      const readHist = async (p: PeerHandle): Promise<number> => {
        const txt = await p.page.locator(`.wm-window[data-win-id="${activePuzId}"] .local-history output`).innerText().catch(() => '0 / 0');
        const m = /(\d+)\s*\/\s*(\d+)/u.exec(txt);
        return m ? Number(m[2]) : 0;
      };
      const puzzleKey = (name: string, actor: PeerHandle, obs: PeerHandle, keys: string[]) =>
        measure(name, actor, obs, async (t0) => {
          const before = await readHist(actor);
          const winA = await focusWindow(actor, activePuzId);
          const canvas = winA.frameLocator('iframe').first().locator('canvas').first();
          await canvas.click();
          for (const k of keys) {
            await actor.page.keyboard.press(k);
            await actor.page.waitForTimeout(80);
            if ((await readHist(actor)) > before) break;
          }
          await actor.page.waitForFunction(
            ({ id, prev }) => {
              const out = document.querySelector(`.wm-window[data-win-id="${id}"] .local-history output`)?.textContent ?? '';
              const m = /(\d+)\s*\/\s*(\d+)/u.exec(out);
              return Boolean(m && Number(m[2]) > prev);
            },
            { id: activePuzId, prev: before },
            { timeout: 10_000 },
          );
          const actorMs = Math.round(performance.now() - t0);
          const after = await readHist(actor);
          await obs.page.waitForFunction(
            ({ id, wantCount }) => {
              const out = document.querySelector(`.wm-window[data-win-id="${id}"] .local-history output`)?.textContent ?? '';
              const m = /(\d+)\s*\/\s*(\d+)/u.exec(out);
              return Boolean(m && Number(m[2]) >= wantCount);
            },
            { id: activePuzId, wantCount: after },
            { timeout: 15_000 },
          );
          const peerMs = Math.round(performance.now() - t0);
          return { actorMs, peerMs, note: `moves=${after}` };
        });

      // Try all 4 directions if needed so whichever tile is adjacent to blank always makes a valid move
      await puzzleKey('puzzles.2_peerA_move1', peerA, peerB, ['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight']);
      await puzzleKey('puzzles.3_peerB_move2', peerB, peerA, ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']);
      await puzzleKey('puzzles.4_peerA_move3', peerA, peerB, ['ArrowDown', 'ArrowUp', 'ArrowRight', 'ArrowLeft']);
      await puzzleKey('puzzles.5_peerB_move4', peerB, peerA, ['ArrowRight', 'ArrowLeft', 'ArrowDown', 'ArrowUp']);
      await puzzleKey('puzzles.6_peerA_move5', peerA, peerB, ['ArrowUp', 'ArrowLeft', 'ArrowDown', 'ArrowRight']);
      await closeWindowIfOpen(peerA, activePuzId);
    }
  }

  // =========================================================================
  // 14. NETHACK (6 STACKED PEER A <-> PEER B TURNS)
  // =========================================================================
  if (want('nethack')) {
    console.log('\n=== GROUP 14: NetHack (6 Stacked Peer A <-> Peer B Turns) ===');
    let nhId: string | null = null;
    await measure(
      'nethack.1_open_shared',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-nethack');
        const winA = peerA.page.locator('.wm-window.shared[data-app-name="nethack"]').last();
        await winA.waitFor({ state: 'attached', timeout: 30_000 });
        const foundId = await winA.getAttribute('data-win-id');
        nhId = foundId;
        await winA.locator('iframe').first().waitFor({ state: 'visible', timeout: 30_000 });
        await winA.frameLocator('iframe').first().locator('body').waitFor({ state: 'attached', timeout: 30_000 });
        const actorMs = Math.round(performance.now() - t0);
        await peerB.page.locator(`.wm-window[data-win-id="${foundId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
        const winB = await focusWindow(peerB, foundId!);
        const startBtn = winB.locator('button:has-text("Start in this window")').first();
        if (await startBtn.isVisible().catch(() => false)) await startBtn.click().catch(() => {});
        await winB.locator('iframe').first().waitFor({ state: 'visible', timeout: 30_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      },
      { budgetMs: 8000 },
    );

    if (nhId) {
      const activeNhId = nhId;
      const nhTurn = (name: string, actor: PeerHandle, key: string) =>
        measure(name, actor, null, async (t0) => {
          const win = await focusWindow(actor, activeNhId);
          await win.locator('iframe').first().click();
          await actor.page.keyboard.press(key);
          await actor.page.waitForTimeout(300);
          return { actorMs: Math.round(performance.now() - t0), note: `key=${key}` };
        });
      await nhTurn('nethack.2_peerA_turn1', peerA, 'l');
      await nhTurn('nethack.3_peerB_turn2', peerB, 'h');
      await nhTurn('nethack.4_peerA_turn3', peerA, 'j');
      await nhTurn('nethack.5_peerB_turn4', peerB, 'k');
      await nhTurn('nethack.6_peerA_wait', peerA, '.');
      await closeWindowIfOpen(peerA, activeNhId);
    }
  }

  // =========================================================================
  // 15. ROOM CHAT + PROCESS MANAGER (6 STACKED PEER A <-> PEER B INTERACTIONS)
  // =========================================================================
  if (want('chat')) {
    console.log('\n=== GROUP 15: Room Chat & Process Manager (6 Stacked Peer A <-> Peer B Interactions) ===');
    await measure(
      'chat.1_open_both_peers',
      peerA,
      peerB,
      async (t0) => {
        await clickDock(peerA, '#open-room-chat');
        await clickDock(peerB, '#open-room-chat');
        const inputA = peerA.page
          .locator('textarea, input[placeholder*="message" i], [contenteditable="true"]')
          .filter({ hasNot: peerA.page.locator('.xterm-helper-textarea') })
          .last();
        await inputA.waitFor({ state: 'visible', timeout: 15_000 });
        const actorMs = Math.round(performance.now() - t0);
        const inputB = peerB.page
          .locator('textarea, input[placeholder*="message" i], [contenteditable="true"]')
          .filter({ hasNot: peerB.page.locator('.xterm-helper-textarea') })
          .last();
        await inputB.waitFor({ state: 'visible', timeout: 15_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      },
      { budgetMs: 5000 },
    );

    const sendChat = (name: string, actor: PeerHandle, obs: PeerHandle, text: string) =>
      measure(name, actor, obs, async (t0) => {
        const box = actor.page
          .locator('textarea:visible, input[placeholder*="message" i]:visible')
          .filter({ hasNot: actor.page.locator('.xterm-helper-textarea') })
          .last();
        await box.fill(text);
        const sendBtn = actor.page.locator('button[aria-label="Send message"]:visible, button.send-btn:visible').last();
        if (await sendBtn.isVisible().catch(() => false)) await sendBtn.click();
        else await box.press('Enter');
        await actor.page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 });
        const actorMs = Math.round(performance.now() - t0);
        await obs.page.getByText(text, { exact: false }).first().waitFor({ timeout: 15_000 });
        const peerMs = Math.round(performance.now() - t0);
        return { actorMs, peerMs };
      });

    await sendChat('chat.2_peerA_msg1', peerA, peerB, `hello-from-A-1-${tag}`);
    await sendChat('chat.3_peerB_msg2', peerB, peerA, `reply-from-B-2-${tag}`);
    await sendChat('chat.4_peerA_msg3', peerA, peerB, `stacked-from-A-3-${tag}`);
    await sendChat('chat.5_peerB_msg4', peerB, peerA, `stacked-from-B-4-${tag}`);
    await sendChat('chat.6_peerA_msg5', peerA, peerB, `final-from-A-5-${tag}`);

    // Close Room Chat modal on both peers so the desktop dock & topbar are unobstructed
    await peerA.page.keyboard.press('Escape').catch(() => {});
    await peerB.page.keyboard.press('Escape').catch(() => {});
    await peerA.page.waitForTimeout(150);

    await measure('procs.1_open_and_list', peerA, null, async (t0) => {
      await clickDock(peerA, '#open-procs');
      const win = peerA.page.locator('.wm-window[data-win-id="local-procs"]');
      await win.waitFor({ state: 'visible', timeout: 15_000 });
      const rows = await win.locator('table.proc-table tbody tr').count();
      return { actorMs: Math.round(performance.now() - t0), note: `rows=${rows}` };
    });
  }

  // =========================================================================
  // 16. RANDOMIZED CONCURRENT CONTENTION & ZERO-SILENT-DROP VERIFICATION
  // =========================================================================
  if (want('contention')) {
    console.log(`\n=== GROUP 16: Randomized Concurrent Contention & Zero-Silent-Drop (seed=${seed}) ===`);
    const raceTermId = await ensureSharedTerminal(peerA, peerB, { forceNew: true });

    // 16a. 5 rounds of simultaneous randomized shell submits from Peer A & Peer B into the same shared terminal
    const raceDir = `/mnt/shared/race-${tag}`;
    await measure('contention.1_shell_setup_dir', peerA, peerB, await runTermCmd(peerA, peerB, raceTermId, `mkdir -p ${raceDir} && echo RACE_READY_${tag}`, new RegExp(`RACE_READY_${tag}`, 'u'), { requirePromptAfter: true }));

    for (let r = 1; r <= 5; r++) {
      await measure(
        `contention.shell_burst_${r}`,
        peerA,
        peerB,
        async (t0) => {
          const winA = await focusWindow(peerA, raceTermId);
          const winB = await focusWindow(peerB, raceTermId);
          await winA.locator('.xterm:visible').last().click();
          await winB.locator('.xterm:visible').last().click();
          const fileA = `${raceDir}/a${r}.txt`;
          const fileB = `${raceDir}/b${r}.txt`;
          const cmdA = `echo A${r}-${tag} > ${fileA} && echo OK_A${r}_${tag}`;
          const cmdB = `echo B${r}-${tag} > ${fileB} && echo OK_B${r}_${tag}`;
          const { delayA, delayB } = await concurrentJitter(
            async () => {
              await peerA.page.keyboard.type(cmdA);
              await peerA.page.keyboard.press('Enter');
            },
            async () => {
              await peerB.page.keyboard.type(cmdB);
              await peerB.page.keyboard.press('Enter');
            },
            { minMs: 0, maxMs: 220 },
          );
          // BOTH commands must land cleanly on BOTH peers — neither may be silently dropped!
          const rxA = new RegExp(`OK_A${r}_${tag}`, 'u');
          const rxB = new RegExp(`OK_B${r}_${tag}`, 'u');
          await Promise.all([waitTermText(peerA, raceTermId, rxA, { timeout: 25_000 }), waitTermText(peerA, raceTermId, rxB, { timeout: 25_000 })]);
          const actorMs = Math.round(performance.now() - t0);
          await Promise.all([waitTermText(peerB, raceTermId, rxA, { timeout: 25_000 }), waitTermText(peerB, raceTermId, rxB, { timeout: 25_000 })]);
          const peerMs = Math.round(performance.now() - t0);
          return { actorMs, peerMs, note: `jitter=${delayA}ms/${delayB}ms both landed` };
        },
        { budgetMs: 4000 },
      );
    }

    // Verify ALL 10 files written by the 5 concurrent bursts actually persisted on VFS
    await measure('contention.shell_verify_all_10_files', peerB, peerA, await runTermCmd(peerB, peerA, raceTermId, `ls ${raceDir} | wc -l && cat ${raceDir}/a5.txt ${raceDir}/b5.txt`, /10/u, { requirePromptAfter: true }));

    // 16b. 5 rounds of simultaneous randomized Python REPL lines (zero silent drops!)
    const pyRace = await measure('contention.python_launch', peerA, peerB, await runTermCmd(peerA, peerB, raceTermId, 'python3', />>>(?:\s|$)/u, { timeout: 45_000, checkFromEnd: false }), { budgetMs: 6000 });
    if (!pyRace.failed) {
      for (let r = 1; r <= 5; r++) {
        await measure(
          `contention.python_burst_${r}`,
          peerA,
          peerB,
          async (t0) => {
            const winA = await focusWindow(peerA, raceTermId);
            const winB = await focusWindow(peerB, raceTermId);
            await winA.locator('.xterm:visible').last().click();
            await winB.locator('.xterm:visible').last().click();
            const tokA = `PYA${r}_${tag}`;
            const tokB = `PYB${r}_${tag}`;
            const { delayA, delayB } = await concurrentJitter(
              async () => {
                await peerA.page.keyboard.type(`pa${r}=${r * 10}; print("${tokA}", pa${r})`);
                await peerA.page.keyboard.press('Enter');
              },
              async () => {
                await peerB.page.keyboard.type(`pb${r}=${r * 100}; print("${tokB}", pb${r})`);
                await peerB.page.keyboard.press('Enter');
              },
              { minMs: 0, maxMs: 200 },
            );
            const rxA = new RegExp(`${tokA}\\s+${r * 10}`, 'u');
            const rxB = new RegExp(`${tokB}\\s+${r * 100}`, 'u');
            const burstTimeout = r === 1 ? 45_000 : 25_000;
            await Promise.all([waitTermText(peerA, raceTermId, rxA, { timeout: burstTimeout }), waitTermText(peerA, raceTermId, rxB, { timeout: burstTimeout })]);
            const actorMs = Math.round(performance.now() - t0);
            await Promise.all([waitTermText(peerB, raceTermId, rxA, { timeout: burstTimeout }), waitTermText(peerB, raceTermId, rxB, { timeout: burstTimeout })]);
            const peerMs = Math.round(performance.now() - t0);
            return { actorMs, peerMs, note: `jitter=${delayA}ms/${delayB}ms both evaluated` };
          },
          { budgetMs: 4000 },
        );
      }
      // Verify BOTH peers' variables exist together in the single converged Python interpreter!
      await measure('contention.python_verify_all_10_vars', peerA, peerB, await runTermCmd(peerA, peerB, raceTermId, 'pa1+pa2+pa3+pa4+pa5 + pb1+pb2+pb3+pb4+pb5', /1650/u));
      const winA = peerA.page.locator(`.wm-window[data-win-id="${raceTermId}"]`);
      await winA.locator('.xterm:visible').last().click();
      await peerA.page.keyboard.type('exit()');
      await peerA.page.keyboard.press('Enter');
      await winA.locator('.shell-quickbar', { hasText: 'is running' }).waitFor({ state: 'hidden', timeout: 20_000 }).catch(() => {});
    }
    await closeWindowIfOpen(peerA, raceTermId);

    // 16c. 5 rounds of simultaneous randomized Room Chat bursts (10 messages, zero drops)
    await clickDock(peerA, '#open-room-chat');
    await clickDock(peerB, '#open-room-chat');
    for (let r = 1; r <= 5; r++) {
      await measure(
        `contention.chat_burst_${r}`,
        peerA,
        peerB,
        async (t0) => {
          const mA = `race-chat-A${r}-${tag}`;
          const mB = `race-chat-B${r}-${tag}`;
          const { delayA, delayB } = await concurrentJitter(
            async () => {
              const box = peerA.page
                .locator('textarea:visible, input[placeholder*="message" i]:visible')
                .filter({ hasNot: peerA.page.locator('.xterm-helper-textarea') })
                .last();
              await box.fill(mA);
              const sb = peerA.page.locator('button[aria-label="Send message"]:visible, button.send-btn:visible').last();
              if (await sb.isVisible().catch(() => false)) await sb.click();
              else await box.press('Enter');
            },
            async () => {
              const box = peerB.page
                .locator('textarea:visible, input[placeholder*="message" i]:visible')
                .filter({ hasNot: peerB.page.locator('.xterm-helper-textarea') })
                .last();
              await box.fill(mB);
              const sb = peerB.page.locator('button[aria-label="Send message"]:visible, button.send-btn:visible').last();
              if (await sb.isVisible().catch(() => false)) await sb.click();
              else await box.press('Enter');
            },
            { minMs: 0, maxMs: 180 },
          );
          await Promise.all([
            peerA.page.getByText(mA, { exact: false }).first().waitFor({ timeout: 15_000 }),
            peerA.page.getByText(mB, { exact: false }).first().waitFor({ timeout: 15_000 }),
          ]);
          const actorMs = Math.round(performance.now() - t0);
          await Promise.all([
            peerB.page.getByText(mA, { exact: false }).first().waitFor({ timeout: 15_000 }),
            peerB.page.getByText(mB, { exact: false }).first().waitFor({ timeout: 15_000 }),
          ]);
          const peerMs = Math.round(performance.now() - t0);
          return { actorMs, peerMs, note: `jitter=${delayA}ms/${delayB}ms both delivered` };
        },
        { budgetMs: 3000 },
      );
    }

    await peerA.page.keyboard.press('Escape').catch(() => {});
    await peerB.page.keyboard.press('Escape').catch(() => {});

    // 16d. Concurrent Excalidraw drawing bursts (only when Excalidraw is enabled in catalog)
    const exEnabled = await peerA.page.evaluate(() => !(document.querySelector('#open-excalidraw') as HTMLElement | null)?.hidden);
    if (exEnabled) {
      await clickDock(peerA, '#open-excalidraw');
      const exWinA = peerA.page.locator('.wm-window.shared[data-app-name="excalidraw"]').last();
      await exWinA.waitFor({ state: 'attached', timeout: 25_000 });
      const raceExId = (await exWinA.getAttribute('data-win-id'))!;
      await exWinA.frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 30_000 });
      await peerB.page.locator(`.wm-window[data-win-id="${raceExId}"]`).waitFor({ state: 'attached', timeout: 20_000 });
      await focusWindow(peerB, raceExId);
      await peerB.page.locator(`.wm-window[data-win-id="${raceExId}"]`).frameLocator('iframe').first().locator('canvas').first().waitFor({ state: 'visible', timeout: 30_000 });

      const readExCount = async (p: PeerHandle): Promise<number> => {
        const txt = await p.page.locator(`.wm-window[data-win-id="${raceExId}"] .local-history output`).innerText().catch(() => '0 / 0');
        const m = /(\d+)\s*\/\s*(\d+)/u.exec(txt);
        return m ? Number(m[2]) : 0;
      };
      const drawOn = async (p: PeerHandle, toolKey: string, x1: number, y1: number, x2: number, y2: number): Promise<void> => {
        const win = await focusWindow(p, raceExId);
        const canvas = win.frameLocator('iframe').first().locator('canvas.interactive, canvas').last();
        const box = await canvas.boundingBox();
        if (!box) throw new Error('Excalidraw canvas missing');
        await p.page.mouse.click(box.x + box.width * 0.88, box.y + box.height * 0.18);
        await p.page.keyboard.press('Escape');
        await p.page.keyboard.press(toolKey);
        await p.page.mouse.move(box.x + box.width * x1, box.y + box.height * y1);
        await p.page.mouse.down();
        await p.page.mouse.move(box.x + box.width * x2, box.y + box.height * y2, { steps: 5 });
        await p.page.mouse.up();
      };
      for (let r = 1; r <= 3; r++) {
        await measure(
          `contention.excalidraw_burst_${r}`,
          peerA,
          peerB,
          async (t0) => {
            const before = await readExCount(peerA);
            const { delayA, delayB } = await concurrentJitter(
              () => drawOn(peerA, '2', 0.34 + r * 0.04, 0.22, 0.44 + r * 0.04, 0.36),
              () => drawOn(peerB, '4', 0.56 + r * 0.04, 0.48, 0.68 + r * 0.04, 0.64),
              { minMs: 0, maxMs: 220 },
            );
            // Wait for concurrent 3-way merge (delta >= 2 on BOTH peers) OR explicit visible recovery UI
            const deadline = Date.now() + 18_000;
            let afterA = before;
            let afterB = before;
            let recA = 0;
            let recB = 0;
            while (Date.now() < deadline) {
              afterA = await readExCount(peerA);
              afterB = await readExCount(peerB);
              recA = await peerA.page.locator(`.wm-window[data-win-id="${raceExId}"] button:has-text("recovered copy"):visible`).count();
              recB = await peerB.page.locator(`.wm-window[data-win-id="${raceExId}"] button:has-text("recovered copy"):visible`).count();
              if (afterA >= before + 2 && afterB >= before + 2) break;
              if (Math.max(afterA, afterB) >= before + 1 && recA + recB > 0) break;
              await peerA.page.waitForTimeout(250);
            }
            const delta = Math.min(afterA, afterB) - before;
            // Both landed & converged (delta >= 2) OR one landed + loser surfaced visible recovered copy (non-silent!)
            if (delta < 2 && recA + recB === 0) {
              throw new Error(`SILENT DROP in Excalidraw! before=${before} afterA=${afterA} afterB=${afterB} recoveredCopies=0 (jitter=${delayA}/${delayB}ms)`);
            }
            return { actorMs: Math.round(performance.now() - t0), peerMs: Math.round(performance.now() - t0), note: `jitter=${delayA}/${delayB}ms delta=${delta} (${afterA}/${afterB}) recovered=${recA + recB}` };
          },
          { budgetMs: 5000 },
        );
      }
      await closeWindowIfOpen(peerA, raceExId);
    }
  }

  for (const p of [peerA, peerB]) {
    for (const e of p.net.pageErrors) report.errors.push({ peer: p.label, kind: 'pageerror', error: e });
    for (const e of p.net.consoleErrors) report.errors.push({ peer: p.label, kind: 'console', error: e });
  }

  const total = report.results.length;
  const passed = report.results.filter((r) => r.pass).length;
  const over = report.results.filter((r) => !r.pass && !r.failed);
  const failed = report.results.filter((r) => r.failed);
  report.peakRssMiB = Math.max(peakRssMiB, sampleChildRssMiB());
  console.log(
    `\n=== DEEP 2-PEER SCORECARD: ${passed}/${total} PASS | ${over.length} OVER budget | ${failed.length} FAILED | ${report.errors.length} runtime errors | peakRSS=${report.peakRssMiB}MiB ===`,
  );
  if (failed.length) {
    console.log('FAILED:');
    for (const f of failed) console.log(`  - ${f.name}: ${f.error}`);
  }
  if (over.length) {
    console.log('OVER BUDGET:');
    for (const o of over.sort((a, b) => Math.max(b.actorMs ?? 0, b.peerMs ?? 0) - Math.max(a.actorMs ?? 0, a.peerMs ?? 0))) {
      console.log(`  - ${o.name}: actor=${o.actorMs}ms peer=${o.peerMs ?? '-'}ms (budget ${o.budgetMs}ms) ${topRpcStr(o.actor?.methods)}`);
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
  await Promise.all([peerA.context.close().catch(() => {}), peerB.context.close().catch(() => {})]);
  await Promise.all([browserA.close().catch(() => {}), browserB.close().catch(() => {})]);
}
