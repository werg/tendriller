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
// Every request of a recording profile (page and workers) is recorded through Playwright; the
// browsers run behind a Playwright server in its own process (`launchBrowser`).
import { chromium } from '@playwright/test';
import type { Browser, BrowserContext, BrowserContextOptions, Page, Request } from '@playwright/test';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { setImmediate as nextTick } from 'node:timers/promises';
import { setFlagsFromString, writeHeapSnapshot } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { fixtureBrowserOptions, FIXTURE_OWNER } from '../first-app-fixture.ts';
import type { BenchRequestItem, HostControl } from '../harness/front-worker.ts';
import type { H2Front } from '../harness/h2-front.ts';
import { requestSteps } from './stats.ts';
import type { PerfSnapshot } from './stats.ts';

/** Notes the starter's list shows before "Show older notes" (the notes template's `NOTES_PAGE`, docs/tutorial/templates/notes/page.mjs). */
export const NOTES_SHOWN = 200;

export const MILESTONES = ['runtimeDefined', 'applicationReady', 'sessionStatus', 'canAuthor', 'tendrilReady', 'firstItem', 'dataRendered', 'usable'];

/** Where a private page's frame stands (kit helpers/private-shell.mjs marks each as it begins): its settings read, the page Worker asked for, access looked for, the sealed app being opened, the app running. */
export const PRIVATE_PHASES = ['configuration', 'owner', 'access', 'release', 'mounted'].map((name) => `private.${name}`);

/** What the instrumentation keeps on the page's window. */
export interface PageBench {
  marks: Record<string, number>;
  expected: number;
  waiters: Array<{ text: string; resolve: (value?: unknown) => void; timer: ReturnType<typeof setTimeout> | null }>;
  waitForText?: (text: string, timeoutMs?: number) => Promise<unknown>;
}

export interface RecordedRequest {
  url: string;
  method: string;
  type: string;
  frame: boolean;
  startWall: number;
  ttfb: number;
  end: number;
  status: number | null;
  failure: string | null;
  serverTiming: string | null;
  bytes: number | null;
}

export interface BenchProfile {
  context: BrowserContext;
  requests: RecordedRequest[];
  errors: string[];
  label: string;
}

export interface WaterfallEntry {
  start: number;
  duration: number | null;
  ttfb: number | null;
  type: string;
  worker?: boolean;
  status: number | null;
  bytes: number | null;
  cached?: boolean | null;
  serverTiming?: string | null;
  url: string;
  failure?: string | null;
}

export interface Waterfall {
  rows: WaterfallEntry[];
  gaps: Array<{ from: number; to: number; ms: number; tail?: boolean }>;
  idleGapMs: number;
  timeOrigin: number;
}

/** What a caller adds to a load's record afterwards. */
export interface LoadExtras {
  errors?: unknown[];
  diagnostics?: unknown;
  ownerEntries?: Array<{ t: number; name: string; ms?: number }>;
  agentActivity?: unknown[];
  deviceKey?: string;
  agentTimeline?: unknown[];
  frames?: unknown[];
  agentLines?: unknown[];
}

export interface LoadMeasurement extends LoadExtras {
  metrics: Record<string, number | null>;
  marks: Record<string, number>;
  timedOut: string | null;
  notes: number;
  perf: PerfSnapshot | null;
  waterfall: Waterfall;
  hostItems: BenchRequestItem[];
  timeOrigin: number;
  cpuProfiles?: unknown;
}

export function instrument({ expected }: { expected: number }): void {
  const win = window as typeof window & { __bench?: PageBench };
  const bench: PageBench = (win.__bench = { marks: {}, expected, waiters: [] });
  const mark = (name: string): void => {
    if (!(name in bench.marks)) bench.marks[name] = performance.now();
    if (!('usable' in bench.marks) && ['canAuthor', 'tendrilReady', 'dataRendered'].every((key) => key in bench.marks)) {
      bench.marks.usable = performance.now();
    }
  };
  try { performance.setResourceTimingBufferSize(10000); } catch {}
  const define = Object.defineProperty;
  Object.defineProperty = function <T>(target: T, key: PropertyKey, descriptor: PropertyDescriptor & ThisType<unknown>): T {
    const result = define.call(Object, target, key, descriptor) as T;
    if ((target as unknown) === win && key === 'tendril' && descriptor && descriptor.value) {
      Object.defineProperty = define;
      mark('runtimeDefined');
      try {
        const api = descriptor.value as { on(event: string, cb: () => void): void };
        api.on('application_ready', () => mark('applicationReady'));
        api.on('ready', () => mark('tendrilReady'));
      } catch {}
    }
    return result;
  };
  const check = (): void => {
    const status = document.getElementById('connection-status');
    if (status && /peers|admitted|signing/i.test(status.textContent ?? '')) mark('sessionStatus');
    const submit = document.getElementById('submit') as HTMLButtonElement | null;
    if (submit && !submit.disabled && 'applicationReady' in bench.marks) mark('canAuthor');
    const items = document.querySelectorAll('#notes li');
    if (items.length >= 1) mark('firstItem');
    if (items.length >= Math.max(1, bench.expected)) mark('dataRendered');
    if (bench.waiters.length) {
      const texts = [...document.querySelectorAll('#notes .ds-item-title > span')].map((node) => node.textContent);
      bench.waiters = bench.waiters.filter((waiter) => {
        if (!texts.includes(waiter.text)) return true;
        if (waiter.timer) clearTimeout(waiter.timer);
        waiter.resolve(Date.now());
        return false;
      });
    }
  };
  new MutationObserver(check).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
  /** Benchmark notes have unique single-line titles; exclude card icons, authors and dates. */
  bench.waitForText = (text: string, timeoutMs = 60_000) =>
    new Promise((resolve, reject) => {
      const waiter: PageBench['waiters'][number] = { text, resolve, timer: null };
      waiter.timer = setTimeout(() => {
        bench.waiters = bench.waiters.filter((item) => item !== waiter);
        reject(new Error(`Note title did not render within ${timeoutMs} ms: ${text}`));
      }, timeoutMs);
      bench.waiters.push(waiter);
      check();
    });
}

/**
 * Launch Chromium behind a Playwright browser server in its own process (browser-server.ts) and
 * connect to it, so the bench process holds only Playwright's client side: the server keeps every
 * request's body and its network records, which would otherwise count as the host's memory.
 * Closing the browser stops the server process. `frontPort`: reach the host through its HTTP/2
 * front (scripts/harness/h2-front.ts), as browsers reach Cloudflare.
 */
export async function launchBrowser({
  certificatePin,
  port,
  frontPort,
  headless = true,
  launchOptions = certificatePin !== undefined ? fixtureBrowserOptions({ certificatePin, port, frontPort }) : { args: [] },
}: {
  certificatePin?: string;
  port?: number;
  frontPort?: number;
  headless?: boolean;
  launchOptions?: { executablePath?: string; args?: string[] };
}): Promise<Browser & { serverPid: number }> {
  const child = spawn(
    process.execPath,
    [fileURLToPath(new URL('./browser-server.ts', import.meta.url)), JSON.stringify({ ...launchOptions, headless })],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  // Its stderr is passed on, and its start and end kept for a launch failure's message (Playwright
  // names the cause first, a crash often last)
  let stderr = '';
  child.stderr.on('data', (chunk: Buffer) => {
    process.stderr.write(chunk);
    stderr += chunk;
    if (stderr.length > 4000) stderr = stderr.slice(0, 1500) + '\n…\n' + stderr.slice(-1500);
  });
  const failure = (message: string): Error => Error(`${message}${stderr.trim() ? `:\n${stderr.trim()}` : ''}`);
  const stop = (): void => {
    try { child.stdin.end(); } catch {}
  };
  let started: { wsEndpoint: string; pid: number };
  try {
    started = await new Promise((resolve, reject) => {
      let buffered = '';
      const timer = setTimeout(() => reject(failure('The browser server did not start within 60 s')), 60_000);
      // Its stderr may still be arriving: read it to the end first
      child.once('exit', (code) => {
        clearTimeout(timer);
        const exited = (): void => reject(failure(`The browser server exited (${code}) before it listened`));
        if (child.stderr.readableEnded) exited();
        else {
          child.stderr.once('end', exited);
          setTimeout(exited, 1_000).unref?.();
        }
      });
      child.stdout.on('data', (chunk: Buffer) => {
        buffered += chunk;
        const end = buffered.indexOf('\n');
        if (end < 0) return;
        clearTimeout(timer);
        try { resolve(JSON.parse(buffered.slice(0, end)) as { wsEndpoint: string; pid: number }); } catch (error) { reject(error); }
      });
    });
  } catch (error) {
    stop();
    child.kill();
    throw error;
  }
  const browser = await chromium.connect(started.wsEndpoint).catch((error) => {
    stop();
    throw error;
  });
  const exited = new Promise<void>((resolve) => { child.once('exit', () => resolve()); });
  const close = browser.close.bind(browser);
  browser.close = async (options) => {
    await close(options).catch(() => {});
    stop();
    // Bounded: a server that does not stop when asked is killed
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  };
  return Object.assign(browser, { serverPid: started.pid });
}

/**
 * A fresh browser profile (new device) signed in as the synthetic owner account. `recordRequests`
 * (default true): record each request's timing and sizes (`requests`). Playwright's client then
 * keeps every request of the profile, its body included, in this process until the page closes,
 * so a profile whose requests no measurement reads (the owner's, which seeds the pages) leaves it off.
 */
export async function newProfile(
  browser: Browser,
  {
    expected = 0,
    viewport = { width: 1280, height: 900 },
    label = 'profile',
    storageState,
    recordRequests = true,
  }: {
    expected?: number;
    viewport?: { width: number; height: number };
    label?: string;
    storageState?: BrowserContextOptions['storageState'];
    recordRequests?: boolean;
  } = {},
): Promise<BenchProfile> {
  // `storageState` (e.g. a captured staging sign-in) replaces the loopback owner cookie.
  const context = await browser.newContext({ viewport, ignoreHTTPSErrors: false, ...(storageState ? { storageState } : {}) });
  if (!storageState) {
    await context.addCookies([
      {
        name: '__Host-tendriller',
        value: FIXTURE_OWNER.token,
        domain: 'service.localhost',
        path: '/',
        secure: true,
        httpOnly: true,
        sameSite: 'Lax',
      },
    ]);
  }
  await context.addInitScript(instrument, { expected: Math.min(expected, NOTES_SHOWN) });
  const requests: RecordedRequest[] = [];
  const errors: string[] = [];
  const finish = async (request: Request, failure?: string): Promise<void> => {
    const timing = request.timing();
    const response = failure ? null : await request.response().catch(() => null);
    const sizes = failure ? null : await request.sizes().catch(() => null);
    let frame = true;
    try { request.frame(); } catch { frame = false; }
    requests.push({
      url: request.url(),
      method: request.method(),
      type: request.resourceType(),
      frame,
      startWall: timing.startTime,
      ttfb: timing.responseStart,
      end: timing.responseEnd,
      status: response?.status() ?? null,
      failure: failure ?? null,
      serverTiming: response ? await response.headerValue('server-timing').catch(() => null) : null,
      bytes: sizes ? sizes.responseBodySize + sizes.responseHeadersSize : null,
    });
  };
  if (recordRequests) {
    context.on('requestfinished', (request) => { void finish(request); });
    context.on('requestfailed', (request) => { void finish(request, request.failure()?.errorText ?? 'failed'); });
  }
  context.on('weberror', (error) => {
    if (errors.length < 20) errors.push(String(error.error()?.message ?? error.error()).slice(0, 300));
  });
  return { context, requests, errors, label };
}

/** Apply optional CDP CPU throttling to a page (network latency is injected at the host). */
export async function throttlePage(page: Page, { cpu }: { cpu?: number }): Promise<void> {
  if (!cpu || cpu <= 1) return;
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Emulation.setCPUThrottlingRate', { rate: cpu });
}

async function waitForMark(page: Page, name: string, timeoutMs: number): Promise<void> {
  await page.waitForFunction(
    (mark: string) => {
      const win = window as typeof window & { __bench?: PageBench };
      return Boolean(win.__bench && mark in win.__bench.marks);
    },
    name,
    { timeout: timeoutMs, polling: 50 },
  );
}

/** The HTTP/2 front the browsers reach the host through (scripts/harness/h2-front.ts), whose bytes each load records. */
let hostFront: H2Front | null = null;
export function meterHostFront(front: H2Front | null | undefined): void {
  hostFront = front ?? null;
}

type GcFn = (opts?: { type: 'major' | 'minor'; execution: 'sync' | 'async' }) => void;
let collectGarbage: GcFn | null = null;
/**
 * Collect the bench process's garbage in full, until its ArrayBuffer count stops falling: V8 frees
 * backing stores while it sweeps, after `gc()` returns, so one collection still counts most of
 * a dropped buffer's bytes.
 */
export async function collectHostGarbage({ rounds = 4 } = {}): Promise<NodeJS.MemoryUsage> {
  if (!collectGarbage) {
    const globalGc = (globalThis as { gc?: GcFn }).gc;
    if (typeof globalGc !== 'function') setFlagsFromString('--expose-gc');
    collectGarbage = typeof globalGc === 'function' ? globalGc : (runInNewContext('gc') as GcFn);
  }
  let before = process.memoryUsage().arrayBuffers;
  for (let pass = 0; pass < rounds; pass++) {
    collectGarbage({ type: 'major', execution: 'sync' });
    await nextTick();
    const after = process.memoryUsage().arrayBuffers;
    if (pass > 0 && before - after < 512 * 1024) break;
    before = after;
  }
  return process.memoryUsage();
}

/**
 * The bench process's memory once a load is measured: what it holds at that moment (RSS, the
 * allocator's high-water mark, reported only), what it retains after a full collection (V8 heap and
 * ArrayBuffers, budgeted), and the bytes its HTTP/2 front carried so far, which the off-heap
 * buffers follow. `heapSnapshot`: also write a V8 heap snapshot of it (after the collection) there.
 */
export async function hostMemory({ heapSnapshot = null }: { heapSnapshot?: string | null } = {}): Promise<Record<string, number>> {
  const mib = (value: number): number => round(value / (1024 * 1024));
  const memory = process.memoryUsage();
  const metrics: Record<string, number> = {
    hostRssMiB: mib(memory.rss),
    hostHeapUsedMiB: mib(memory.heapUsed),
    hostExternalMiB: mib(memory.external),
    hostArrayBuffersMiB: mib(memory.arrayBuffers),
  };
  const retained = await collectHostGarbage();
  Object.assign(metrics, {
    hostHeapUsedAfterGcMiB: mib(retained.heapUsed),
    hostArrayBuffersAfterGcMiB: mib(retained.arrayBuffers),
  });
  const front = hostFront?.stats?.();
  if (front?.bytesToHost !== undefined) {
    Object.assign(metrics, {
      hostFrontToHostMiB: mib(front.bytesToHost),
      hostFrontFromHostMiB: mib(front.bytesFromHost),
    });
  }
  if (heapSnapshot) {
    await mkdir(dirname(heapSnapshot), { recursive: true });
    writeHeapSnapshot(heapSnapshot);
  }
  return metrics;
}

/**
 * Navigate (or reload) and collect milestones, navigation/resource timing and
 * the context's requests up to dataRendered. `hostLog` attributes host requests to the load.
 */
export async function measureLoad({
  profile,
  page,
  url,
  reload = false,
  until = 'usable',
  timeoutMs = 120_000,
  hostLog,
  settleMs = 750,
  cpuProfile = null,
  profileUntil = null,
  heapSnapshot = null,
}: {
  profile: BenchProfile;
  page: Page;
  url?: string;
  reload?: boolean;
  until?: string;
  timeoutMs?: number;
  hostLog?: HostControl;
  settleMs?: number;
  cpuProfile?: string | null;
  profileUntil?: string | null;
  heapSnapshot?: string | null;
}): Promise<LoadMeasurement> {
  const profiler = cpuProfile ? await startCpuProfiles(page) : null;
  const fromRequest = profile.requests.length;
  const hostSeq = hostLog ? await hostLog.seq() : 0;
  const wallStart = Date.now();
  if (reload) await page.reload({ waitUntil: 'commit', timeout: timeoutMs });
  else await page.goto(url!, { waitUntil: 'commit', timeout: timeoutMs });
  let timedOut: string | null = null;
  try {
    await waitForMark(page, until, timeoutMs);
  } catch (error) {
    timedOut = String((error as Error).message).split('\n')[0];
  }
  // A persisted first paint can render before the session opens. Still record
  // when the live view first becomes available.
  if (!timedOut && until !== 'tendrilReady') {
    await waitForMark(page, 'tendrilReady', timeoutMs).catch((error: unknown) => {
      timedOut = String((error as Error).message).split('\n')[0];
    });
  }
  // A profile can go on past the load, to a later mark (`historyCurrent`: the history caught up)
  if (profiler && profileUntil && !timedOut) await waitForMark(page, profileUntil, timeoutMs).catch(() => {});
  const profiles = profiler ? await profiler.stop(cpuProfile!).catch((error: unknown) => ({ error: String((error as Error)?.message ?? error) })) : null;
  await page.waitForTimeout(settleMs);
  const snapshot = await page.evaluate(() => {
    const win = window as typeof window & { __bench?: PageBench; tendril?: { perf?: () => unknown } };
    const navigation = (performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming | undefined)?.toJSON() as (PerformanceNavigationTiming & { responseStatus?: number }) | null ?? null;
    const resources = (performance.getEntriesByType('resource') as PerformanceResourceTiming[]).map((entry) => ({
      name: entry.name,
      initiatorType: entry.initiatorType,
      startTime: entry.startTime,
      responseStart: entry.responseStart,
      responseEnd: entry.responseEnd,
      duration: entry.duration,
      transferSize: entry.transferSize,
      encodedBodySize: entry.encodedBodySize,
      decodedBodySize: entry.decodedBodySize,
      nextHopProtocol: entry.nextHopProtocol,
      serverTiming: entry.serverTiming?.map((item) => ({ name: item.name, duration: item.duration })) ?? [],
    }));
    let perf: unknown = null;
    try { perf = win.tendril?.perf?.() ?? null; } catch {}
    const paint = Object.fromEntries(performance.getEntriesByType('paint').map((entry) => [entry.name, entry.startTime]));
    const phases = Object.fromEntries(
      performance
        .getEntriesByType('mark')
        .filter((entry) => entry.name.startsWith('tendriller.private.'))
        .map((entry) => [entry.name.slice('tendriller.'.length), Math.round(entry.startTime * 10) / 10]),
    );
    return {
      timeOrigin: performance.timeOrigin,
      phases,
      marks: { ...win.__bench?.marks },
      navigation,
      resources,
      paint,
      perf: perf ? (JSON.parse(JSON.stringify(perf)) as PerfSnapshot) : null,
      notes: document.querySelectorAll('#notes li').length,
    };
  });
  const { timeOrigin, marks, navigation, resources } = snapshot;
  const doneAt = marks[until] ?? null;
  const metrics: Record<string, number | null> = {
    ttfb: navigation?.responseStart ?? null,
    htmlDone: navigation?.responseEnd ?? null,
    domContentLoaded: navigation?.domContentLoadedEventEnd || null,
    load: navigation?.loadEventEnd || null,
    ...Object.fromEntries(Object.entries(marks).map(([name, value]) => [name, Math.round(value * 10) / 10])),
    ...snapshot.phases,
    firstContentfulPaint: snapshot.paint['first-contentful-paint'] ?? null,
    // Where the document came from: the Service Worker's saved copy, the HTTP cache, or the network.
    documentFromServiceWorker: navigation ? (navigation.workerStart > 0 ? 1 : 0) : null,
    documentTransferBytes: navigation?.transferSize ?? null,
  };
  // Requests of the whole context (page + workers) started before the milestone (or the timeout).
  const cutoffWall = timeOrigin + (doneAt ?? Date.now() - timeOrigin);
  const contextRequests = profile.requests
    .slice(fromRequest)
    .filter((request) => request.startWall >= wallStart - 5 && request.startWall <= cutoffWall)
    .map((request) => ({ ...request, start: request.startWall - timeOrigin }));
  const pageResources = resources.filter((entry) => entry.startTime <= (doneAt ?? Infinity));
  metrics.requests = contextRequests.length;
  metrics.pageResourceEntries = pageResources.length + 1;
  metrics.transferBytes = Math.round(pageResources.reduce((sum, entry) => sum + (entry.transferSize || 0), navigation?.transferSize || 0));
  metrics.requestBytes = contextRequests.reduce((sum, request) => sum + (request.bytes || 0), 0);
  const hostItems = hostLog ? (await hostLog.since(hostSeq)).filter((item) => item.t <= cutoffWall + 5) : [];
  if (hostLog) {
    metrics.hostRequests = hostItems.length;
    metrics.hostWebSockets = hostItems.filter((item) => item.ws).length;
  }
  const waterfall = buildWaterfall({ navigation, contextRequests, resources: pageResources, timeOrigin, doneAt });
  metrics.idleGapMs = waterfall.idleGapMs;
  metrics.requestSteps = requestSteps(waterfall.rows.map((r) => ({ start: r.start, duration: r.duration ?? NaN, cached: r.cached ?? undefined })));
  // Sample browser JS/WASM heap via CDP Performance.getMetrics + benchmark host RSS (MiB)
  try {
    const cdpMem = await page.context().newCDPSession(page);
    try {
      await cdpMem.send('Performance.enable');
      const { metrics: cdpMetrics } = await cdpMem.send('Performance.getMetrics');
      const jsHeap = cdpMetrics.find((m) => m.name === 'JSHeapUsedSize')?.value;
      if (typeof jsHeap === 'number' && Number.isFinite(jsHeap)) {
        metrics.jsHeapUsedMiB = round(jsHeap / (1024 * 1024));
      }
    } finally {
      await cdpMem.detach().catch(() => {});
    }
  } catch { /* CDP unavailable on non-Chromium engines */ }
  // The bench process (Miniflare's Node side, the HTTP/2 front, Playwright, the bench's records):
  // what it retains after a full collection is budgeted, its RSS is reported
  Object.assign(metrics, await hostMemory({ heapSnapshot }));
  return {
    metrics,
    marks,
    timedOut,
    notes: snapshot.notes,
    perf: snapshot.perf,
    waterfall,
    hostItems,
    timeOrigin,
    ...(profiles ? { cpuProfiles: profiles } : {}),
  };
}

const shortUrl = (url: string): string => {
  try {
    const parsed = new URL(url);
    const where = /\.pages\.localhost$/.test(parsed.hostname) ? 'page' : parsed.hostname.split('.')[0];
    const path = parsed.pathname.replace(/[a-f0-9]{64}/g, (m) => m.slice(0, 8) + '…').replace(/\/s\/[a-z2-7]{20,}\//, '/s/:token/');
    return `${where} ${path}${parsed.search ? '?' + parsed.search.slice(1, 40) : ''}`;
  } catch {
    return url.slice(0, 120);
  }
};

/** Requests ordered by start (ms since timeOrigin), with in-flight gaps. */
export function buildWaterfall({
  navigation,
  contextRequests,
  resources,
  timeOrigin,
  doneAt = null,
}: {
  navigation: { startTime: number; responseEnd: number; responseStart: number; responseStatus?: number; transferSize: number; name: string } | null;
  contextRequests: Array<RecordedRequest & { start: number }>;
  resources: Array<{ name: string; startTime: number; transferSize: number; decodedBodySize: number }>;
  timeOrigin: number;
  doneAt?: number | null;
}): Waterfall {
  // Match each request to the page Resource Timing entry for the same URL that started closest to it
  // (worker requests have no page entry).
  const byName = new Map<string, Array<{ name: string; startTime: number; transferSize: number; decodedBodySize: number }>>();
  for (const entry of resources) {
    let list = byName.get(entry.name);
    if (!list) {
      list = [];
      byName.set(entry.name, list);
    }
    list.push(entry);
  }
  const rows: WaterfallEntry[] = contextRequests
    .map((request) => {
      const candidates = request.frame ? (byName.get(request.url) ?? []) : [];
      let entry = candidates.reduce<(typeof candidates)[number] | null>(
        (best, item) => (!best || Math.abs(item.startTime - request.start) < Math.abs(best.startTime - request.start) ? item : best),
        null,
      );
      if (entry && Math.abs(entry.startTime - request.start) > 50) entry = null;
      const duration = request.end >= 0 ? request.end : null;
      return {
        start: round(request.start),
        duration: duration === null ? null : round(duration),
        ttfb: request.ttfb >= 0 ? round(request.ttfb) : null,
        type: request.type,
        worker: !request.frame,
        status: request.status,
        bytes: request.bytes,
        cached: entry ? entry.transferSize === 0 && entry.decodedBodySize > 0 : null,
        serverTiming: request.serverTiming,
        url: shortUrl(request.url),
        failure: request.failure,
      };
    })
    .sort((a, b) => a.start - b.start);
  if (navigation && !rows.some((row) => row.type === 'document')) {
    rows.unshift({
      start: round(navigation.startTime),
      duration: round(navigation.responseEnd - navigation.startTime),
      ttfb: round(navigation.responseStart),
      type: 'document',
      status: navigation.responseStatus ?? null,
      bytes: navigation.transferSize,
      url: shortUrl(navigation.name),
    });
  }
  // Gaps where no recorded request was in flight (main-thread/worker CPU or timers).
  let busyUntil = 0;
  let idleGapMs = 0;
  const gaps: Waterfall['gaps'] = [];
  for (const row of rows) {
    if (row.start > busyUntil + 1) {
      const gap = row.start - busyUntil;
      idleGapMs += gap;
      if (gap >= 20) gaps.push({ from: round(busyUntil), to: row.start, ms: round(gap) });
    }
    busyUntil = Math.max(busyUntil, row.start + (row.duration ?? 0));
  }
  // Tail: nothing in flight between the last response and the milestone.
  if (doneAt !== null && doneAt > busyUntil + 1) {
    const gap = doneAt - busyUntil;
    idleGapMs += gap;
    if (gap >= 20) gaps.push({ from: round(busyUntil), to: round(doneAt), ms: round(gap), tail: true });
  }
  return { rows, gaps, idleGapMs: round(idleGapMs), timeOrigin };
}
const round = (value: number): number => Math.round(value * 10) / 10;

interface CpuProfileLike {
  nodes: Array<{ id: number; callFrame: { functionName: string; url: string; lineNumber: number } }>;
  samples?: number[];
  timeDeltas?: number[];
}

/**
 * Sample CPU profiles of a page and every Worker it starts (dedicated workers are paused on
 * start until their profiler runs, so module evaluation is included). Playwright has no CDP
 * session for workers, so child targets are driven through Target.sendMessageToTarget.
 */
export async function startCpuProfiles(page: Page, { intervalUs = 200 } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const children = new Map<
    string,
    {
      targetInfo: { type: string; url: string };
      pending: Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>;
      started: boolean;
      detached: boolean;
    }
  >();
  let nextId = 1;
  const sendChild = (sessionId: string, method: string, params: Record<string, unknown> = {}): Promise<unknown> =>
    new Promise((resolve, reject) => {
      const child = children.get(sessionId);
      if (!child) { reject(Error('detached')); return; }
      const id = nextId++;
      child.pending.set(id, { resolve, reject });
      cdp.send('Target.sendMessageToTarget', { sessionId, message: JSON.stringify({ id, method, params }) }).catch(reject);
    });
  cdp.on('Target.receivedMessageFromTarget', ({ sessionId, message }) => {
    const child = children.get(sessionId);
    if (!child) return;
    const value = JSON.parse(message) as { id?: number; error?: { message: string }; result?: unknown };
    if (!value.id) return;
    const pending = child.pending.get(value.id);
    if (!pending) return;
    child.pending.delete(value.id);
    if (value.error) pending.reject(Error(value.error.message));
    else pending.resolve(value.result);
  });
  cdp.on('Target.detachedFromTarget', ({ sessionId }) => {
    const child = children.get(sessionId);
    if (child) child.detached = true;
  });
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
    async stop(prefix: string) {
      const targets: Array<{ label: string; url?: string; stop: () => Promise<unknown> }> = [
        { label: 'page', stop: () => cdp.send('Profiler.stop') },
      ];
      let index = 0;
      for (const [sessionId, child] of children) {
        if (!child.started || child.detached) continue;
        targets.push({
          label: `${child.targetInfo.type}-${index++}`,
          url: child.targetInfo.url,
          stop: () => sendChild(sessionId, 'Profiler.stop'),
        });
      }
      const out: Array<{ target: string; url: string | null; file: string } & ReturnType<typeof summarizeCpuProfile>> = [];
      await mkdir(dirname(prefix), { recursive: true });
      for (const target of targets) {
        const stopped = (await target.stop().catch(() => null)) as { profile?: CpuProfileLike } | null;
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
export function summarizeCpuProfile(profile: CpuProfileLike, top = 25) {
  const byId = new Map(profile.nodes.map((node) => [node.id, node]));
  const self = new Map<number, number>();
  const deltas = profile.timeDeltas ?? [];
  for (let index = 0; index < (profile.samples ?? []).length; index++) {
    const ms = (deltas[index + 1] ?? deltas[index] ?? 0) / 1000;
    self.set(profile.samples![index], (self.get(profile.samples![index]) ?? 0) + ms);
  }
  const functions = new Map<string, number>();
  const scripts = new Map<string, number>();
  let totalMs = 0;
  let idleMs = 0;
  for (const [id, ms] of self) {
    const frame = byId.get(id)?.callFrame;
    if (!frame) continue;
    totalMs += ms;
    if (frame.functionName === '(idle)' || frame.functionName === '(program)') {
      if (frame.functionName === '(idle)') idleMs += ms;
    }
    const script = frame.url ? frame.url.replace(/^.*\//, '').slice(0, 60) : frame.functionName.startsWith('(') ? frame.functionName : '(native)';
    const key = `${frame.functionName || '(anonymous)'} ${script}${frame.url ? ':' + (frame.lineNumber + 1) : ''}`;
    functions.set(key, (functions.get(key) ?? 0) + ms);
    scripts.set(script, (scripts.get(script) ?? 0) + ms);
  }
  const ranked = (map: Map<string, number>) =>
    [...map].sort((a, b) => b[1] - a[1]).slice(0, top).map(([name, ms]) => ({ name, ms: Math.round(ms * 10) / 10 }));
  return { totalMs: Math.round(totalMs), busyMs: Math.round(totalMs - idleMs), topFunctions: ranked(functions), topScripts: ranked(scripts) };
}
