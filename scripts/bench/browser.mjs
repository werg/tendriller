// Chromium profiles and page-load instrumentation for the benchmark.
//
// Every context gets an init script that records milestones with
// performance.now() (relative to the document's timeOrigin):
//   runtimeDefined   the host-injected runtime defined window.tendril
//   applicationReady window.tendril 'application_ready' (page installed its session backend)
//   sessionStatus    #connection-status first shows a session status
//   canAuthor        #submit enabled (session attached, this device admitted and authoring)
//   tendrilReady     the page called window.tendril.ready() (after its live view's first snapshot)
//   firstItem        first #notes li rendered
//   dataRendered     #notes li count >= the expected number of existing notes (at most the shown page)
//   usable           current first view ready, existing records shown and authoring enabled
// Every request of the context (page and workers) is recorded through Playwright.
import { chromium } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fixtureBrowserOptions, FIXTURE_OWNER } from '../first-app-fixture.mjs';

/** Notes the starter's list shows before "Show older notes" (`NOTES_PAGE`, docs/tutorial/templates/notes/domain.mjs). */
export const NOTES_SHOWN = 200;

export const MILESTONES = ['runtimeDefined', 'applicationReady', 'sessionStatus', 'canAuthor', 'tendrilReady', 'firstItem', 'dataRendered', 'usable'];

export function instrument({ expected }) {
  const bench = window.__bench = { marks: {}, expected, waiters: [] };
  const mark = name => {
    if (!(name in bench.marks)) bench.marks[name] = performance.now();
    if (!('usable' in bench.marks) && ['canAuthor','tendrilReady','dataRendered'].every(key => key in bench.marks)) bench.marks.usable = performance.now();
  };
  try { performance.setResourceTimingBufferSize(10000); } catch {}
  const define = Object.defineProperty;
  Object.defineProperty = function (target, key, descriptor) {
    const result = define.call(Object, target, key, descriptor);
    if (target === window && key === 'tendril' && descriptor && descriptor.value) {
      Object.defineProperty = define;
      mark('runtimeDefined');
      try {
        descriptor.value.on('application_ready', () => mark('applicationReady'));
        descriptor.value.on('ready', () => mark('tendrilReady'));
      } catch {}
    }
    return result;
  };
  const check = () => {
    const status = document.getElementById('connection-status');
    if (status && /peers|admitted|signing/i.test(status.textContent ?? '')) mark('sessionStatus');
    const submit = document.getElementById('submit');
    if (submit && !submit.disabled && 'applicationReady' in bench.marks) mark('canAuthor');
    const items = document.querySelectorAll('#notes li');
    if (items.length >= 1) mark('firstItem');
    if (items.length >= Math.max(1, bench.expected)) mark('dataRendered');
    if (bench.waiters.length) {
      const texts = [...document.querySelectorAll('#notes .ds-item-title > span')].map(node => node.textContent);
      bench.waiters = bench.waiters.filter(waiter => {
        if (!texts.includes(waiter.text)) return true;
        clearTimeout(waiter.timer); waiter.resolve(Date.now()); return false;
      });
    }
  };
  new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  /** Benchmark notes have unique single-line titles; exclude card icons, authors and dates. */
  bench.waitForText = (text, timeoutMs = 60_000) => new Promise((resolve, reject) => {
    const waiter = { text, resolve, timer: null };
    waiter.timer = setTimeout(() => {
      bench.waiters = bench.waiters.filter(item => item !== waiter);
      reject(new Error(`Note title did not render within ${timeoutMs} ms: ${text}`));
    }, timeoutMs);
    bench.waiters.push(waiter); check();
  });
}

/** `frontPort`: reach the host through its HTTP/2 front (scripts/harness/h2-front.mjs), as browsers reach Cloudflare. */
export async function launchBrowser({ certificatePin, port, frontPort, headless = true }) {
  return chromium.launch({ ...fixtureBrowserOptions({ certificatePin, port, frontPort }), headless });
}

/** A fresh browser profile (new device) signed in as the synthetic owner account. */
export async function newProfile(browser, { expected = 0, viewport = { width: 1280, height: 900 }, label = 'profile', storageState } = {}) {
  // `storageState` (e.g. a captured staging sign-in) replaces the loopback owner cookie.
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: false, ...(storageState ? { storageState } : {}) });
  if (!storageState) await context.addCookies([{ name: '__Host-tendriller', value: FIXTURE_OWNER.token, domain: 'service.localhost', path: '/',
    secure: true, httpOnly: true, sameSite: 'Lax' }]);
  await context.addInitScript(instrument, { expected: Math.min(expected, NOTES_SHOWN) });
  const requests = [], errors = [];
  const finish = async (request, failure) => {
    const timing = request.timing();
    const response = failure ? null : await request.response().catch(() => null);
    const sizes = failure ? null : await request.sizes().catch(() => null);
    let frame = true; try { request.frame(); } catch { frame = false; }
    requests.push({ url: request.url(), method: request.method(), type: request.resourceType(), frame,
      startWall: timing.startTime, ttfb: timing.responseStart, end: timing.responseEnd,
      status: response?.status() ?? null, failure: failure ?? null,
      serverTiming: response ? (await response.headerValue('server-timing').catch(() => null)) : null,
      bytes: sizes ? sizes.responseBodySize + sizes.responseHeadersSize : null });
  };
  context.on('requestfinished', request => { void finish(request); });
  context.on('requestfailed', request => { void finish(request, request.failure()?.errorText ?? 'failed'); });
  context.on('weberror', error => { if (errors.length < 20) errors.push(String(error.error()?.message ?? error.error()).slice(0, 300)); });
  return { context, requests, errors, label };
}

/** Apply optional CDP CPU throttling to a page (network latency is injected at the host). */
export async function throttlePage(page, { cpu }) {
  if (!cpu || cpu <= 1) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
}

async function waitForMark(page, name, timeoutMs) {
  await page.waitForFunction(mark => window.__bench && mark in window.__bench.marks, name, { timeout: timeoutMs, polling: 50 });
}

/**
 * Navigate (or reload) and collect milestones, navigation/resource timing and
 * the context's requests up to dataRendered. `hostLog` attributes host requests to the load.
 */
export async function measureLoad({ profile, page, url, reload = false, until = 'usable', timeoutMs = 120_000, hostLog, settleMs = 750, cpuProfile = null }) {
  const profiler = cpuProfile ? await startCpuProfiles(page) : null;
  const fromRequest = profile.requests.length;
  const hostSeq = hostLog ? await hostLog.seq() : 0;
  const wallStart = Date.now();
  if (reload) await page.reload({ waitUntil: 'commit', timeout: timeoutMs });
  else await page.goto(url, { waitUntil: 'commit', timeout: timeoutMs });
  let timedOut = null;
  try { await waitForMark(page, until, timeoutMs); }
  catch (error) { timedOut = String(error.message).split('\n')[0]; }
  // A persisted first paint can render before the session opens. Still record
  // when the live view first becomes available.
  if (!timedOut && until !== 'tendrilReady') await waitForMark(page, 'tendrilReady', timeoutMs).catch(error => { timedOut = String(error.message).split('\n')[0]; });
  const profiles = profiler ? await profiler.stop(cpuProfile).catch(error => ({ error: String(error?.message ?? error) })) : null;
  await page.waitForTimeout(settleMs);
  const snapshot = await page.evaluate(() => {
    const navigation = performance.getEntriesByType('navigation')[0]?.toJSON() ?? null;
    const resources = performance.getEntriesByType('resource').map(entry => ({ name: entry.name, initiatorType: entry.initiatorType,
      startTime: entry.startTime, responseStart: entry.responseStart, responseEnd: entry.responseEnd, duration: entry.duration,
      transferSize: entry.transferSize, encodedBodySize: entry.encodedBodySize, decodedBodySize: entry.decodedBodySize,
      nextHopProtocol: entry.nextHopProtocol, serverTiming: entry.serverTiming?.map(item => ({ name: item.name, duration: item.duration })) ?? [] }));
    let perf = null; try { perf = window.tendril?.perf?.() ?? null; } catch {}
    const paint = Object.fromEntries(performance.getEntriesByType('paint').map(entry => [entry.name, entry.startTime]));
    return { timeOrigin: performance.timeOrigin, marks: { ...window.__bench?.marks }, navigation, resources, paint,
      perf: perf ? JSON.parse(JSON.stringify(perf)) : null, notes: document.querySelectorAll('#notes li').length };
  });
  // An event-replaying derive (a full readEvents loop over the live view), as pages that
  // fold their own events do; timed in the page after its data is ready.
  const replay = await page.evaluate(async () => {
    const backend = window.tendril?.application?.backend;
    if (!backend) return null;
    const started = performance.now();
    const view = await backend.readView();
    const opened = performance.now();
    let events = 0, bytes = 0, cursor;
    try {
      for (;;) {
        const batch = await view.readEvents({ limit: 128, ...(cursor ? { cursor } : {}) });
        events += batch.events.length;
        for (const event of batch.events) bytes += JSON.stringify(event.payload ?? null).length;
        if (!batch.hasMore || cursor === batch.cursor) break;
        cursor = batch.cursor;
      }
    } finally { await view.release(); }
    return { readViewMs: opened - started, readEventsMs: performance.now() - opened, events, bytes };
  }).catch(error => ({ error: String(error?.message ?? error).slice(0, 200) }));
  const { timeOrigin, marks, navigation, resources } = snapshot;
  const doneAt = marks[until] ?? null;
  const metrics = {
    ttfb: navigation?.responseStart ?? null,
    htmlDone: navigation?.responseEnd ?? null,
    domContentLoaded: navigation?.domContentLoadedEventEnd || null,
    load: navigation?.loadEventEnd || null,
    ...Object.fromEntries(Object.entries(marks).map(([name, value]) => [name, Math.round(value * 10) / 10])),
    firstContentfulPaint: snapshot.paint['first-contentful-paint'] ?? null,
    // Where the document came from: the Service Worker's saved copy, the HTTP cache, or the network.
    documentFromServiceWorker: navigation ? (navigation.workerStart > 0 ? 1 : 0) : null,
    documentTransferBytes: navigation?.transferSize ?? null,
    ...(replay && !replay.error ? { readViewMs: round(replay.readViewMs), readEventsMs: round(replay.readEventsMs), readEvents: replay.events, readEventBytes: replay.bytes } : {}),
  };
  // Requests of the whole context (page + workers) started before the milestone (or the timeout).
  const cutoffWall = timeOrigin + (doneAt ?? (Date.now() - timeOrigin));
  const contextRequests = profile.requests.slice(fromRequest)
    .filter(request => request.startWall >= wallStart - 5 && request.startWall <= cutoffWall)
    .map(request => ({ ...request, start: request.startWall - timeOrigin }));
  const pageResources = resources.filter(entry => entry.startTime <= (doneAt ?? Infinity));
  metrics.requests = contextRequests.length;
  metrics.pageResourceEntries = pageResources.length + 1;
  metrics.transferBytes = Math.round(pageResources.reduce((sum, entry) => sum + (entry.transferSize || 0), navigation?.transferSize || 0));
  metrics.requestBytes = contextRequests.reduce((sum, request) => sum + (request.bytes || 0), 0);
  const hostItems = hostLog ? (await hostLog.since(hostSeq)).filter(item => item.t <= cutoffWall + 5) : [];
  if (hostLog) { metrics.hostRequests = hostItems.length; metrics.hostWebSockets = hostItems.filter(item => item.ws).length; }
  const waterfall = buildWaterfall({ navigation, contextRequests, resources: pageResources, timeOrigin, doneAt });
  metrics.idleGapMs = waterfall.idleGapMs;
  // Sample browser JS/WASM heap via CDP Performance.getMetrics + benchmark host RSS (MiB)
  try {
    const cdpMem = await page.context().newCDPSession(page);
    try {
      await cdpMem.send('Performance.enable');
      const { metrics: cdpMetrics } = await cdpMem.send('Performance.getMetrics');
      const jsHeap = cdpMetrics.find(m => m.name === 'JSHeapUsedSize')?.value;
      if (typeof jsHeap === 'number' && Number.isFinite(jsHeap)) {
        metrics.jsHeapUsedMiB = round(jsHeap / (1024 * 1024));
      }
    } finally {
      await cdpMem.detach().catch(() => {});
    }
  } catch { /* CDP unavailable on non-Chromium engines */ }
  metrics.hostRssMiB = round(process.memoryUsage().rss / (1024 * 1024));
  return { metrics, marks, timedOut, notes: snapshot.notes, perf: snapshot.perf, waterfall, hostItems, timeOrigin,
    ...(replay?.error ? { replayError: replay.error } : {}), ...(profiles ? { cpuProfiles: profiles } : {}) };
}

const shortUrl = url => {
  try {
    const parsed = new URL(url);
    const where = /\.pages\.localhost$/.test(parsed.hostname) ? 'page' : parsed.hostname.split('.')[0];
    const path = parsed.pathname.replace(/[a-f0-9]{64}/g, m => m.slice(0, 8) + '…').replace(/\/s\/[a-z2-7]{20,}\//, '/s/:token/');
    return `${where} ${path}${parsed.search ? '?' + parsed.search.slice(1, 40) : ''}`;
  } catch { return url.slice(0, 120); }
};

/** Requests ordered by start (ms since timeOrigin), with in-flight gaps. */
export function buildWaterfall({ navigation, contextRequests, resources, timeOrigin, doneAt = null }) {
  // Match each request to the page Resource Timing entry for the same URL that started closest to it
  // (worker requests have no page entry).
  const byName = new Map();
  for (const entry of resources) { let list = byName.get(entry.name); if (!list) byName.set(entry.name, list = []); list.push(entry); }
  const rows = contextRequests.map(request => {
    const candidates = request.frame ? byName.get(request.url) ?? [] : [];
    let entry = candidates.reduce((best, entry) => !best || Math.abs(entry.startTime - request.start) < Math.abs(best.startTime - request.start) ? entry : best, null);
    if (entry && Math.abs(entry.startTime - request.start) > 50) entry = null;
    const duration = request.end >= 0 ? request.end : null;
    return { start: round(request.start), duration: duration === null ? null : round(duration),
      ttfb: request.ttfb >= 0 ? round(request.ttfb) : null, type: request.type, worker: !request.frame,
      status: request.status, bytes: request.bytes, cached: entry ? entry.transferSize === 0 && entry.decodedBodySize > 0 : null,
      serverTiming: request.serverTiming, url: shortUrl(request.url), failure: request.failure };
  }).sort((a, b) => a.start - b.start);
  if (navigation && !rows.some(row => row.type === 'document'))
    rows.unshift({ start: round(navigation.startTime), duration: round(navigation.responseEnd - navigation.startTime), ttfb: round(navigation.responseStart),
      type: 'document', status: navigation.responseStatus ?? null, bytes: navigation.transferSize, url: shortUrl(navigation.name) });
  // Gaps where no recorded request was in flight (main-thread/worker CPU or timers).
  let busyUntil = 0, idleGapMs = 0; const gaps = [];
  for (const row of rows) {
    if (row.start > busyUntil + 1) { const gap = row.start - busyUntil; idleGapMs += gap; if (gap >= 20) gaps.push({ from: round(busyUntil), to: row.start, ms: round(gap) }); }
    busyUntil = Math.max(busyUntil, row.start + (row.duration ?? 0));
  }
  // Tail: nothing in flight between the last response and the milestone.
  if (doneAt !== null && doneAt > busyUntil + 1) {
    const gap = doneAt - busyUntil; idleGapMs += gap; if (gap >= 20) gaps.push({ from: round(busyUntil), to: round(doneAt), ms: round(gap), tail: true });
  }
  return { rows, gaps, idleGapMs: round(idleGapMs), timeOrigin };
}
const round = value => Math.round(value * 10) / 10;

/**
 * Sample CPU profiles of a page and every Worker it starts (dedicated workers are paused on
 * start until their profiler runs, so module evaluation is included). Playwright has no CDP
 * session for workers, so child targets are driven through Target.sendMessageToTarget.
 */
export async function startCpuProfiles(page, { intervalUs = 200 } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const children = new Map();
  let nextId = 1;
  const sendChild = (sessionId, method, params = {}) => new Promise((resolve, reject) => {
    const child = children.get(sessionId); if (!child) { reject(Error('detached')); return; }
    const id = nextId++; child.pending.set(id, { resolve, reject });
    cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
  });
  cdp.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
    const child = children.get(sessionId); if (!child) return;
    const value = JSON.parse(message); if (!value.id) return;
    const pending = child.pending.get(value.id); if (!pending) return;
    child.pending.delete(value.id);
    if (value.error) pending.reject(Error(value.error.message)); else pending.resolve(value.result);
  });
  cdp.on('Target.detachedFromTarget', ({ sessionId }) => { const child = children.get(sessionId); if (child) child.detached = true; });
  cdp.on('Target.attachedToTarget', async ({ sessionId, targetInfo, waitingForDebugger }) => {
    const child = { targetInfo, pending: new Map(), started: false, detached: false };
    children.set(sessionId, child);
    try {
      await sendChild(sessionId, 'Profiler.enable');
      await sendChild(sessionId, 'Profiler.setSamplingInterval', { interval: intervalUs });
      await sendChild(sessionId, 'Profiler.start');
      child.started = true;
    } catch { /* Target went away. */ }
    if (waitingForDebugger) sendChild(sessionId, 'Runtime.runIfWaitingForDebugger').catch(() => {});
  });
  await cdp.send('Profiler.enable');
  await cdp.send('Profiler.setSamplingInterval', { interval: intervalUs });
  await cdp.send('Profiler.start');
  await cdp.send('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: false });
  return {
    /** Stop every profiler, write `<prefix>-<target>.cpuprofile`, return per-target top self time. */
    async stop(prefix) {
      const targets = [{ label: 'page', stop: () => cdp.send('Profiler.stop') }];
      let index = 0;
      for (const [sessionId, child] of children) {
        if (!child.started || child.detached) continue;
        targets.push({ label: `${child.targetInfo.type}-${index++}`, url: child.targetInfo.url, stop: () => sendChild(sessionId, 'Profiler.stop') });
      }
      const out = [];
      await mkdir(dirname(prefix), { recursive: true });
      for (const target of targets) {
        const stopped = await target.stop().catch(() => null);
        if (!stopped?.profile) continue;
        const file = `${prefix}-${target.label}.cpuprofile`;
        await writeFile(file, JSON.stringify(stopped.profile));
        out.push({ target: target.label, url: target.url ?? null, file, ...summarizeCpuProfile(stopped.profile) });
      }
      // Turning auto-attach off detaches the workers, so only after their profilers stopped.
      await cdp.send('Target.setAutoAttach', { autoAttach: false, waitForDebuggerOnStart: false, flatten: false }).catch(() => {});
      await cdp.detach().catch(() => {});
      return out;
    },
  };
}

/** Self time per function and per script of a DevTools CPU profile (ms). */
export function summarizeCpuProfile(profile, top = 25) {
  const byId = new Map(profile.nodes.map(node => [node.id, node]));
  const self = new Map();
  const deltas = profile.timeDeltas ?? [];
  for (let index = 0; index < (profile.samples ?? []).length; index++) {
    const ms = (deltas[index + 1] ?? deltas[index] ?? 0) / 1000;
    self.set(profile.samples[index], (self.get(profile.samples[index]) ?? 0) + ms);
  }
  const functions = new Map(), scripts = new Map();
  let totalMs = 0, idleMs = 0;
  for (const [id, ms] of self) {
    const frame = byId.get(id)?.callFrame; if (!frame) continue;
    totalMs += ms;
    if (frame.functionName === '(idle)' || frame.functionName === '(program)') { if (frame.functionName === '(idle)') idleMs += ms; }
    const script = frame.url ? frame.url.replace(/^.*\//, '').slice(0, 60) : frame.functionName.startsWith('(') ? frame.functionName : '(native)';
    const key = `${frame.functionName || '(anonymous)'} ${script}${frame.url ? ':' + (frame.lineNumber + 1) : ''}`;
    functions.set(key, (functions.get(key) ?? 0) + ms);
    scripts.set(script, (scripts.get(script) ?? 0) + ms);
  }
  const ranked = map => [...map].sort((a, b) => b[1] - a[1]).slice(0, top).map(([name, ms]) => ({ name, ms: Math.round(ms * 10) / 10 }));
  return { totalMs: Math.round(totalMs), busyMs: Math.round(totalMs - idleMs), topFunctions: ranked(functions), topScripts: ranked(scripts) };
}
