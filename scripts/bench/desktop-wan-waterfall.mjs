#!/usr/bin/env node
// Multi-browser WAN waterfall benchmark & profiler for Chronolog OS Desktop.
//
// Runs 2..6 isolated cold anonymous browser contexts simultaneously under CDP WAN
// emulation (default 100 ms RTT, 10 Mbps down / 4 Mbps up) and captures a full
// per-stage waterfall for realistic concurrent multi-peer interactions:
//   1. Cold multi-browser arrival & hydration
//   2. First (cold) `ls`, VFS file write + read (`echo > file && cat`), and warm `ls` + peer sync
//   3. Shared Python REPL launch (O(1) warm template fork vs cold boot), interdependent
//      multi-peer calculations while another peer resizes, and warm REPL step latency
//   4. Live Game of Life open-canvas draw & multi-browser spectator streaming (Hz + background RPC rate)
//   5. Concurrent shell command while Game of Life ticks in the background
//
// For every stage, reports:
//   - Actor paint latency & Peer B/C receive-to-paint latency (ms)
//   - Worker/MessagePort RPC count, wall time, per-method breakdown & bytes transferred
//   - CAS `/getContent` fetches (count, bytes, ms)
//   - DO / host HTTP requests (by endpoint) & WebSocket frames/bytes
//   - Main-thread Long Tasks (>50 ms) & runtime pageErrors
import { chromium } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { fixtureBrowserOptions } from '../first-app-fixture.mjs';

const { values } = parseArgs({
  options: {
    url: { type: 'string', default: 'https://chronolog-os.tendriller.site/' },
    rtt: { type: 'string', default: '100' },
    'down-mbps': { type: 'string', default: '10' },
    'up-mbps': { type: 'string', default: '4' },
    peers: { type: 'string', default: '3' },
    out: { type: 'string' },
    'skip-python': { type: 'boolean', default: false },
    'skip-life': { type: 'boolean', default: false },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log(`Usage: node scripts/bench/desktop-wan-waterfall.mjs [--url URL] [--rtt 100] [--peers 3] [--out report.json]`);
  process.exit(0);
}

const targetUrl = new URL(values.url);
const rttMs = Number(values.rtt);
const downBps = Math.round((Number(values['down-mbps']) * 1024 * 1024) / 8);
const upBps = Math.round((Number(values['up-mbps']) * 1024 * 1024) / 8);
const peerCount = Math.max(2, Math.min(6, Number(values.peers) || 3));
const isLocal = targetUrl.hostname === '127.0.0.1' || targetUrl.hostname === 'localhost' || targetUrl.hostname.endsWith('.localhost');

// Injected into every browser context before page scripts run: intercepts Chronolog's
// `chronolog/log-owner/v1` RPC messages across both Worker and MessagePort transports
// and tracks main-thread Long Tasks without modifying application code.
const WATERFALL_INIT_SCRIPT = () => {
  const PROTO = 'chronolog/log-owner/v1';
  const pending = new Map();
  const state = {
    toWorkerCount: 0,
    fromWorkerCount: 0,
    toWorkerBytes: 0,
    fromWorkerBytes: 0,
    rpcCompleted: 0,
    rpcTotalMs: 0,
    methods: Object.create(null),
    longTaskCount: 0,
    longTaskMs: 0,
    events: [],
  };

  function estimateBytes(value, depth = 0) {
    if (value == null || depth > 8) return 4;
    const t = typeof value;
    if (t === 'string') return value.length;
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
      let sum = 2;
      const keys = Object.keys(value);
      const limit = Math.min(keys.length, 256);
      for (let i = 0; i < limit; i++) {
        const k = keys[i];
        sum += k.length + estimateBytes(value[k], depth + 1);
      }
      if (keys.length > limit) sum = Math.round((sum / limit) * keys.length);
      return sum;
    }
    return 8;
  }

  function bucketOf(method) {
    return (state.methods[method] ??= { count: 0, ms: 0, maxMs: 0, reqBytes: 0, resBytes: 0 });
  }

  function methodLabel(msg) {
    const m = String(msg.method ?? 'unknown');
    if (m === 'readView.query' && Array.isArray(msg.args)) {
      const topic = String(msg.args[1] ?? '');
      const shortTopic = topic.startsWith('proc-tree/') ? 'proc-tree/*' : topic;
      const q = msg.args[2]?.query ? `:${msg.args[2].query}` : '';
      return `readView.query(${shortTopic}${q})`;
    }
    if (m === 'query' && Array.isArray(msg.args)) {
      const topic = String(msg.args[0] ?? '');
      const shortTopic = topic.startsWith('proc-tree/') ? 'proc-tree/*' : topic;
      const q = msg.args[1]?.query ? `:${msg.args[1].query}` : '';
      return `query(${shortTopic}${q})`;
    }
    return m;
  }

  function onOutbound(msg) {
    if (!msg || typeof msg !== 'object') return;
    const bytes = estimateBytes(msg);
    state.toWorkerCount += 1;
    state.toWorkerBytes += bytes;
    if (msg.protocol === PROTO && typeof msg.id === 'number' && typeof msg.method === 'string') {
      const label = methodLabel(msg);
      pending.set(msg.id, { label, start: performance.now(), reqBytes: bytes });
    }
  }

  function onInbound(msg) {
    if (!msg || typeof msg !== 'object') return;
    const bytes = estimateBytes(msg);
    state.fromWorkerCount += 1;
    state.fromWorkerBytes += bytes;
    if (msg.protocol === PROTO && typeof msg.id === 'number' && pending.has(msg.id)) {
      const rec = pending.get(msg.id);
      pending.delete(msg.id);
      const elapsed = performance.now() - rec.start;
      state.rpcCompleted += 1;
      state.rpcTotalMs += elapsed;
      const b = bucketOf(rec.label);
      b.count += 1;
      b.ms += elapsed;
      if (elapsed > b.maxMs) b.maxMs = elapsed;
      b.reqBytes += rec.reqBytes;
      b.resBytes += bytes;
      if (state.events.length < 4000) {
        state.events.push({ t: Math.round(rec.start), m: rec.label, ms: Math.round(elapsed * 10) / 10, resB: bytes });
      }
    }
  }

  function wrapPostMessage(proto) {
    const orig = proto?.postMessage;
    if (typeof orig !== 'function') return;
    proto.postMessage = function wrappedPostMessage(message, ...rest) {
      try { onOutbound(message); } catch {}
      return orig.call(this, message, ...rest);
    };
  }

  const seenInbound = new WeakSet();
  function handleMessageEvent(ev) {
    if (!ev || seenInbound.has(ev)) return;
    seenInbound.add(ev);
    try { onInbound(ev.data); } catch {}
  }

  function wrapInbound(proto) {
    const origAdd = proto?.addEventListener;
    if (typeof origAdd === 'function') {
      proto.addEventListener = function wrappedAdd(type, listener, options) {
        if (type === 'message' && listener) {
          origAdd.call(this, 'message', handleMessageEvent);
        }
        return origAdd.call(this, type, listener, options);
      };
    }
    const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'onmessage') : null;
    if (desc?.set) {
      Object.defineProperty(proto, 'onmessage', {
        configurable: true,
        enumerable: desc.enumerable,
        get: desc.get,
        set(fn) {
          if (typeof fn === 'function') {
            this.addEventListener('message', handleMessageEvent);
          }
          return desc.set.call(this, fn);
        },
      });
    }
  }

  wrapPostMessage(Worker.prototype);
  wrapInbound(Worker.prototype);
  wrapPostMessage(MessagePort.prototype);
  wrapInbound(MessagePort.prototype);

  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        state.longTaskCount += 1;
        state.longTaskMs += entry.duration;
      }
    }).observe({ type: 'longtask', buffered: true });
  } catch {}

  window.__WAN_WATERFALL__ = {
    snapshot() {
      const methods = {};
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

function classifyPath(rawUrl) {
  try {
    const p = new URL(rawUrl).pathname;
    if (p.includes('/getContent')) return 'cas:getContent';
    if (p.includes('/putContent')) return 'cas:putContent';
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

async function openInstrumentedPeer(browser, label) {
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 1380, height: 900 },
    ignoreHTTPSErrors: isLocal,
  });
  await context.addInitScript(WATERFALL_INIT_SCRIPT);
  const page = await context.newPage();
  page.setDefaultTimeout(90_000);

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
    byKind: Object.create(null),
    wsSentFrames: 0,
    wsSentBytes: 0,
    wsRecvFrames: 0,
    wsRecvBytes: 0,
    pageErrors: [],
  };

  const reqStart = new Map();
  page.on('pageerror', err => net.pageErrors.push(String(err?.message ?? err)));
  page.on('request', req => reqStart.set(req, performance.now()));
  page.on('response', async res => {
    const req = res.request();
    const started = reqStart.get(req) ?? performance.now();
    reqStart.delete(req);
    const ms = performance.now() - started;
    const kind = classifyPath(res.url());
    let bytes = Number(res.headers()['content-length'] ?? 0);
    if (!Number.isFinite(bytes) || bytes <= 0) {
      try { bytes = (await res.body()).byteLength; } catch { bytes = 0; }
    }
    net.httpCount += 1;
    net.httpBytes += bytes;
    net.httpMs += ms;
    const b = (net.byKind[kind] ??= { count: 0, bytes: 0, ms: 0 });
    b.count += 1;
    b.bytes += bytes;
    b.ms += ms;
  });

  cdp.on('Network.webSocketFrameSent', ({ response }) => {
    net.wsSentFrames += 1;
    net.wsSentBytes += response?.payloadData?.length ?? 0;
  });
  cdp.on('Network.webSocketFrameReceived', ({ response }) => {
    net.wsRecvFrames += 1;
    net.wsRecvBytes += response?.payloadData?.length ?? 0;
  });

  async function capture() {
    const worker = await page.evaluate(() => window.__WAN_WATERFALL__?.snapshot?.() ?? null).catch(() => null);
    const byKind = {};
    for (const [k, v] of Object.entries(net.byKind)) {
      byKind[k] = { count: v.count, bytes: v.bytes, ms: Math.round(v.ms) };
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

function diffCounters(before, after) {
  const byKind = {};
  const kinds = new Set([...Object.keys(before.byKind ?? {}), ...Object.keys(after.byKind ?? {})]);
  for (const k of kinds) {
    const b = before.byKind?.[k] ?? { count: 0, bytes: 0, ms: 0 };
    const a = after.byKind?.[k] ?? { count: 0, bytes: 0, ms: 0 };
    if (a.count > b.count) {
      byKind[k] = { count: a.count - b.count, bytes: a.bytes - b.bytes, ms: a.ms - b.ms };
    }
  }
  const methods = {};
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

async function bootPeer(peer) {
  const start = performance.now();
  await peer.page.goto(targetUrl.href, { waitUntil: 'domcontentloaded' });
  await peer.page.waitForFunction(() => typeof document.querySelector('#open-local-shell')?.onclick === 'function');
  const interactiveMs = Math.round(performance.now() - start);
  await peer.page.waitForFunction(
    () => performance.getEntriesByName('desktop.session-ready', 'mark').length > 0,
    { timeout: 60_000 },
  );
  const readyMs = Math.round(performance.now() - start);
  if (await peer.page.locator('#welcome-close').isVisible().catch(() => false)) {
    await peer.page.locator('#welcome-close').click().catch(() => {});
  }
  return { interactiveMs, readyMs, counters: await peer.capture() };
}

async function ensureSharedTerminal(peer, { forceNew = false } = {}) {
  const { page } = peer;
  if (await page.locator('#welcome-close').isVisible().catch(() => false)) {
    await page.locator('#welcome-close').click().catch(() => {});
  }
  await page.locator('#scope-btn-shared').click().catch(() => {});
  if (!forceNew) {
    const existing = page.locator('.wm-window.shared[data-win-kind="terminal"]').last();
    if ((await existing.count()) > 0) {
      const id = await existing.getAttribute('data-win-id');
      await existing.locator('.wm-titlebar').click().catch(() => {});
      await existing.locator('.xterm:visible').first().waitFor({ timeout: 20_000 });
      return { id, win: existing };
    }
  }
  const prevIds = await page.locator('.wm-window.shared[data-win-kind="terminal"]').evaluateAll(els => els.map(e => e.dataset.winId));
  if (!(await page.locator('#sidebar').isVisible().catch(() => false))) {
    await page.locator('#dock-toggle').click().catch(() => {});
  }
  const btn = forceNew && (await page.locator('#new-shared-shell').isVisible().catch(() => false))
    ? page.locator('#new-shared-shell')
    : page.locator('#open-local-shell');
  await btn.click();
  const id = await page.waitForFunction(old => {
    const els = [...document.querySelectorAll('.wm-window.shared[data-win-kind="terminal"]')];
    const fresh = els.find(el => !old.includes(el.dataset.winId));
    return fresh ? fresh.dataset.winId : (els.at(-1)?.dataset.winId ?? false);
  }, prevIds, { timeout: 20_000 }).then(h => h.jsonValue());
  const win = page.locator(`.wm-window[data-win-id="${id}"]`);
  await win.locator('.xterm:visible').first().waitFor({ timeout: 20_000 });
  return { id, win };
}

async function waitForWindowText(peer, winId, pattern, timeout = 35_000) {
  const win = peer.page.locator(`.wm-window[data-win-id="${winId}"]`);
  await win.waitFor({ state: 'attached', timeout });
  await win.locator('.cterm-screen, .xterm-rows').first().waitFor({ state: 'attached', timeout });
  await peer.page.waitForFunction(({ id, source, flags }) => {
    const el = document.querySelector(`.wm-window[data-win-id="${id}"]`);
    if (!el) return false;
    const re = new RegExp(source, flags);
    const screenText = [...el.querySelectorAll('.cterm-screen, .xterm-rows')].map(n => n.textContent ?? '').join('\n');
    return re.test(screenText);
  }, { id: winId, source: pattern.source, flags: pattern.flags }, { timeout });
}

async function runTerminalLine(actor, observers, winId, line, expectRegex, timeout = 45_000) {
  const win = actor.page.locator(`.wm-window[data-win-id="${winId}"]`);
  await win.locator('.xterm:visible').last().click();
  await actor.page.keyboard.type(line);
  const beforeActor = await actor.capture();
  const beforeObs = await Promise.all(observers.map(o => o.capture()));
  const t0 = performance.now();
  await actor.page.keyboard.press('Enter');
  await waitForWindowText(actor, winId, expectRegex, timeout);
  const actorMs = Math.round(performance.now() - t0);
  const peerMs = {};
  await Promise.all(observers.map(async obs => {
    await waitForWindowText(obs, winId, expectRegex, timeout);
    peerMs[obs.label] = Math.round(performance.now() - t0);
  }));
  const afterActor = await actor.capture();
  const afterObs = await Promise.all(observers.map(o => o.capture()));
  return {
    actorMs,
    peerMs,
    actor: diffCounters(beforeActor, afterActor),
    observers: Object.fromEntries(observers.map((o, i) => [o.label, diffCounters(beforeObs[i], afterObs[i])])),
  };
}

function topMethods(methods, limit = 5) {
  return Object.entries(methods ?? {})
    .sort((a, b) => b[1].ms - a[1].ms || b[1].resBytes - a[1].resBytes)
    .slice(0, limit)
    .map(([m, v]) => `${m} x${v.count} (${v.ms}ms, ${Math.round(v.resBytes / 1024)}KiB)`)
    .join(', ');
}

function printSummary(report) {
  console.log(`\n=== Chronolog OS WAN Waterfall (${report.config.url} | RTT=${report.config.rttMs}ms | Peers=${report.config.peers}) ===`);
  for (const b of report.boot) {
    console.log(
      `[boot ${b.label}] interactive=${b.interactiveMs}ms ready=${b.readyMs}ms ` +
      `http=${b.counters.httpCount} (${Math.round(b.counters.httpBytes / 1024)}KiB) ` +
      `cas=${b.counters.byKind['cas:getContent']?.count ?? 0} ` +
      `rpcs=${b.counters.worker?.rpcCompleted ?? 0} fromWorker=${Math.round((b.counters.worker?.fromWorkerBytes ?? 0) / 1024)}KiB ` +
      `longTasks=${b.counters.worker?.longTaskCount ?? 0} (${b.counters.worker?.longTaskMs ?? 0}ms)`,
    );
  }
  for (const [name, s] of Object.entries(report.scenarios)) {
    if (!s || s.skipped) {
      console.log(`[${name}] SKIPPED (${s?.reason ?? ''})`);
      continue;
    }
    if (s.actorMs !== undefined) {
      const peersStr = Object.entries(s.peerMs ?? {}).map(([k, v]) => `${k}=${v}ms`).join(' ');
      console.log(
        `[${name}] actor=${s.actorMs}ms ${peersStr} | ` +
        `rpcs=${s.actor.rpcCount} (${s.actor.rpcMs}ms, fromWorker=${Math.round(s.actor.fromWorkerBytes / 1024)}KiB) | ` +
        `http=${s.actor.httpCount} cas=${s.actor.byKind['cas:getContent']?.count ?? 0} ws=${s.actor.wsSentFrames}/${s.actor.wsRecvFrames} | ` +
        `longTasks=${s.actor.longTaskCount} (${s.actor.longTaskMs}ms)`,
      );
      const top = topMethods(s.actor.methods);
      if (top) console.log(`    top RPCs: ${top}`);
    } else if (name === 'gameOfLifeLive') {
      console.log(
        `[gameOfLifeLive] seat=${s.seat} lobbyHidden=${s.lobbyHidden} openGateOnPeer=${s.openGateOnPeer} ` +
        `peerHz=${s.peerHz} (ticks ${s.tickBefore}->${s.tickAfter} in ${s.sampleMs}ms) | ` +
        `peerBgRpcs/s=${s.peerBgRpcsPerSec} peerFromWorkerKiB/s=${s.peerFromWorkerKiBPerSec}`,
      );
      const top = topMethods(s.peerBg.methods);
      if (top) console.log(`    peer bg RPCs: ${top}`);
    }
  }
  const allErrors = report.errors;
  console.log(`[errors] total=${allErrors.length}${allErrors.length ? ' -> ' + JSON.stringify(allErrors) : ''}\n`);
}

const browser = await chromium.launch(isLocal ? fixtureBrowserOptions() : {});
const peers = [];
const report = {
  timestamp: new Date().toISOString(),
  config: { url: targetUrl.href, rttMs, downMbps: Number(values['down-mbps']), upMbps: Number(values['up-mbps']), peers: peerCount },
  boot: [],
  scenarios: {},
  errors: [],
};

try {
  // 1. Cold multi-browser arrival
  for (let i = 0; i < peerCount; i++) {
    peers.push(await openInstrumentedPeer(browser, `peer${i + 1}`));
  }
  const boots = await Promise.all(peers.map(p => bootPeer(p)));
  report.boot = boots.map((b, i) => ({ label: peers[i].label, ...b }));

  const [peerA, peerB, ...restPeers] = peers;
  const observers = [peerB, ...restPeers];

  // Focus/open a shared terminal on Peer A and ensure Peer B/C also render it
  const { id: termId } = await ensureSharedTerminal(peerA, { forceNew: true });
  await Promise.all(observers.map(obs => obs.page.locator(`.wm-window[data-win-id="${termId}"]`).waitFor({ state: 'attached', timeout: 30_000 })));

  // 2a. First (cold) ls + peer sync
  const tag = randomUUID().slice(0, 8);
  report.scenarios.coldLs = await runTerminalLine(peerA, observers, termId, 'ls', /apps|sales\.csv|README|demo/u);

  // 2b. VFS write + read + peer sync
  const probeFile = `/mnt/shared/.wan-probe-${tag}.txt`;
  report.scenarios.vfsWriteAndRead = await runTerminalLine(
    peerA, observers, termId,
    `echo wan-ok-${tag} > ${probeFile} && cat ${probeFile}`,
    new RegExp(`wan-ok-${tag}`, 'u'),
  );

  // 2c. Warm ls
  report.scenarios.warmLs = await runTerminalLine(peerA, observers, termId, 'ls', /apps|sales\.csv|README|demo/u);

  // 3. Shared Python REPL: launch (O(1) warm fork vs cold) + multi-peer interdependent lines + resize
  if (!values['skip-python']) {
    report.scenarios.pythonLaunch = await runTerminalLine(peerA, observers, termId, 'python', />>> /u, 60_000);

    // Peer A sets x = 12345; x * 2
    report.scenarios.pythonLineA = await runTerminalLine(peerA, observers, termId, 'x = 12345; x * 2', /24690/u, 45_000);

    // Peer B resizes viewport (tests cooked line-mode resize resilience) then computes x + 7!
    await peerB.page.setViewportSize({ width: 1120, height: 780 });
    await peerB.page.waitForTimeout(250);
    report.scenarios.pythonLineB = await runTerminalLine(peerB, [peerA, ...restPeers], termId, 'x + 7', /12352/u, 45_000);

    // Check zero staleDraft notices on Peer B & Peer A
    const staleNotices = await Promise.all([peerA, peerB].map(p =>
      p.page.locator(`.wm-window[data-win-id="${termId}"]`).innerText().then(t => /Input refused/u.test(t)).catch(() => false),
    ));
    report.scenarios.pythonLineB.staleDraftRefusals = staleNotices.filter(Boolean).length;

    // Peer A runs warm line then exits cleanly
    report.scenarios.pythonWarmLine = await runTerminalLine(peerA, observers, termId, 'sum(range(1000))', /499500/u, 45_000);
    report.scenarios.pythonExit = await runTerminalLine(peerA, observers, termId, '.exit', /Back in the shell|\$/u, 30_000);
  } else {
    report.scenarios.pythonLaunch = { skipped: true, reason: '--skip-python' };
  }

  // 4. Live Game of Life open-canvas draw & multi-browser spectator streaming
  if (!values['skip-life']) {
    let lifeWinA = peerA.page.locator('.wm-window.shared[data-win-app="life"]').first();
    if ((await lifeWinA.count()) === 0) {
      if (!(await peerA.page.locator('#sidebar').isVisible().catch(() => false))) {
        await peerA.page.locator('#dock-toggle').click().catch(() => {});
      }
      const lifeBtn = peerA.page.locator('#sidebar button, [data-app="life"]').filter({ hasText: /Game of Life|Life/i }).first();
      if ((await lifeBtn.count()) > 0) await lifeBtn.click();
    }
    if ((await lifeWinA.count()) > 0 || (await lifeWinA.waitFor({ state: 'attached', timeout: 15_000 }).then(() => true, () => false))) {
      const lifeId = await lifeWinA.getAttribute('data-win-id');
      const lifeWinB = peerB.page.locator(`.wm-window[data-win-id="${lifeId}"]`);
      await lifeWinB.waitFor({ state: 'attached', timeout: 20_000 });
      // Ensure Game of Life is playing on Peer A
      const playBtn = lifeWinA.locator('button').filter({ hasText: /^Play$/i }).first();
      if (await playBtn.isVisible().catch(() => false)) await playBtn.click().catch(() => {});
      await peerA.page.waitForTimeout(500);

      const meta = await lifeWinA.evaluate(el => ({
        lobbyHidden: el.querySelector('.sim-lobby')?.hidden ?? true,
        seat: el.dataset.seat ?? el.querySelector('[data-seat]')?.dataset.seat ?? 'auto',
      })).catch(() => ({ lobbyHidden: null, seat: null }));
      const openGateOnPeer = await lifeWinB.locator('button:has-text("Open")').isVisible().catch(() => false);

      const readTick = async winLoc => {
        const txt = await winLoc.innerText().catch(() => '');
        const m = /\b(?:gen|tick|step)\s*[:#]?\s*(\d+)/iu.exec(txt);
        return m ? Number(m[1]) : null;
      };
      const beforeBg = await peerB.capture();
      const tickBefore = await readTick(lifeWinB);
      const sampleMs = 3000;
      await peerB.page.waitForTimeout(sampleMs);
      const tickAfter = await readTick(lifeWinB);
      const afterBg = await peerB.capture();
      const peerBg = diffCounters(beforeBg, afterBg);
      const deltaTicks = tickBefore != null && tickAfter != null ? Math.max(0, tickAfter - tickBefore) : null;
      report.scenarios.gameOfLifeLive = {
        ...meta,
        openGateOnPeer,
        tickBefore,
        tickAfter,
        sampleMs,
        peerHz: deltaTicks != null ? Math.round((deltaTicks / (sampleMs / 1000)) * 10) / 10 : null,
        peerBgRpcsPerSec: Math.round((peerBg.rpcCount / (sampleMs / 1000)) * 10) / 10,
        peerFromWorkerKiBPerSec: Math.round((peerBg.fromWorkerBytes / 1024 / (sampleMs / 1000)) * 10) / 10,
        peerBg,
      };
    } else {
      report.scenarios.gameOfLifeLive = { skipped: true, reason: 'life launcher not found' };
    }
  } else {
    report.scenarios.gameOfLifeLive = { skipped: true, reason: '--skip-life' };
  }

  // 5. Concurrent shell read + cleanup while room is busy
  report.scenarios.busyRoomCleanup = await runTerminalLine(
    peerB, [peerA, ...restPeers], termId,
    `cat ${probeFile} && rm -f ${probeFile} && echo cleaned-${tag}`,
    new RegExp(`cleaned-${tag}`, 'u'),
  );

  for (const p of peers) {
    for (const err of p.net.pageErrors) report.errors.push({ peer: p.label, error: err });
  }
  printSummary(report);
  if (values.out) {
    await writeFile(values.out, JSON.stringify(report, null, 2));
    console.log(`Saved waterfall report to ${values.out}`);
  }
} finally {
  await Promise.all(peers.map(p => p.context.close().catch(() => {})));
  await browser.close().catch(() => {});
}
