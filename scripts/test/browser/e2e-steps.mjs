// Named, bounded steps for the long browser e2e tests (commons-template, desktop-wm-e2e): each step
// prints when it starts and ends and a line every 30 s while it runs, and fails by name past its
// bound or the scenario's deadline, so a stall ends with diagnostics instead of node:test's silent
// timeout. Also: a bound for diagnostics and cleanup, and the host's OS images, provided once before
// a test's clock.

// The fill's bound: the bench's desktop-create filled the release's images into a local host in 819 s
export const FILL_BOUND_MS = 1_800_000;
// Left after a scenario's deadline for its diagnostics and cleanup, inside the test's timeout
export const DIAGNOSTICS_MS = 60_000;

/** `promise`'s value, or a line saying why there is none within `ms`: diagnostics and cleanup never hang. */
export function within(promise, ms, label) {
  let timer;
  return Promise.race([
    Promise.resolve(promise).catch(error => `${label}: ${error?.message ?? error}`),
    new Promise(resolve => { timer = setTimeout(() => resolve(`${label}: no answer within ${ms} ms`), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * A test's steps, logged as `[<label> +N s]`. `step(name, boundMs, run)` runs one; `mark(name)`
 * names where a long step has got to (the heartbeat and a failure say it); `limit(ms)` sets the
 * scenario's deadline, which caps every later step; `current()` is the last step or mark named.
 */
export function steps(label) {
  const started = Date.now();
  let deadline = Infinity, current = null;
  const say = message => console.error(`[${label} +${((Date.now() - started) / 1000).toFixed(1)} s] ${message}`);
  return {
    say,
    current: () => current,
    limit(ms) { deadline = Date.now() + ms; },
    mark(name) { current = name; say(name); stepTrace.push({ name, at: Date.now() }); },
    async step(name, boundMs, run) {
      const bound = Math.max(1_000, Math.min(boundMs, deadline - Date.now()));
      const began = Date.now();
      current = name;
      say(`${name}…`);
      stepTrace.push({ name, at: began });
      const beat = setInterval(() => say(`… still ${current === name ? name : `${name}, at ${current}`} (${Math.round((Date.now() - began) / 1000)} s of at most ${Math.round(bound / 1000)} s)`), 30_000);
      let timer;
      try {
        const value = await Promise.race([run(), new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error(`STEP_TIMEOUT: "${name}" did not finish within ${Math.round(bound / 1000)} s${current === name ? '' : ` (last at ${current})`}`)), bound);
        })]);
        say(`${name}: done in ${((Date.now() - began) / 1000).toFixed(1)} s`);
        return value;
      } finally {
        clearInterval(beat); clearTimeout(timer);
      }
    },
  };
}

/** The host's shared OS image roots and their states (`filling`, `complete`). */
export async function hostImages(service) {
  const listed = await fetch(`${service}/_tendril/shared/roots`, { signal: AbortSignal.timeout(10_000) });
  if (!listed.ok) return { listing: `HTTP ${listed.status}` };
  const { images = [] } = await listed.json();
  const states = {};
  for (const root of images) {
    states[root] = (await (await fetch(`${service}/_tendril/shared/roots/${root}`, { signal: AbortSignal.timeout(10_000) })).json()).state;
  }
  return states;
}

/**
 * As a deploy does: the host holds the release's OS images before any page, which names the host's
 * copy (docs/design/SHARED_OS_IMAGE.md). From the copy an earlier host with the same roots left,
 * else filled from this checkout (`provideImages`, scripts/lib/fixture-host-images.mjs); either
 * way the host then answers that it holds every root it admits whole. Call it right after the host
 * starts, before anything writes to it. Its lines stream; it is bounded by FILL_BOUND_MS.
 */
export async function provideHostImages({ step, say }, host) {
  const images = await step('the host\'s OS images', FILL_BOUND_MS + 60_000,
    () => host.provideImages({ log: line => say(`images: ${line}`), timeoutMs: FILL_BOUND_MS }));
  say(`host OS images: all ${images.roots} roots whole (${images.source === 'copy' ? 'copied' : images.source === 'fill' ? 'filled' : 'held'})`);
  return images;
}

/**
 * DESKTOP_TRACE=<dir>: every page of every context `browser` opens writes its Tendriller timeline
 * (`tendril:*` marks and spans, the desktop's `desktop.*` marks) and its slowest resources to
 * <dir>/<label>-<n>.json before the context closes, with the page's epoch time origin so the
 * entries line up with the scenario's step marks (`traceSteps`).
 */
export function traceBrowser(browser, dir = process.env.DESKTOP_TRACE) {
  if (!dir) return;
  let n = 0;
  const newContext = browser.newContext.bind(browser);
  browser.newContext = async (...args) => {
    const context = await newContext(...args);
    const label = `context-${n++}`;
    const close = context.close.bind(context);
    context.close = async (...closeArgs) => { await dumpContext(context, label, dir).catch(() => {}); return close(...closeArgs); };
    return context;
  };
}

async function dumpContext(context, label, dir) {
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  for (const [i, page] of context.pages().entries()) {
    const trace = await page.evaluate(() => {
      const entries = performance.getEntries()
        .filter(e => /^(?:tendril:|desktop\.)/u.test(e.name))
        .map(entry => /** @type {PerformanceMark} */ (entry)).map(e => ({ name: e.name, type: e.entryType, at: Math.round(e.startTime), ms: Math.round(e.duration), detail: e.detail ?? undefined }));
      const resources = performance.getEntriesByType('resource')
        .map(entry => /** @type {PerformanceResourceTiming} */ (entry)).map(r => ({ url: r.name.replace(/^https?:\/\/[^/]+/u, ''), at: Math.round(r.startTime), ms: Math.round(r.duration), bytes: r.transferSize, kind: r.initiatorType }));
      return { url: location.href, timeOrigin: performance.timeOrigin, entries,
        resourceTotals: { count: resources.length, bytes: resources.reduce((sum, r) => sum + (r.bytes || 0), 0) },
        slowest: resources.sort((a, b) => b.ms - a.ms).slice(0, 40) };
    }).catch(error => ({ error: String(error) }));
    await writeFile(`${dir}/${label}-${i}.json`, JSON.stringify(trace, null, 1));
  }
}

/** The scenario's step marks with epoch times, for DESKTOP_TRACE (written by `writeStepTrace`). */
export const stepTrace = [];
export async function writeStepTrace(dir = process.env.DESKTOP_TRACE) {
  if (!dir) return;
  const { mkdir, writeFile } = await import('node:fs/promises');
  await mkdir(dir, { recursive: true });
  await writeFile(`${dir}/steps.json`, JSON.stringify(stepTrace, null, 1));
}
