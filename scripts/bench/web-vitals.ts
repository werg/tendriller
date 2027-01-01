// Browser Core Web Vitals, Long Tasks, INP, JS Heap, DOM Node & rAF frame-smoothness telemetry
// for Desktop latency & UX benchmarks.
import type { BrowserContext, Page } from '@playwright/test';

export interface WebVitalsSnapshot {
  fcpMs: number | null;
  lcpMs: number | null;
  cls: number;
  inpMaxMs: number | null;
  inpP95Ms: number | null;
  interactionCount: number;
  longTaskCount: number;
  totalBlockingMs: number;
  maxLongTaskMs: number;
  jsHeapMiB: number | null;
  domNodes: number;
}

export interface FrameSmoothness {
  frames: number;
  frameP50Ms: number | null;
  frameP95Ms: number | null;
  frameMaxMs: number | null;
  droppedFrames: number;
}

const INIT_SCRIPT = `(() => {
  if (window.__chronologVitals) return;
  const state = {
    fcpMs: null,
    lcpMs: null,
    cls: 0,
    interactions: [],
    longTasks: [],
  };
  window.__chronologVitals = state;
  const observe = (type, opts, fn) => {
    try {
      const po = new PerformanceObserver(list => { for (const entry of list.getEntries()) fn(entry); });
      po.observe({ type, buffered: true, ...opts });
    } catch {}
  };
  observe('paint', {}, e => { if (e.name === 'first-contentful-paint' && state.fcpMs === null) state.fcpMs = e.startTime; });
  observe('largest-contentful-paint', {}, e => { state.lcpMs = e.startTime; });
  observe('layout-shift', {}, e => { if (!e.hadRecentInput) state.cls += e.value || 0; });
  observe('longtask', {}, e => { state.longTasks.push(e.duration); });
  observe('event', { durationThreshold: 16 }, e => {
    if (e.interactionId && e.duration > 0) state.interactions.push(e.duration);
  });
})();`;

export async function installWebVitals(target: BrowserContext | Page): Promise<void> {
  await target.addInitScript(INIT_SCRIPT);
}

const round1 = (value: number): number => Math.round(value * 10) / 10;
const round4 = (value: number): number => Math.round(value * 10000) / 10000;

export async function collectWebVitals(page: Page): Promise<WebVitalsSnapshot> {
  return page.evaluate(() => {
    const raw = (window as unknown as {
      __chronologVitals?: { fcpMs: number | null; lcpMs: number | null; cls: number; interactions: number[]; longTasks: number[] };
    }).__chronologVitals ?? { fcpMs: null, lcpMs: null, cls: 0, interactions: [], longTasks: [] };
    const r1 = (n: number) => Math.round(n * 10) / 10;
    const sorted = [...raw.interactions].sort((a, b) => a - b);
    const inpP95Ms = sorted.length ? r1(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))] ?? 0) : null;
    const inpMaxMs = sorted.length ? r1(sorted[sorted.length - 1] ?? 0) : null;
    const totalBlockingMs = r1(raw.longTasks.reduce((sum, d) => sum + Math.max(0, d - 50), 0));
    const maxLongTaskMs = raw.longTasks.length ? r1(Math.max(...raw.longTasks)) : 0;
    const mem = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory;
    const jsHeapMiB = typeof mem?.usedJSHeapSize === 'number' ? r1(mem.usedJSHeapSize / (1024 * 1024)) : null;
    return {
      fcpMs: raw.fcpMs === null ? null : r1(raw.fcpMs),
      lcpMs: raw.lcpMs === null ? null : r1(raw.lcpMs),
      cls: Math.round(raw.cls * 10000) / 10000,
      inpMaxMs,
      inpP95Ms,
      interactionCount: raw.interactions.length,
      longTaskCount: raw.longTasks.length,
      totalBlockingMs,
      maxLongTaskMs,
      jsHeapMiB,
      domNodes: document.getElementsByTagName('*').length,
    };
  });
}

/** Measure requestAnimationFrame cadence while `action` runs on `page`. */
export async function measureFrameSmoothness(page: Page, action: () => Promise<void>): Promise<FrameSmoothness> {
  await page.evaluate(() => {
    const w = window as unknown as { __rafProbe?: { active: boolean; gaps: number[]; last: number } };
    const probe = { active: true, gaps: [] as number[], last: performance.now() };
    w.__rafProbe = probe;
    const step = (now: number) => {
      if (!probe.active) return;
      probe.gaps.push(now - probe.last);
      probe.last = now;
      requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  });
  try {
    await action();
  } finally {
    await page.evaluate(() => {
      const w = window as unknown as { __rafProbe?: { active: boolean } };
      if (w.__rafProbe) w.__rafProbe.active = false;
    }).catch(() => {});
  }
  const gaps = await page.evaluate(() => {
    const w = window as unknown as { __rafProbe?: { gaps: number[] } };
    return w.__rafProbe?.gaps ?? [];
  });
  if (!gaps.length) return { frames: 0, frameP50Ms: null, frameP95Ms: null, frameMaxMs: null, droppedFrames: 0 };
  const sorted = [...gaps].sort((a, b) => a - b);
  const at = (q: number) => round1(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * q))] ?? 0);
  // Count frames exceeding 34 ms (~2 missed 60 Hz refreshes)
  const droppedFrames = gaps.filter(g => g > 34).length;
  return {
    frames: gaps.length,
    frameP50Ms: at(0.5),
    frameP95Ms: at(0.95),
    frameMaxMs: round4(sorted[sorted.length - 1] ?? 0),
    droppedFrames,
  };
}
