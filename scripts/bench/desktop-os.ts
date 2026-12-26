#!/usr/bin/env node
// Chronolog Desktop in a real browser, on the bench's isolated packed host: a published desktop
// page (docs/tutorial/templates/desktop, created like scripts/test/browser/desktop-wm-e2e.test.ts,
// with the creating workspace agent online to admit devices) opened by fresh owner devices. Measures what a desktop user waits for:
//
//   load      the desktop's own marks (desktop.shell-visible, desktop.interactive,
//             desktop.session-ready) on a cold device (a visitor's private sandbox), then "Sign in"
//             until the shared launchers enable (`canWrite`: admitted, holding keys), and a warm reload
//   window    launcher click -> window frame, and -> terminal ready (.xterm), for the private
//             shell (local, no log write) and the shared shell (a wm openWindow on the log); and
//             click -> window frame for a shared app (Terminal REPL: process + window in one
//             operation, submitProcessWindow)
//   command   `echo` round trip in each shell: Enter -> the output line on screen
//   peer      a second device's view of the shared shell output (shared process across members)
//
// Every sample also records the host requests it caused. With --block ROUTE_REGEX, requests whose
// path matches fail throughout (e.g. a finality/notary route): the flows must still complete.
//
//   node scripts/bench/desktop-os.ts [--root DIR] [--runs 3] [--commands 5] [--block REGEX] [--out FILE]
import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { cpus, freemem, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { setGlobalDispatcher } from 'undici';
import type { Browser, BrowserContext, Locator, Page } from '@playwright/test';
import { FIXTURE_OWNER, chooseSeparateAccess, createLocalDispatcher, localCertificatePin, startAgentProgram } from '../first-app-fixture.ts';
import type { AgentLine } from '../first-app-fixture.ts';
import type { BenchRequestItem } from '../harness/front-worker.ts';
import type { H2Front } from '../harness/h2-front.ts';
import { hostLog as createHostLog } from './host.ts';
import { buildIdentity, prepareWorld } from './workspace.ts';
import type { BenchBuildIdentity, BenchWorld } from './workspace.ts';
import { launchBrowser, newProfile } from './browser.ts';
import type { BenchProfile } from './browser.ts';
import { aggregateRoutes, flattenPerf, perfCounters, summarize, table } from './stats.ts';
import type { NumericSummary, PerfSnapshot, RouteAggregate } from './stats.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';

interface DesktopSample {
  name: string;
  ms: number | null;
  hostRequests: number;
  routes?: Array<Pick<RouteAggregate, 'endpoint' | 'count' | 'statuses' | 'bytes' | 'requestBytes' | 'errors'>>;
  marks?: Record<string, number | null>;
  perf?: { phases: Record<string, number>; counters: Record<string, number> } | null;
  roundTripMs?: number;
  xtermAfterFrameMs?: number;
  visibleMs?: number;
  error?: string;
  url?: string;
  screenshot?: string;
  [key: string]: unknown;
}

interface DesktopRun {
  index: number;
  samples: DesktopSample[];
  errors?: unknown[];
}

interface DesktopOsReport {
  format: 'tendriller-bench-desktop-os-v1';
  startedAt: string;
  options: { runs: number; commands: number; block: string | null };
  environment: {
    measuredRoot: string;
    cpus: number;
    loadAverageAtStart: Array<number | null>;
    freeMemMiBAtStart: number;
    node: string;
    build: BenchBuildIdentity;
    chromium?: string;
    loadAverageAtEnd?: Array<number | null>;
  };
  runs: DesktopRun[];
  summary?: Record<string, Record<string, NumericSummary | string[]> & { errors: string[] }>;
  server?: RouteAggregate[];
  error?: string;
}

const root = resolve(import.meta.dirname, '../..');
const { values } = parseArgs({
  options: {
    root: { type: 'string' },
    port: { type: 'string', default: '8797' },
    runs: { type: 'string', default: '3' },
    commands: { type: 'string', default: '5' },
    block: { type: 'string' },
    out: { type: 'string' },
    headed: { type: 'boolean' },
    keep: { type: 'boolean' },
    'rate-limit': { type: 'string', default: '100000' },
  },
});
const runs = Number(values.runs);
const commands = Number(values.commands);
const port = Number(values.port);
const measured = resolve(values.root ?? root);
const outPath = resolve(values.out ?? join(root, 'test-results/bench', `desktop-os-${new Date().toISOString().replace(/[:.]/g, '-')}.json`));
const log = (message: string): void => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
const round = (value: number): number | null => (Number.isFinite(value) ? Math.round(value * 10) / 10 : null);
const MARKS = ['desktop.shell-visible', 'desktop.interactive', 'desktop.session-ready', 'canWrite'];
const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);

async function drawer(page: Page, selector: string): Promise<Locator> {
  if (!(await page.locator('#sidebar').isVisible())) await page.locator('#dock-toggle').click();
  return page.locator(selector);
}
const desktopMarks = (page: Page): Promise<Record<string, number | null>> =>
  page.evaluate(
    (names: string[]) =>
      Object.fromEntries(
        names.filter((name) => name.startsWith('desktop.')).map((name) => [name, performance.getEntriesByName(name)[0]?.startTime ?? null]),
      ),
    MARKS,
  );
/** Which host routes a step caused (count, bytes down and up), largest first. */
const briefRoutes = (items: BenchRequestItem[]) =>
  aggregateRoutes(items)
    .slice(0, 8)
    .map(({ endpoint, count, statuses, bytes, requestBytes, errors }) => ({
      endpoint, count, statuses, bytes, requestBytes, ...(errors ? { errors } : {}),
    }));
/** The page's boot timeline (`tendril.perf()`): phases and Chronolog's work counters. */
const bootPerf = (page: Page): Promise<{ phases: Record<string, number>; counters: Record<string, number> } | null> =>
  page
    .evaluate(() => {
      try {
        const win = window as typeof window & { tendril?: { perf?: () => unknown } };
        const perf = win.tendril?.perf?.();
        return perf ? (JSON.parse(JSON.stringify(perf)) as PerfSnapshot) : null;
      } catch {
        return null;
      }
    })
    .then((perf) => (perf ? { phases: flattenPerf(perf), counters: perfCounters(perf) } : null), () => null);
const waitMark = (page: Page, name: string, timeout: number) =>
  page.waitForFunction((n: string) => performance.getEntriesByName(n).length > 0, name, { timeout, polling: 50 });

const result: DesktopOsReport = {
  format: 'tendriller-bench-desktop-os-v1',
  startedAt: new Date().toISOString(),
  options: { runs, commands, block: values.block ?? null },
  environment: {
    measuredRoot: measured,
    cpus: cpus().length,
    loadAverageAtStart: loadavg().map(round),
    freeMemMiBAtStart: Math.round(freemem() / 2 ** 20),
    node: process.version,
    build: await buildIdentity(measured),
  },
  runs: [],
};
const checkpoint = async (): Promise<void> => {
  await mkdir(resolve(outPath, '..'), { recursive: true });
  await writeFile(outPath, JSON.stringify(result, null, 2) + '\n');
};
const directory = ownedTempDir('tbd-', { keep: values.keep });
let world: BenchWorld | undefined;
let browser: Browser | undefined;
let front: H2Front | undefined;
let agent: ReturnType<typeof startAgentProgram> | undefined;
const contexts: BrowserContext[] = [];
try {
  world = await prepareWorld({
    root: measured,
    directory,
    port,
    pages: [{ slug: 'desktop', template: 'desktop', browserFirst: false, access: 'write' }],
    log,
    rateLimit: Number(values['rate-limit']),
  });
  const page0 = world.pages.desktop;
  // As the desktop e2e does: the owner claims the page, and the workspace agent that created its
  // genesis (`--access write`) runs to admit each new browser device. (A browser-first desktop
  // opened as "workspace unavailable" here, integration b03d1ad7.)
  const claim = await fetch(page0.open_url, { redirect: 'manual', headers: { Cookie: `__Host-tendriller=${FIXTURE_OWNER.token}` } });
  await claim.body?.cancel();
  if (claim.status !== 303) throw Error(`desktop claim: HTTP ${claim.status}`);
  const agentEvents: AgentLine[] = [];
  agent = startAgentProgram({ cwd: world.app, preload: world.preload, cli: world.cli, events: agentEvents });
  await agent.waitFor((value: AgentLine) => value.page === page0.id && value.canAuthor === true, 'agent online for the desktop', 240_000);
  const hostLog = createHostLog(world.service);
  if (values.block) await hostLog.shape({ failRate: 1, routes: values.block });
  const { startH2Front } = await import('../harness/h2-front.ts');
  front = await startH2Front({ upstreamPort: port });
  browser = await launchBrowser({
    certificatePin: front.certificatePin ?? (await localCertificatePin(port)),
    port,
    frontPort: front.port,
    headless: !values.headed,
  });
  result.environment.chromium = browser.version();

  let current: Page | null = null;
  const timed = async (name: string, work: () => Promise<Record<string, unknown> | void>): Promise<DesktopSample> => {
    const seq = await hostLog.seq();
    const started = Date.now();
    try {
      const detail = await work();
      const ms = Date.now() - started;
      const items = await hostLog.since(seq);
      return { name, ms, hostRequests: items.length, routes: briefRoutes(items), ...(detail ?? {}) };
    } catch (error) {
      // A screenshot of the failing step, next to the result.
      const screenshot = outPath.replace(/\.json$/, '') + `-${name.replace(/\W+/g, '-')}-${Date.now()}.png`;
      await current?.screenshot({ path: screenshot }).catch(() => {});
      return {
        name,
        ms: null,
        error: String((error as Error)?.message ?? error).split('\n')[0].slice(0, 200),
        url: current?.url?.(),
        screenshot,
        hostRequests: (await hostLog.since(seq)).length,
      };
    }
  };
  /** Type a line into a terminal window and wait until `expect` appears on its screen. */
  const roundTrip = async (page: Page, win: Locator, expect: string): Promise<number> => {
    const xterm = win.locator('.xterm');
    await xterm.click();
    const marker = randomUUID().slice(0, 8);
    await page.keyboard.type(`echo ${expect}-${marker}`);
    const started = Date.now();
    await page.keyboard.press('Enter');
    await win.locator('.cterm-screen', { hasText: new RegExp(`\\n${expect}-${marker}\\r?\\n`) }).waitFor({ state: 'attached', timeout: 120_000 });
    return Date.now() - started;
  };

  let shared: { profile: BenchProfile; page: Page } | null = null;
  for (let index = 0; index < runs; index++) {
    log(`desktop: cold device ${index + 1}/${runs} (load ${loadavg()[0].toFixed(1)})`);
    const profile = await newProfile(browser, { label: `desktop-${index}` });
    contexts.push(profile.context);
    const page = (current = await profile.context.newPage());
    const run: DesktopRun = { index, samples: [] };
    // A visitor first gets the private sandbox or an anonymous shared one; "Sign in" (as the desktop e2e does)
    // makes this device a signed member, admitted by the agent, and enables the Shared scope.
    const load = await timed('cold load', async () => {
      await page.goto(page0.page_url, { waitUntil: 'commit', timeout: 120_000 });
      await waitMark(page, 'desktop.interactive', 180_000);
      await waitMark(page, 'desktop.session-ready', 60_000).catch(() => {});
      return { marks: await desktopMarks(page), perf: await bootPerf(page) };
    });
    run.samples.push(load);
    run.samples.push(
      await timed('sign in to shared', async () => {
        const link = page.locator('#status a', { hasText: 'Sign in' });
        if (await link.count()) {
          await link.click();
          await chooseSeparateAccess(page);
        }
        await page.waitForFunction(
          () => !document.querySelector('#status a') && document.documentElement.dataset.osMode === 'shared',
          null,
          { timeout: 180_000, polling: 50 },
        );
        return { marks: { ...(await desktopMarks(page)), canWrite: await page.evaluate(() => performance.now()) }, perf: await bootPerf(page) };
      }),
    );
    // Private shell: a local window, nothing on the log. In the Shared VM the launcher's context menu opens it privately.
    await (await drawer(page, '#open-local-shell')).click({ button: 'right' });
    run.samples.push(
      await timed('local shell window', async () => {
        await page.locator('.wm-menu [data-item="open-private"]').click();
        const win = page.locator('.wm-window.local[data-win-kind="terminal"]').last();
        await win.waitFor({ timeout: 60_000 });
        const frameMs = Date.now();
        await win.locator('.xterm').waitFor({ timeout: 120_000 });
        return { xtermAfterFrameMs: Date.now() - frameMs };
      }),
    );
    const local = page.locator('.wm-window.local[data-win-kind="terminal"]').last();
    for (let k = 0; k < commands; k++) run.samples.push(await timed('local echo', async () => ({ roundTripMs: await roundTrip(page, local, 'local') })));
    // Shared shell: a process and window on the log (in a Shared VM the Terminal launcher opens shared).
    run.samples.push(
      await timed('shared shell window', async () => {
        const before = await page.locator('.wm-window.shared[data-win-kind="terminal"]').count();
        await (await drawer(page, '#open-local-shell')).click();
        await page.waitForFunction(
          (prev: number) => document.querySelectorAll('.wm-window.shared[data-win-kind="terminal"]').length > prev,
          before,
          { timeout: 180_000, polling: 50 },
        );
        const frameMs = Date.now();
        await page.locator('.wm-window.shared[data-win-kind="terminal"] .xterm').last().waitFor({ timeout: 180_000 });
        return { xtermAfterFrameMs: Date.now() - frameMs };
      }),
    );
    const sharedWin = page.locator('.wm-window.shared[data-win-kind="terminal"]').last();
    for (let k = 0; k < commands; k++) run.samples.push(await timed('shared echo', async () => ({ roundTripMs: await roundTrip(page, sharedWin, 'shared') })));
    // A shared app (the Pi agent's TUI): its process and window are one operation (submitProcessWindow).
    await page.waitForFunction(() => (document.getElementById('open-pi') as HTMLButtonElement | null)?.disabled === false, null, { timeout: 60_000, polling: 50 });
    run.samples.push(
      await timed('shared app window', async () => {
        const before = await page.locator('.wm-window.shared[data-win-kind="tui"]').count();
        await (await drawer(page, '#open-pi')).click();
        await page.waitForFunction(
          (prev: number) => document.querySelectorAll('.wm-window.shared[data-win-kind="tui"]').length > prev,
          before,
          { timeout: 180_000, polling: 50 },
        );
      }),
    );
    // Another device of the room sees the shared shell's output.
    if (shared) {
      const peerPage = shared.page;
      run.samples.push(
        await timed('shared echo seen by peer', async () => {
          const marker = `peer-${randomUUID().slice(0, 8)}`;
          await sharedWin.locator('.xterm').click();
          await page.keyboard.type(`echo ${marker}`);
          const started = Date.now();
          await page.keyboard.press('Enter');
          await peerPage
            .locator('.wm-window.shared[data-win-kind="terminal"] .cterm-screen', { hasText: new RegExp(`\\n${marker}\\r?\\n`) })
            .first()
            .waitFor({ state: 'attached', timeout: 120_000 });
          return { visibleMs: Date.now() - started };
        }),
      );
    }
    // Warm reload of the same device.
    run.samples.push(
      await timed('warm reload', async () => {
        await page.reload({ waitUntil: 'commit' });
        await waitMark(page, 'desktop.interactive', 180_000);
        await waitMark(page, 'desktop.session-ready', 180_000).catch(() => {});
        return { marks: await desktopMarks(page), perf: await bootPerf(page) };
      }),
    );
    run.errors = profile.errors.slice(0, 10);
    result.runs.push(run);
    // The first device stays open as the peer of later ones.
    if (!shared) shared = { profile, page };
    else {
      await profile.context.close().catch(() => {});
      contexts.splice(contexts.indexOf(profile.context), 1);
    }
    await checkpoint();
  }
  // Summary per sample kind.
  const kinds = [...new Set(result.runs.flatMap((run) => run.samples.map((sample) => sample.name)))];
  const all = (name: string): DesktopSample[] => result.runs.flatMap((run) => run.samples.filter((sample) => sample.name === name));
  result.summary = Object.fromEntries(
    kinds.map((name) => {
      const sampleList = all(name);
      const numeric: Record<string, NumericSummary | string[]> = Object.fromEntries(
        ['ms', 'roundTripMs', 'xtermAfterFrameMs', 'visibleMs', 'hostRequests']
          .filter((key) => sampleList.some((s) => typeof s[key] === 'number' && Number.isFinite(s[key] as number)))
          .map((key) => [key, summarize(sampleList.map((s) => s[key] as number))]),
      );
      for (const mark of MARKS) {
        if (sampleList.some((s) => typeof s.marks?.[mark] === 'number' && Number.isFinite(s.marks[mark]))) {
          numeric[mark] = summarize(sampleList.map((s) => round(s.marks?.[mark] ?? NaN) ?? NaN));
        }
      }
      const errors = sampleList.filter((s) => s.error).map((s) => s.error!).slice(0, 3);
      return [name, { ...numeric, errors }];
    }),
  );
  result.server = aggregateRoutes(await hostLog.since(0)).slice(0, 25);
  result.environment.loadAverageAtEnd = loadavg().map(round);
  await checkpoint();
  const rows = Object.entries(result.summary).flatMap(([name, metrics]) =>
    Object.entries(metrics)
      .filter((entry): entry is [string, NumericSummary] => entry[0] !== 'errors')
      .map(([metric, value]) => ({ sample: name, metric, n: value.n, median: value.median, p90: value.p90, max: value.max })),
  );
  console.log('\n' + table(rows, ['sample', 'metric', 'n', 'median', 'p90', 'max']));
  for (const [name, metrics] of Object.entries(result.summary)) {
    if (metrics.errors.length) console.log(`${name} errors: ${metrics.errors.join(' | ')}`);
  }
  console.log(`\ndesktop-os: wrote ${outPath}`);
} catch (error) {
  result.error = String((error as Error)?.stack ?? error).split('\n').slice(0, 8).join('\n');
  await checkpoint().catch(() => {});
  console.error(result.error);
  process.exitCode = 1;
} finally {
  for (const context of contexts) await context.close().catch(() => {});
  await browser?.close().catch(() => {});
  await front?.close().catch(() => {});
  if (agent) await agent.stop().catch(() => {});
  await world?.host.dispose().catch(() => {});
  if (!values.keep) await rm(directory, { recursive: true, force: true }).catch(() => {});
  await dispatcher.close().catch(() => {});
}
