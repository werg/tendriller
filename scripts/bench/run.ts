#!/usr/bin/env node
// End-to-end performance benchmark: isolated packed host + published notes
// starter pages + real Chromium profiles. See scripts/bench/README.md.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, loadavg } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import type { Browser, Page } from '@playwright/test';
import { setGlobalDispatcher } from 'undici';
import { chooseSeparateAccess, createLocalDispatcher, localCertificatePin, startAgentProgram } from '../first-app-fixture.ts';
import type { AgentLine, AgentProgramHandle } from '../first-app-fixture.ts';
import { hostLog as createHostLog } from './host.ts';
import { measureDetailNavigation } from '../harness/detail-navigation.ts';
import { buildIdentity, prepareWorld } from './workspace.ts';
import type { BenchWorld } from './workspace.ts';
import { launchBrowser, measureLoad, meterHostFront, MILESTONES, newProfile, PRIVATE_PHASES, throttlePage } from './browser.ts';
import type { BenchProfile, LoadMeasurement, PageBench, Waterfall } from './browser.ts';
import { backgroundAfterFirstData, LARGE_FLAG_NAMES, largeFlagName, largeOptionsFromFlags, openOwnerTab, planLargePage, publishAtTip, seedLargePage, watchHistory } from './large-page.ts';
import { aggregateRoutes, checkpointPublicationCost, flattenPerf, medianRun, parseServerTiming, perfCounters, summarize, summarizeRuns, table } from './stats.ts';
import type { NumericSummary, RouteAggregate } from './stats.ts';
import { PAGE_CHECKPOINTS } from '../../session/log-page-checkpoints.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';
import { takeTurns } from './turns.ts';
import type { TurnCoordinator, TurnSide } from './turns.ts';
import type { H2Front } from '../harness/h2-front.ts';
import type { BenchRequestItem, SocketFrameEvent } from '../harness/front-worker.ts';

interface BenchSessionLike {
  extensions?: {
    call?: (name: string, args: unknown[]) => Promise<unknown>;
  };
}

interface BenchWindowTendril {
  transport?: {
    install?: (session: unknown) => unknown;
  };
  application?: {
    backend?: {
      submit: (req: {
        operationId: string;
        updates: Array<{ topic: string; input: { command: string; arguments: Record<string, unknown> } }>;
      }) => Promise<{ materialized: () => Promise<{ outcome?: string }> }>;
      status?: { pendingOperations?: number };
    };
  };
  perf?: () => {
    timeOrigin: number;
    entries: readonly { readonly t: number; readonly name: string; readonly ms?: number; readonly source?: string; readonly detail?: unknown }[];
  } | null;
}

type BenchWindow = Window & {
  __bench?: PageBench;
  __benchSession?: BenchSessionLike;
  __benchHistory?: Array<{ t: number; [key: string]: unknown }>;
  tendril?: BenchWindowTendril;
};

interface DomainCheckpointStatus {
  domain: string;
  tip?: number;
  checkpointed?: number;
  [key: string]: unknown;
}

interface LoadScenarioRecord {
  runs?: Array<Omit<LoadMeasurement, 'waterfall' | 'hostItems'> & { hostRoutes: RouteAggregate[] }>;
  summary?: Record<string, NumericSummary>;
  phases?: Record<string, NumericSummary>;
  counters?: Record<string, NumericSummary>;
  representative?: {
    run: number;
    waterfall: Waterfall;
    hostRoutes: RouteAggregate[];
  };
  releaseSavedAtMs?: number | null;
  error?: string;
  [key: string]: unknown;
}

interface BenchResult {
  format: string;
  startedAt: string;
  finishedAt?: string;
  options: Record<string, unknown>;
  environment: Record<string, unknown>;
  setup: Record<string, unknown>;
  checkpoints?: Record<string, unknown>;
  scenarios: Record<string, LoadScenarioRecord>;
  server: Record<string, unknown>;
  failures?: string[];
}

interface WarmState {
  fresh: BenchProfile;
  page: Page;
  load: LoadMeasurement;
}

const root = resolve(import.meta.dirname, '../..');
const execute = promisify(execFile);
const ALL = ['cold', 'warm', 'converge', 'fresh-large', 'private', 'large', 'navigation', 'agent', 'cold-agent', 'solo-join'];
// `large` (a long-lived page: thousands of ops, megabytes of notes) is opt-in.
const DEFAULT_SCENARIOS = ALL.filter((name) => name !== 'large');
/** The turn names (turns.ts) of a scenario that takes turns under more than its own. */
const TURNS: Record<string, string[]> = { private: ['private', 'private-warm'], large: ['large', 'large-phone'] };
const LARGE_FLAGS = LARGE_FLAG_NAMES.map((name) => largeFlagName(name, 'large-'));
// Report rows of the large-page load scenarios.
const LARGE_LOADS = ['large', 'large-warm', 'large-catchup', 'large-phone', 'large-phone-warm'];
const LARGE_KEYS = ['historyCurrent', 'backgroundMs', 'backgroundSpanMs', 'backgroundBytes', 'backgroundRequests', 'releaseSaved', 'documentFromServiceWorker'];
const USAGE = `Usage: npm run bench -- [options]
  --runs N            repetitions per load scenario (default 5)
  --ops N             operations for convergence scenarios (default 10)
  --scenarios LIST    comma list of ${ALL.join(',')} (default all but large)
  --items N           existing notes on the large page (default 200)
  --small-items N     existing notes on the small page (default 10)
  --shape email       small page shaped like a mail dashboard: every other note a 5-16 KB body
                      (use with --small-items 80)
  --throttle          4x CPU (CDP, page main thread) + 150 ms RTT injected at the host
  --cpu N             CPU slowdown factor (overrides --throttle's 4)
  --latency MS        injected RTT in ms (overrides --throttle's 150)
  --bandwidth KBPS    a slow line during the measurements: kbit/s each way, shared by all the browser's
                      traffic (Worker requests included), with --latency applied on it (not with --h1)
  --root DIR          checkout whose built dist/ + server/public are measured (default this repo;
                      e.g. a clean git worktree built with npm run build)
  --port N            loopback HTTPS port (default 8795)
  --out FILE          result JSON (default test-results/bench/<timestamp>.json)
  --rate-limit N      raise the host's request-rate bindings to at least N/min (default 100000;
                      0 keeps the production values, e.g. PAGE_RATE 600)
  --h1                browsers talk to the host over Miniflare's HTTP/1.1 directly (default: through an
                      HTTP/2 front, as to Cloudflare; HTTP/1.1's six connections per host distort load)
  --frames            proxy WebSockets and record host-to-client frames (cold-agent runs keep them)
  --heap-snapshot     write a V8 heap snapshot of this process (after a full collection) at the first large
                      cold visit, next to the result JSON (<out>-host.heapsnapshot)
  --cpu-profile       save DevTools CPU profiles (page + workers) of the first cold, warm reload and fresh-large run
                      next to the result JSON, and print their top self-time functions
  --large-runs N      cold loads per large-page variant (desktop, phone; default --runs)
  --large-ops N, --large-notes N, --large-deletes N, --large-records N, --large-state-bytes N, --large-seed N
                      the large page's fixture (scripts/bench/large-page.ts; defaults 5000 ops,
                      ~5 MiB of notes of at most 2,000 characters)
  --large-gap N       catch-up: after the first desktop warm reopen the owner writes N notes, then the
                      device reopens (scenario large-catchup; default 0, off)
  --large-phone-cpu N CPU slowdown of the phone variant (default 4; viewport 390x844)
  --skip-cold-object  skip the large page's cold page-object visit (restarts the local host)
  --headed            show the browser
  --keep              keep the temporary world directory
  --turns DIR         take turns, visit by visit, with a second run using the same directory (paired.ts)
  --side a|b          this run's side of the turns
  --turn-start 0|1    which side measures first (0: a)`;

type Flags = Record<
  | 'turns'
  | 'side'
  | 'turn-start'
  | 'runs'
  | 'ops'
  | 'bandwidth'
  | 'scenarios'
  | 'large-runs'
  | 'large-gap'
  | 'large-phone-cpu'
  | 'items'
  | 'small-items'
  | 'shape'
  | 'cpu'
  | 'latency'
  | 'port'
  | 'root'
  | 'out'
  | 'rate-limit'
  | 'write-block',
  string
> &
  Partial<Record<'help' | 'skip-cold-object' | 'heap-snapshot' | 'throttle' | 'headed' | 'keep' | 'cpu-profile' | 'h1' | 'frames', boolean>> & {
    [flag: string]: string | boolean | undefined;
  };

const values = parseArgs({
  options: {
    runs: { type: 'string', default: '5' },
    ops: { type: 'string', default: '10' },
    scenarios: { type: 'string', default: DEFAULT_SCENARIOS.join(',') },
    ...Object.fromEntries(LARGE_FLAGS.map((name) => [name, { type: 'string' }])),
    'large-runs': { type: 'string' },
    'large-gap': { type: 'string', default: '0' },
    'large-phone-cpu': { type: 'string', default: '4' },
    'skip-cold-object': { type: 'boolean' },
    'heap-snapshot': { type: 'boolean' },
    items: { type: 'string', default: '200' },
    'small-items': { type: 'string', default: '10' },
    shape: { type: 'string', default: 'plain' },
    throttle: { type: 'boolean' },
    cpu: { type: 'string' },
    latency: { type: 'string' },
    bandwidth: { type: 'string' },
    port: { type: 'string', default: '8795' },
    root: { type: 'string' },
    out: { type: 'string' },
    headed: { type: 'boolean' },
    keep: { type: 'boolean' },
    'cpu-profile': { type: 'boolean' },
    h1: { type: 'boolean' },
    frames: { type: 'boolean' },
    'rate-limit': { type: 'string', default: '100000' },
    turns: { type: 'string' },
    side: { type: 'string' },
    'turn-start': { type: 'string', default: '0' },
    help: { type: 'boolean' },
  },
}).values as Flags;

if (values.help) {
  console.log(USAGE);
  process.exit(0);
}
const int = (name: string, min = 1): number => {
  const value = Number(values[name]);
  if (!Number.isSafeInteger(value) || value < min) throw Error(`--${name} must be an integer >= ${min}`);
  return value;
};
const runs = int('runs');
const ops = int('ops');
const items = int('items');
const smallItems = int('small-items');
const port = int('port', 1024);
const largeRuns = values['large-runs'] === undefined ? runs : int('large-runs');
const largePhoneCpu = int('large-phone-cpu');
const largeGap = int('large-gap', 0);
const scenarios = values.scenarios.split(',').map((value) => value.trim()).filter(Boolean);
for (const scenario of scenarios) if (!ALL.includes(scenario)) throw Error(`Unknown scenario ${scenario}. ${USAGE}`);
// Validated now, so a bad --large-* flag fails before the world is set up.
const largePlan = scenarios.includes('large') ? planLargePage(largeOptionsFromFlags(values, 'large-')) : null;
const shape = values.shape;
if (!['plain', 'email'].includes(shape)) throw Error(`Unknown --shape ${shape}. ${USAGE}`);
const throttle = {
  cpu: values.cpu ? Number(values.cpu) : values.throttle ? 4 : 1,
  latencyMs: values.latency ? Number(values.latency) : values.throttle ? 150 : 0,
  ...(values.bandwidth ? { kbps: int('bandwidth') } : {}),
};
if (throttle.kbps && values.h1) throw Error(`--bandwidth needs the HTTP/2 front, so not --h1. ${USAGE}`);
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outPath = resolve(values.out ?? join(root, 'test-results/bench', `${stamp}${throttle.cpu > 1 || throttle.latencyMs || throttle.kbps ? '-throttled' : ''}.json`));

const measured = resolve(values.root ?? root);
const profileDir = values['cpu-profile'] ? outPath.replace(/\.json$/, '') + '-profiles' : null;
const profiled = new Set<string>();
const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);
const log = (message: string): void => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
const sleep = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
/** The settlement windows of the bench host's page logs (see prepareWorld below). */
const BENCH_PAGE_SETTLEMENT = Object.freeze({ quietMs: 10_000, intervalMs: 5_000 });

/**
 * Where a device's checkpoint start stands (held, taken, or why not), Chronolog's work counters on
 * it and what its page shows: what a slow or stuck visit waited on. Measurement only.
 */
function deviceDiagnostics(page: Page): Promise<unknown> {
  return page
    .evaluate(async () => {
      const extensions = (window as BenchWindow).__benchSession?.extensions;
      if (typeof extensions?.call !== 'function') return null;
      const call = (name: string) =>
        extensions.call!(name, []).catch((error: unknown) => ({
          error: String((error as Error)?.message ?? error),
        }));
      const text = (selector: string) => document.querySelector(selector)?.textContent?.trim().slice(0, 300) ?? null;
      const countEl = document.querySelector('#count') as HTMLElement | null;
      return {
        checkpoints: await call('log.checkpointStatus'),
        counters: await call('log.perfCounters'),
        page: {
          notes: document.querySelectorAll('#notes li').length,
          viewError: (document.querySelector('#view-error') as HTMLElement | null)?.hidden === false ? text('#view-error') : null,
          count: { ...countEl?.dataset },
          connection: text('#connection'),
        },
      };
    })
    .catch((error: unknown) => ({ error: String((error as Error)?.message ?? error) }));
}

/**
 * Catch the page session the notes page registers with `tendril.transport.install` (window.tendril
 * is frozen, so a copy with a wrapped `transport` is defined in its place, as mesh.ts does), so
 * the owner tab can read `log.checkpointStatus` (and a new device its own diagnostics). Measurement only.
 */
function captureSession(): void {
  const define = Object.defineProperty;
  Object.defineProperty = function <T>(target: T, key: PropertyKey, descriptor: PropertyDescriptor): T {
    if (
      target === (window as unknown) &&
      key === 'tendril' &&
      (descriptor?.value as BenchWindowTendril | undefined)?.transport?.install
    ) {
      Object.defineProperty = define;
      const api = descriptor.value as BenchWindowTendril;
      const transport = api.transport!;
      const wrapped = Object.freeze({
        ...transport,
        install(session: unknown) {
          (window as BenchWindow).__benchSession = session as BenchSessionLike;
          return transport.install!(session);
        },
      });
      const copy = Object.create(Object.getPrototypeOf(api), {
        ...Object.getOwnPropertyDescriptors(api),
        transport: { value: wrapped, enumerable: true },
      });
      descriptor = { ...descriptor, value: Object.freeze(copy) };
    }
    return define.call(Object, target, key, descriptor) as T;
  };
}

const build = await buildIdentity(measured);
const git = async (args: string[]): Promise<string> => (await execute('git', args, { cwd: measured })).stdout.trim();
const result: BenchResult = {
  format: 'tendriller-bench-v1',
  startedAt: new Date().toISOString(),
  options: {
    runs,
    ops,
    items,
    smallItems,
    shape,
    scenarios,
    throttle,
    port,
    ...(largePlan ? { large: { ...largePlan.options, runs: largeRuns, phoneCpu: largePhoneCpu, expectedNotes: largePlan.expectedNotes } } : {}),
  },
  environment: {
    measuredRoot: measured,
    cpus: cpus().length,
    loadAverageAtStart: loadavg().map((v) => Math.round(v * 10) / 10),
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    gitHead: await git(['rev-parse', 'HEAD']),
    gitDirtyFiles: (await git(['status', '--porcelain'])).split('\n').filter(Boolean).length,
    build,
  },
  setup: {},
  scenarios: {},
  server: {},
};
log(`bench: engine ${build.engineSha256.slice(0, 12)} built ${build.engineArchiveBuiltAt}; throttle ${JSON.stringify(throttle)}`);

if (values.turns && !['a', 'b'].includes(values.side)) throw Error(`--turns needs --side a or b. ${USAGE}`);
const turns: TurnCoordinator | null = values.turns
  ? await takeTurns({ directory: resolve(values.turns), side: values.side as TurnSide, start: int('turn-start', 0) })
  : null;
/** A measured visit, in its turn when a second run shares this machine. */
const inTurn = <T>(scenario: string, index: number, work: () => Promise<T>): Promise<T> =>
  turns ? turns.turn(scenario, index, work) : work();

const directory = ownedTempDir('tbn-', { keep: values.keep });
let world: BenchWorld | undefined;
let browser: Browser | undefined;
let agent: AgentProgramHandle | null | undefined;
let front: H2Front | undefined;
// Every agent-program stdout line with its arrival time (wall clock), for timing what it reports.
const agentLines: Array<{ at: number; value: AgentLine }> = [];
const profiles: BenchProfile[] = [];
try {
  const setupStarted = Date.now();
  // Page logs settle within 10 s here instead of a deployed host's 5 minutes (TEST_PAGE_SETTLEMENT_JSON,
  // loopback only), with the deployed host's 5 s statement interval: the scenarios open pages whose
  // notes are older than the settlement window, as a reader of a page usually does, so the owner's
  // checkpoint can cover them (a checkpoint holds only final facts) and a warm reload sees no fact
  // turn final between two reloads.
  world = await prepareWorld({
    root: measured,
    directory,
    port,
    pages: ['small', 'large', ...(scenarios.includes('private') ? ['private'] : []), ...(largePlan ? ['bulk'] : [])],
    log,
    frames: Boolean(values.frames),
    rateLimit: Number(values['rate-limit']),
    pageSettlement: BENCH_PAGE_SETTLEMENT,
  });
  result.setup.worldMs = Date.now() - setupStarted;
  result.setup.pages = world.pages;
  result.setup.chronolog = world.chronolog;
  const activeWorld = world;
  const hostLog = createHostLog(activeWorld.service);
  const setupSeq = await hostLog.seq();
  // The large scenario's cold page-object visit restarts the host, which empties the front
  // Worker's request log: what it held is kept here.
  const hostItemsBeforeRestart: BenchRequestItem[] = [];
  let hostRestarted = false;

  if (!values.h1) {
    const { precompressedFiles, startH2Front } = await import('../harness/h2-front.ts');
    front = await startH2Front({ upstreamPort: port, precompressed: precompressedFiles(join(measured, 'server/public')) });
    meterHostFront(front);
    log(`bench: browsers reach the host through an HTTP/2 front on port ${front.port}`);
  }
  result.environment.protocol = front ? 'h2' : 'http/1.1';
  browser = await launchBrowser({
    certificatePin: front?.certificatePin ?? (await localCertificatePin(port)),
    port,
    frontPort: front?.port,
    headless: !values.headed,
  });
  const activeBrowser = browser;
  result.environment.chromium = activeBrowser.version();
  const profile = async (options: Parameters<typeof newProfile>[1]): Promise<BenchProfile> => {
    const value = await newProfile(activeBrowser, options);
    profiles.push(value);
    return value;
  };

  // The owner's first browser creates each page's data (browser-first) and stays
  // online for the whole run as the member that admits every new device.
  log('bench: owner browser creates page data and seeds notes');
  // No measurement reads the owner's requests; recording them would keep each seeding write's body in this process
  const owner = await profile({ label: 'owner', expected: 0, recordRequests: false });
  await owner.context.addInitScript(captureSession);
  const ownerTabs: Record<string, Page> = {};
  const seedSeq = await hostLog.seq();
  for (const [slug, count] of [
    ['small', smallItems],
    ['large', items],
    ...(scenarios.includes('private') ? [['private', smallItems]] : []),
  ] as Array<[string, number]>) {
    const tab = (ownerTabs[slug] = await owner.context.newPage());
    const started = Date.now();
    await tab.goto(activeWorld.pages[slug].page_url);
    await chooseSeparateAccess(tab);
    await tab.waitForFunction(() => (window as BenchWindow).__bench?.marks.canAuthor !== undefined, null, { timeout: 120_000 });
    const created = Date.now() - started;
    const seedStarted = Date.now();
    // `--shape email` (small page): like a mail dashboard's cached threads, every other note is a
    // 5-16 KB body; raw submits bypass the 2,000-character putNote command bound (the reducer has none).
    const large = shape === 'email' && slug === 'small';
    const refused = await tab.evaluate(
      async ({ count, large }) => {
        // Bounded batches: the session worker limits concurrent pending requests.
        const backend = (window as BenchWindow).tendril!.application!.backend!;
        const refused: string[] = [];
        const body = (offset: number): string => {
          if (!large || offset % 2) return `seed note ${offset}`;
          const size = 5_120 + (((offset * 2_654_435_761) >>> 0) % (11 * 1_024));
          const words = 'thread reply invoice meeting schedule attachment forward regards quarterly update'.split(' ');
          let text = `seed thread ${offset}: `;
          for (let i = 0; text.length < size; i++) text += words[(offset + i * 7) % words.length] + (i % 13 ? ' ' : '.\n');
          return text.slice(0, size);
        };
        for (let index = 0; index < count; index += 16) {
          const pending: Array<{ materialized: () => Promise<{ outcome?: string }> }> = [];
          for (let offset = index; offset < Math.min(count, index + 16); offset++) {
            pending.push(
              await backend.submit({
                operationId: crypto.randomUUID(),
                updates: [{ topic: 'notes', input: { command: 'putNote', arguments: { noteId: crypto.randomUUID(), text: body(offset) } } }],
              }),
            );
          }
          for (const done of await Promise.all(pending.map((operation) => operation.materialized()))) {
            if (done?.outcome !== 'accepted') refused.push(JSON.stringify(done).slice(0, 300));
          }
        }
        return refused;
      },
      { count, large },
    );
    // A seeded write the page refused never shows: say why, before waiting for it
    if (refused.length) log(`bench: ${slug} page: ${refused.length} of ${count} seeded notes not accepted, first ${refused[0]}`);
    await tab
      .waitForFunction((count) => document.querySelectorAll('#notes li').length >= count, count, { timeout: 120_000 })
      .catch(async (error: unknown) => {
        log(`bench: ${slug} page short of ${count} notes; diagnostics ${JSON.stringify(await deviceDiagnostics(tab))}`);
        throw error;
      });
    const seedMs = Date.now() - seedStarted;
    result.setup[slug] = {
      items: count,
      shape: large ? 'email' : 'plain',
      firstBrowserCreateMs: created,
      seedMs,
      seedMsPerOp: Math.round((seedMs / count) * 10) / 10,
    };
    log(`bench: ${slug} page has ${count} notes (create ${created} ms, seed ${seedMs} ms)`);
  }
  result.server.setup = aggregateRoutes(await hostLog.since(0));
  // With a line, its latency is part of it; without one the host adds it.
  const hostLatency = throttle.kbps ? 0 : throttle.latencyMs;
  if (throttle.kbps && front) front.setLine({ kbps: throttle.kbps, latencyMs: throttle.latencyMs });
  if (hostLatency) await hostLog.setLatency(hostLatency);
  const scenarioSeq = await hostLog.seq();

  // A failing scenario is recorded and later scenarios still run; results are
  // checkpointed after every scenario so a crash never loses earlier measurements.
  const checkpoint = async (): Promise<void> => {
    await mkdir(resolve(outPath, '..'), { recursive: true });
    await writeFile(outPath, JSON.stringify(result, null, 2) + '\n');
  };
  const runScenario = async (name: string, work: () => Promise<void>): Promise<void> => {
    const started = Date.now();
    try {
      await work();
    } catch (error) {
      const message = String((error as Error)?.stack ?? error).split('\n').slice(0, 6).join('\n');
      result.scenarios[name] = { ...result.scenarios[name], error: message };
      result.failures = [...(result.failures ?? []), name];
      log(`bench: ${name} FAILED after ${Date.now() - started} ms: ${message.split('\n')[0]}`);
    }
    for (const left of TURNS[name] ?? [name]) await turns?.leave(left);
    await checkpoint();
  };
  /** The agent program (admitted by the online owner browser), started unless it runs; every stdout line is timestamped. */
  let agentStart: Promise<{ events: AgentLine[]; started: number; hubMs: number }> | null = null;
  const agentProgram = (): Promise<{ events: AgentLine[]; started: number; hubMs: number }> =>
    (agentStart ??= (async () => {
      log('bench: start agent program (admitted by the online owner browser)');
      const events: AgentLine[] = [];
      const started = Date.now();
      // The agent's own boot/admission timeline (same clock as the browser's), one JSON line per entry.
      const agentPreload = join(directory, 'agent-timeline.mjs');
      await writeFile(
        agentPreload,
        `import ${JSON.stringify(pathToFileURL(activeWorld.preload).href)};
import { appendFileSync } from 'node:fs';
const { onTimeline } = await import(${JSON.stringify(pathToFileURL(join(activeWorld.app, 'node_modules/@tendriller/core/session/timeline.mjs')).href)});
const sink = ${JSON.stringify(join(directory, 'agent-timeline.jsonl'))};
onTimeline(entry => { try { appendFileSync(sink, JSON.stringify(entry) + '\\n'); } catch {} });
// Event-loop stalls of 100 ms or more, as spans on the same clock (QuickJS replay and other
// synchronous work blocks every page this program serves).
const { performance } = await import('node:perf_hooks');
let expected = performance.timeOrigin + performance.now() + 20;
setInterval(() => {
  const now = performance.timeOrigin + performance.now(), late = now - expected;
  if (late >= 100) { try { appendFileSync(sink, JSON.stringify({ name: 'agent:event-loop-stall', at: expected, ms: Math.round(late) }) + '\\n'); } catch {} }
  expected = now + 20;
}, 20).unref();
`,
      );
      agent = startAgentProgram({
        cwd: activeWorld.app,
        preload: agentPreload,
        cli: activeWorld.cli,
        events,
        onLine: (line: string) => {
          try {
            agentLines.push({ at: Date.now(), value: JSON.parse(line) as AgentLine });
          } catch {}
        },
      });
      await agent.waitFor((value) => value.hub === 'connected', 'hub connection', 120_000);
      return { events, started, hubMs: Date.now() - started };
    })().catch(async (error: unknown) => {
      await stopAgent();
      throw error;
    })); // the next scenario starts one of its own
  /**
   * The running agent program, once it is admitted on `slugs`. Without any: on every page the owner has
   * opened, since a page it still replays blocks the others. A page nobody has opened yet (`bulk` before
   * `large`) admits no agent, so no scenario waits for one.
   */
  const startAgent = async (slugs: string[] = Object.keys(ownerTabs)): Promise<{ hubMs: number; admittedMs: number }> => {
    const { events, started, hubMs } = await agentProgram();
    for (const slug of slugs) {
      await agent!.waitFor((value) => value.page === activeWorld.pages[slug].id && value.canAuthor === true, `${slug} page admitted`, 180_000).catch((error: unknown) => {
        // Keep the agent program's own status reports with the failure.
        throw Error(
          `${String((error as Error)?.message ?? error).split('\n')[0]}; key diagnoses: ${JSON.stringify(events.filter((event) => event.keyDiagnosis))}; last agent events: ${JSON.stringify(events.slice(-12))}`.slice(
            0,
            6000,
          ),
        );
      });
    }
    return { hubMs, admittedMs: Date.now() - started };
  };
  const stopAgent = async (): Promise<void> => {
    const running = agent;
    agent = null;
    agentStart = null;
    await running?.stop();
  };
  const loadScenario = (name: string, loads: LoadMeasurement[]): void => {
    const summary = summarizeRuns(loads.map((load) => load.metrics));
    const phases = summarizeRuns(loads.map((load) => flattenPerf(load.perf)));
    const counters = summarizeRuns(loads.map((load) => perfCounters(load.perf)));
    const representative = medianRun(loads, 'dataRendered');
    result.scenarios[name] = {
      runs: loads.map(({ waterfall: _waterfall, hostItems, ...load }) => ({ ...load, hostRoutes: aggregateRoutes(hostItems) })),
      summary,
      phases,
      counters,
      ...(representative
        ? {
            representative: {
              run: loads.indexOf(representative),
              waterfall: representative.waterfall,
              hostRoutes: aggregateRoutes(representative.hostItems),
            },
          }
        : {}),
    };
    const timedOut = loads.filter((load) => load.timedOut);
    if (timedOut.length) throw Error(`${name}: ${timedOut.length} load(s) timed out: ${timedOut[0].timedOut}`);
    log(`bench: ${name}: dataRendered median ${summary.dataRendered?.median} ms p90 ${summary.dataRendered?.p90} ms`);
  };
  const coldLoad = async (
    slug: string,
    expected: number,
    label: string,
    {
      viewport,
      cpu = throttle.cpu,
      initScript,
      timeoutMs,
      profileUntil,
      heapSnapshot,
    }: {
      viewport?: { width: number; height: number };
      cpu?: number;
      initScript?: (arg?: unknown) => void;
      timeoutMs?: number;
      profileUntil?: string;
      heapSnapshot?: string;
    } = {},
  ): Promise<WarmState> => {
    const fresh = await profile({ label, expected, ...(viewport ? { viewport } : {}) });
    if (initScript) await fresh.context.addInitScript(initScript);
    // The new device's session too, for its diagnostics below
    await fresh.context.addInitScript(captureSession);
    const page = await fresh.context.newPage();
    await throttlePage(page, { cpu });
    const load = await measureLoad({
      profile: fresh,
      page,
      url: activeWorld.pages[slug].page_url,
      hostLog,
      ...(timeoutMs ? { timeoutMs } : {}),
      ...(heapSnapshot ? { heapSnapshot } : {}),
      ...(profileDir && !profiled.has(slug) ? { cpuProfile: join(profileDir, `${label}`), ...(profileUntil ? { profileUntil } : {}) } : {}),
    });
    profiled.add(slug);
    load.errors = fresh.errors;
    // Where the new device's checkpoint start stands (held, taken, or why not) and Chronolog's work
    // counters on it: what a slow or stuck first visit waited on
    load.diagnostics = await deviceDiagnostics(page);
    if (load.timedOut) log(`bench: ${label} timed out; diagnostics ${JSON.stringify(load.diagnostics)}`);
    // The admitting owner tab's timeline during this load, rebased onto the new device's clock
    // (same machine), so admission shows both sides: attest -> owner admit -> keys arrive.
    load.ownerEntries = await ownerTabs[slug]
      .evaluate(() => {
        const perf = (window as BenchWindow).tendril?.perf?.();
        return perf ? { timeOrigin: perf.timeOrigin, entries: perf.entries } : null;
      })
      .then((ownerPerf) =>
        ownerPerf
          ? ownerPerf.entries
              .map((entry) => ({ ...entry, t: Math.round((entry.t + ownerPerf.timeOrigin - load.timeOrigin) * 10) / 10 }))
              .filter((entry) => entry.t >= 0 && entry.t <= (load.metrics.dataRendered ?? Infinity) + 100)
          : [],
      )
      .catch(() => []);
    if (load.perf) {
      for (const entry of load.ownerEntries) {
        if (entry.ms === undefined) {
          const key = `owner ${entry.name}`;
          if (!(key in (load.perf.marks ??= {}))) load.perf.marks[key] = entry.t;
        } else {
          const key = `owner ${entry.name}`;
          if (!(key in (load.perf.spans ??= {}))) load.perf.spans[key] = { start: entry.t, ms: entry.ms };
        }
      }
    }
    return { fresh, page, load };
  };

  /**
   * The owner tab's checkpoint status of a page (`log.checkpointStatus`): per domain, its final
   * facts (`tip`) and how many the device's newest checkpoint covers (`checkpointed`).
   */
  const checkpointStatus = (slug: string): Promise<DomainCheckpointStatus[] | null> =>
    ownerTabs[slug].evaluate(async () => {
      const extensions = (window as BenchWindow).__benchSession?.extensions;
      return typeof extensions?.call === 'function' ? ((await extensions.call('log.checkpointStatus', []).catch(() => null)) as DomainCheckpointStatus[] | null) : null;
    });
  /**
   * The owner's own writes of a page its signers refused for good (`session.ownWrite.refused:<code>`,
   * budget 0: a write the user made never vanishes) and those written again after a late refusal,
   * from the owner tab's work counters. Null when the counters cannot be read (the gate fails it).
   */
  const ownWrites = (slug: string) =>
    ownerTabs[slug]
      .evaluate(async () => {
        const extensions = (window as BenchWindow).__benchSession?.extensions;
        const counters = typeof extensions?.call === 'function' ? await extensions.call('log.perfCounters', []).catch(() => null) : null;
        if (counters === null || typeof counters !== 'object') return null;
        const entries = Object.entries(counters as Record<string, unknown>);
        const sum = (prefix: string) => entries.reduce((total, [key, value]) => total + (key.startsWith(prefix) && typeof value === 'number' ? value : 0), 0);
        return {
          ownWritesRefused: sum('session.ownWrite.refused:'),
          ownWritesRewritten: sum('session.ownWrite.rewritten:'),
          refusedCodes: Object.fromEntries(entries.filter(([key]) => key.startsWith('session.ownWrite.refused:'))),
        };
      })
      .catch(() => null);
  /**
   * Wait (bounded) until all `count` seeded notes of a page are final and the owner published a
   * checkpoint within one cadence step of them. A page of fewer than `publishEvery` notes gets its
   * first one too, once it was quiet for a while (Chronolog `checkpoints.quietMs`): a new device that
   * comes before it replays the page, which is another workload than the one budgeted.
   * `checkpoint` false: wait for the final notes alone. A tab counts the checkpoints it published or
   * started from since it opened, so a reopened owner tab reads 0 for the one that its page has.
   */
  const awaitSettled = async (slug: string, count: number, { checkpoint: needsCheckpoint = true } = {}) => {
    const limitMs = PAGE_CHECKPOINTS.minIntervalMs * 2 + 30_000;
    const started = Date.now();
    let status: DomainCheckpointStatus[] | null = null;
    while (Date.now() - started < limitMs) {
      status = await checkpointStatus(slug).catch(() => null);
      const domains = (status ?? []).filter((domain) => (domain.tip ?? 0) > 0);
      const tip = domains.reduce((sum, domain) => sum + (domain.tip ?? 0), 0);
      if (tip >= count && domains.every((domain) => !needsCheckpoint || (domain.checkpointed ?? 0) > 0 && (domain.tip ?? 0) - (domain.checkpointed ?? 0) < PAGE_CHECKPOINTS.publishEvery)) {
        return { covered: true, waitMs: Date.now() - started, status, ...(await ownWrites(slug)) };
      }
      await sleep(1_000);
    }
    return { covered: false, waitMs: Date.now() - started, status, ...(await ownWrites(slug)) };
  };
  // Every scenario opens settled pages, as a page's readers usually meet it: the seeded notes are
  // final and the owner published the checkpoint its cadence owes (a new device starts from it).
  // Then record what the publications cost the service for each seeded page.
  await runScenario('checkpoints', async () => {
    const small = await awaitSettled('small', smallItems);
    const large = await awaitSettled('large', items);
    const privatePage = ownerTabs.private ? await awaitSettled('private', smallItems) : null;
    const settled = [small, large, ...(privatePage ? [privatePage] : [])];
    const covered = settled.every((page) => page.covered);
    const waitMs = settled.reduce((sum, page) => sum + page.waitMs, 0);
    log(`bench: seeded pages ${covered ? 'settled' : 'NOT settled'} after ${waitMs} ms: ${JSON.stringify({ small: small.status, large: large.status, private: privatePage?.status })}`);
    const hostItems = await hostLog.since(seedSeq);
    result.checkpoints = {
      cadence: { ...PAGE_CHECKPOINTS },
      settlement: { ...BENCH_PAGE_SETTLEMENT },
      small: { ...small, ...checkpointPublicationCost(hostItems, activeWorld.pages.small.id) },
      large: { ...large, ...checkpointPublicationCost(hostItems, activeWorld.pages.large.id) },
    };
    log(
      `bench: checkpoint publications: small ${JSON.stringify(checkpointPublicationCost(hostItems, activeWorld.pages.small.id))}, large ${JSON.stringify(checkpointPublicationCost(hostItems, activeWorld.pages.large.id))}`,
    );
    if (!covered) {
      throw Error(`seeded pages not settled with a checkpoint within ${PAGE_CHECKPOINTS.publishEvery} facts after ${waitMs} ms`);
    }
  });
  /** Wait until the release is saved for offline use (the page's Service Worker activated); ms since navigation. */
  const releaseSaved = (page: Page, limitMs: number): Promise<number | null> =>
    page.evaluate(async (limit) => {
      const started = performance.now();
      while (performance.now() - started < limit) {
        const registration = await navigator.serviceWorker?.getRegistration?.().catch(() => null);
        if (registration?.active?.state === 'activated') return Math.round(performance.now());
        await new Promise((done) => setTimeout(done, 250));
      }
      return null;
    }, limitMs);
  /** One retained reload of a visited page, after the preceding visit caught up: a provisional view can be usable before the device has verified its history. */
  const warmReload = async ({ fresh, page }: WarmState, name: string, index: number): Promise<LoadMeasurement> => {
    await page.locator('#count[data-sync="current"][data-current="true"]').waitFor({ state: 'attached', timeout: 120_000 });
    log(`bench: ${name} reload ${index + 1}/${runs}`);
    await sleep(500);
    return inTurn(name, index, () =>
      measureLoad({
        profile: fresh,
        page,
        reload: true,
        hostLog,
        ...(profileDir && index === 0 ? { cpuProfile: join(profileDir, `${name}-reload`) } : {}),
      }),
    );
  };
  let warm: WarmState | null | undefined;
  if (scenarios.includes('cold')) {
    await runScenario('cold', async () => {
      const loads: LoadMeasurement[] = [];
      for (let index = 0; index < runs; index++) {
        log(`bench: cold load ${index + 1}/${runs} (fresh profile, small page)`);
        await inTurn('cold', index, async () => {
          const { fresh, load } = await coldLoad('small', smallItems, `cold-${index}`);
          loads.push(load);
          await fresh.context.close();
          profiles.splice(profiles.indexOf(fresh), 1);
        });
      }
      loadScenario('cold', loads);
    });
  }
  if (scenarios.includes('warm') || scenarios.includes('converge') || scenarios.includes('agent') || scenarios.includes('navigation')) {
    await runScenario('warm', async () => {
      log('bench: warm profile first visit (untimed admission)');
      warm = await coldLoad('small', smallItems, 'warm');
      if (scenarios.includes('warm')) {
        const loads: LoadMeasurement[] = [];
        // A retained reload is one after the first visit saved the release (the runtime registers the
        // page's Service Worker 3 s after ready, then on idle). A faster cold visit must not move the
        // first reload ahead of that and measure a network document instead.
        const savedAtMs = await releaseSaved(warm.page, 60_000);
        log(`bench: warm profile's release saved offline at ${savedAtMs ?? 'never (60 s)'} ms`);
        for (let index = 0; index < runs; index++) loads.push(await warmReload(warm, 'warm', index));
        loadScenario('warm', loads);
        result.scenarios.warm.releaseSavedAtMs = savedAtMs;
      }
    });
  }

  if (scenarios.includes('navigation')) {
    await runScenario('navigation', async () => {
      if (!warm) throw Error('warm profile unavailable');
      const samples: Array<Record<string, unknown>> = [];
      await warm.page.locator('#note').fill('Unsent navigation benchmark draft');
      for (let index = 0; index < runs; index++) samples.push({ ...(await measureDetailNavigation(warm.page)) });
      result.scenarios.navigation = { samples, summary: summarizeRuns(samples) };
      await warm.page.locator('#note').fill('');
    });
  }

  // A authors through the real form; B is the admitted warm profile on the same page.
  const converge = async <T extends { t0: number }>(name: string, author: (text: string, index: number) => Promise<T>) => {
    const activeWarm = warm!;
    const samples: Array<T & { remoteMs: number | null }> = [];
    const seen = await activeWarm.page.evaluate(() => document.querySelectorAll('#notes li').length);
    for (let index = 0; index < ops; index++) {
      const text = `${name} ${index} ${randomUUID()}`;
      const remote = activeWarm.page.evaluate((t) => (window as BenchWindow).__bench!.waitForText!(t) as Promise<number>, text).catch(() => null);
      const sample = await author(text, index);
      const remoteAt = await remote;
      if (remoteAt === null) throw Error(`${name}: note did not render on the receiving browser`);
      samples.push({ ...sample, remoteMs: remoteAt === null ? null : remoteAt - sample.t0 });
      await sleep(250);
    }
    const after = await activeWarm.page.evaluate(() => document.querySelectorAll('#notes li').length);
    return { samples, notesBefore: seen, notesAfter: after };
  };
  if (scenarios.includes('converge')) {
    await runScenario('converge', async () => {
      if (!warm) throw Error('warm profile unavailable');
      log(`bench: two-browser convergence (${ops} ops, owner -> warm profile)`);
      const transportBefore = await hostLog.transport();
      const seq = await hostLog.seq();
      const a = ownerTabs.small;
      const outcome = await converge('converge', async (text) => {
        const local = a.evaluate((t) => (window as BenchWindow).__bench!.waitForText!(t) as Promise<number>, text).catch(() => null);
        const t0 = await a.evaluate((t) => {
          // "New note" first so every operation adds a note rather than editing the last one.
          (document.querySelector('#new') as HTMLElement).click();
          const started = Date.now();
          (document.querySelector('#note') as HTMLTextAreaElement).value = t;
          (document.querySelector('#form') as HTMLFormElement).requestSubmit();
          return started;
        }, text);
        const localAt = await local;
        if (localAt === null) throw Error('converge: note did not render on the authoring browser');
        return { t0, localMs: localAt === null ? null : localAt - t0 };
      });
      const remoteSummary = summarize(outcome.samples.map((s) => s.remoteMs).filter((v): v is number => v !== null));
      result.scenarios.converge = {
        ...outcome,
        summary: {
          localMs: summarize(outcome.samples.map((s) => s.localMs).filter((v): v is number => v !== null)),
          remoteMs: remoteSummary,
        },
        transport: { before: transportBefore, after: await hostLog.transport() },
        hostRoutes: aggregateRoutes(await hostLog.since(seq)),
      };
      log(`bench: converge remote median ${remoteSummary.median} ms`);
    });
  }

  // The warm profile's last scenario has run: close it, so no later measurement of this process
  // carries its pages (the owner's tabs stay: later scenarios write and admit through them)
  if (warm) {
    await warm.fresh.context.close().catch(() => {});
    if (profiles.includes(warm.fresh)) profiles.splice(profiles.indexOf(warm.fresh), 1);
    warm = null;
  }

  if (scenarios.includes('fresh-large')) {
    await runScenario('fresh-large', async () => {
      const loads: LoadMeasurement[] = [];
      for (let index = 0; index < runs; index++) {
        log(`bench: fresh device on ${items}-note page ${index + 1}/${runs}`);
        await inTurn('fresh-large', index, async () => {
          const { fresh, load } = await coldLoad('large', items, `fresh-large-${index}`);
          loads.push(load);
          await fresh.context.close();
          profiles.splice(profiles.indexOf(fresh), 1);
        });
      }
      loadScenario('fresh-large', loads);
    });
  }

  // The small page published as a private page: its app is in the page's log, sealed, and the host
  // has only the frame that opens it. Same notes and same members online as `cold` and `warm`, so
  // the difference is what the sealed app costs a visit.
  if (scenarios.includes('private')) {
    await runScenario('private', async () => {
      const { page_url: url } = activeWorld.pages.private;
      const tab = ownerTabs.private;
      try {
        await startAgent(['private']);
        const { encrypted } = await activeWorld.tendril(['page', 'publish', 'private', '--publication', 'encrypted']);
        if (encrypted !== true) throw Error('the private page was not published encrypted');
      } finally {
        await stopAgent();
      }
      // The owner's tab comes back on the private release; it admits the new devices, as in `cold`.
      // The open tab may be reloading onto that release by itself: then its own navigation stands
      await tab.goto(url).catch((error: unknown) => {
        if (!String(error).includes('interrupted by another navigation')) throw error;
      });
      await tab.waitForFunction(
        (count) => performance.getEntriesByName('tendriller.private.mounted').length > 0 && document.querySelectorAll('#notes li').length >= count,
        smallItems,
        { timeout: 120_000 },
      );
      // Its notes have a checkpoint since before `cold`; this tab is a new one
      const settled = await awaitSettled('private', smallItems, { checkpoint: false });
      if (!settled.covered) throw Error(`private page not settled after ${settled.waitMs} ms: ${JSON.stringify(settled.status)}`);
      log(`bench: private page settled after ${settled.waitMs} ms: ${JSON.stringify(settled.status)}`);
      const loads: LoadMeasurement[] = [];
      let visited: WarmState | undefined;
      for (let index = 0; index < runs; index++) {
        log(`bench: private cold load ${index + 1}/${runs} (fresh profile)`);
        if (visited) {
          await visited.fresh.context.close();
          profiles.splice(profiles.indexOf(visited.fresh), 1);
        }
        visited = await inTurn('private', index, () => coldLoad('private', smallItems, `private-${index}`));
        loads.push(visited.load);
      }
      loadScenario('private', loads);
      const savedAtMs = await releaseSaved(visited!.page, 60_000);
      const reloads: LoadMeasurement[] = [];
      for (let index = 0; index < runs; index++) reloads.push(await warmReload(visited!, 'private-warm', index));
      loadScenario('private-warm', reloads);
      result.scenarios['private-warm'].releaseSavedAtMs = savedAtMs;
      await visited!.fresh.context.close();
      profiles.splice(profiles.indexOf(visited!.fresh), 1);
    });
  }

  // A long-lived page (scripts/bench/large-page.ts): seeded once, then cold first visits on a
  // desktop and a phone profile (each followed by a warm reopen in a new tab of the same
  // profile once the release is saved), then one visit after the host went cold.
  if (largePlan) {
    await runScenario('large', async () => {
      const bulk = activeWorld.pages.bulk;
      const plan = largePlan;
      const url = bulk.page_url;
      log(`bench: large page: seed ${plan.totals.ops} ops (${Math.round(plan.totals.finalTextBytes / 1024)} KiB of notes)`);
      const createStarted = Date.now();
      const tab = (ownerTabs.bulk = await owner.context.newPage());
      await openOwnerTab(tab, url);
      const created = Date.now() - createStarted;
      const seeded = await seedLargePage({ tab, plan, log });
      result.setup.bulk = { firstBrowserCreateMs: created, ...seeded };
      log(`bench: large page seeded in ${seeded.seedMs} ms (${seeded.msPerOp} ms/op)`);
      await checkpoint();
      // A long-lived page's owner has settled its writes and published its checkpoint before a new device arrives.
      const settledBulk = await awaitSettled('bulk', plan.totals.ops);
      log(`bench: large page ${settledBulk.covered ? 'settled' : 'NOT settled'} after ${settledBulk.waitMs} ms: ${JSON.stringify(settledBulk.status)}`);
      result.checkpoints = { ...result.checkpoints, bulk: { ...settledBulk, ...checkpointPublicationCost(await hostLog.since(seedSeq), bulk.id) } };
      if (!settledBulk.covered) {
        throw Error(`large page not settled with a checkpoint within ${PAGE_CHECKPOINTS.publishEvery} facts after ${settledBulk.waitMs} ms`);
      }
      // The same fixture in every run: nothing past the checkpoint (after the cadence's cost was read)
      await publishAtTip({
        status: () => checkpointStatus('bulk'),
        publish: () =>
          tab.evaluate(async () => (await (window as BenchWindow).__benchSession!.extensions!.call!('log.checkpoint', [])) as Array<{ domain: string }>),
      });
      const timeoutMs = 300_000;
      /** After first data: wait until history is current, then record the background work. */
      const settle = async (page: Page, load: LoadMeasurement, profileValue: BenchProfile): Promise<LoadMeasurement> => {
        const isSettled = await page
          .waitForFunction(() => 'historyCurrent' in ((window as BenchWindow).__bench?.marks ?? {}), null, { timeout: timeoutMs, polling: 100 })
          .then(
            () => true,
            () => false,
          );
        const after = await page.evaluate(() => {
          let perf: ReturnType<NonNullable<BenchWindowTendril['perf']>> = null;
          try {
            perf = (window as BenchWindow).tendril?.perf?.() ?? null;
          } catch {}
          return {
            marks: { ...(window as BenchWindow).__bench?.marks },
            transitions: (window as BenchWindow).__benchHistory ?? [],
            entries: perf ? (JSON.parse(JSON.stringify(perf.entries)) as Array<{ t: number; name: string; ms?: number; [key: string]: unknown }>) : [],
          };
        });
        const round = (value: number | undefined): number | null => (value !== undefined && Number.isFinite(value) ? Math.round(value * 10) / 10 : null);
        const { historyCurrent } = after.marks;
        const dataRendered = load.metrics.dataRendered;
        const background = backgroundAfterFirstData({
          requests: profileValue.requests.map((r) => ({ startWall: r.startWall, bytes: r.bytes ?? undefined })),
          entries: after.entries,
          timeOrigin: load.timeOrigin,
          dataRendered: dataRendered ?? NaN,
          until: historyCurrent ?? -Infinity,
        });
        const { backgroundSpans, ...numbers } = (background ?? {}) as { backgroundSpans?: Record<string, unknown>; [key: string]: unknown };
        Object.assign(load.metrics, { historyCurrent: round(historyCurrent), ...numbers });
        Object.assign(load, {
          backgroundSettled: isSettled,
          backgroundSpans: backgroundSpans ?? {},
          historyTransitions: after.transitions.map((item) => ({ ...item, t: round(item.t) })),
        });
        return load;
      };
      const desktop = { width: 1280, height: 900 };
      const phone = { width: 390, height: 844 };
      let keep: BenchProfile | null = null;
      for (const [name, viewport, cpu] of [
        ['large', desktop, throttle.cpu],
        ['large-phone', phone, largePhoneCpu],
      ] as Array<[string, { width: number; height: number }, number]>) {
        const loads: LoadMeasurement[] = [];
        const reopens: LoadMeasurement[] = [];
        const catchups: LoadMeasurement[] = [];
        for (let index = 0; index < largeRuns; index++) {
          await inTurn(name, index, async () => {
            log(`bench: ${name} cold first visit ${index + 1}/${largeRuns} (cpu ${cpu}x)`);
            const { fresh, page, load } = await coldLoad('bulk', plan.expectedNotes, `${name}-${index}`, {
              viewport,
              cpu,
              initScript: watchHistory,
              timeoutMs,
              profileUntil: 'historyCurrent',
              ...(values['heap-snapshot'] && name === 'large' && index === 0 ? { heapSnapshot: outPath.replace(/\.json$/, '') + '-host.heapsnapshot' } : {}),
            });
            load.errors = fresh.errors;
            loads.push(await settle(page, load, fresh));
            load.metrics.releaseSaved = await releaseSaved(page, 120_000);
            // Warm reopen: the tab is closed, then the same profile opens the page in a new tab.
            await page.close();
            const reopen = await fresh.context.newPage();
            await throttlePage(reopen, { cpu });
            log(`bench: ${name} warm reopen ${index + 1}/${largeRuns}`);
            const warmLoad = await measureLoad({
              profile: fresh,
              page: reopen,
              url,
              hostLog,
              timeoutMs,
              ...(profileDir && index === 0 ? { cpuProfile: join(profileDir, `${name}-warm`), profileUntil: 'historyCurrent' } : {}),
            });
            warmLoad.diagnostics = await deviceDiagnostics(reopen);
            if (warmLoad.timedOut) log(`bench: ${name} warm reopen timed out; diagnostics ${JSON.stringify(warmLoad.diagnostics)}`);
            reopens.push(await settle(reopen, warmLoad, fresh));
            await reopen.close();
            // Catch-up after a gap: the owner writes while this device is away, then it reopens.
            if (name === 'large' && largeGap > 0 && index === 0) {
              log(`bench: large catch-up: the owner writes ${largeGap} notes while the device is away`);
              const gapStarted = Date.now();
              for (let from = 0; from < largeGap; from += 16) {
                const refused = await ownerTabs.bulk.evaluate(
                  async ({ from: startIdx, count }) => {
                    const backend = (window as BenchWindow).tendril!.application!.backend!;
                    const pending: Array<{ materialized: () => Promise<{ outcome?: string }> }> = [];
                    for (let j = 0; j < count; j++) {
                      pending.push(
                        await backend.submit({
                          operationId: crypto.randomUUID(),
                          updates: [
                            {
                              topic: 'notes',
                              input: {
                                command: 'putNote',
                                arguments: { noteId: `gap-${startIdx + j}`, text: `gap note ${startIdx + j} ${'lorem ipsum dolor '.repeat(12)}` },
                              },
                            },
                          ],
                        }),
                      );
                    }
                    const done = await Promise.all(pending.map((operation) => operation.materialized()));
                    return done.filter((item) => item.outcome !== 'accepted').length;
                  },
                  { from, count: Math.min(16, largeGap - from) },
                );
                if (refused) throw Error(`large catch-up: ${refused} writes rejected`);
              }
              await ownerTabs.bulk
                .waitForFunction(
                  () => {
                    try {
                      return (window as BenchWindow).tendril?.application?.backend?.status?.pendingOperations === 0;
                    } catch {
                      return false;
                    }
                  },
                  null,
                  { timeout: 180_000, polling: 250 },
                )
                .catch(() => log('bench: large catch-up: the owner still holds writes'));
              await sleep(5_000);
              const back = await fresh.context.newPage();
              await throttlePage(back, { cpu });
              log(`bench: large catch-up reopen (${largeGap} new notes)`);
              const gapLoad = await measureLoad({
                profile: fresh,
                page: back,
                url,
                hostLog,
                timeoutMs,
                ...(profileDir ? { cpuProfile: join(profileDir, 'large-catchup'), profileUntil: 'historyCurrent' } : {}),
              });
              catchups.push(await settle(back, gapLoad, fresh));
              await back.close();
              result.setup.largeGap = { ops: largeGap, writeMs: Date.now() - gapStarted };
            }
            // The last desktop profile (admitted, release saved) makes the cold page-object visit.
            if (name === 'large' && index === largeRuns - 1 && !values['skip-cold-object']) keep = fresh;
            else {
              await fresh.context.close();
              profiles.splice(profiles.indexOf(fresh), 1);
            }
          });
        }
        await turns?.leave(name);
        loadScenario(name, loads);
        loadScenario(`${name}-warm`, reopens);
        if (catchups.length) loadScenario(`${name}-catchup`, catchups);
        await checkpoint();
      }

      // Cold page object: Miniflare cannot evict one Durable Object, so the whole local host is
      // restarted on its persisted storage: every Worker isolate and Durable Object then starts cold
      // (a superset of an idle page object). No tab is open on the page meanwhile, so the first
      // request to it comes from this visit.
      if (keep) {
        await runScenario('large-cold-object', async () => {
          const kept = keep!;
          await ownerTabs.bulk.close().catch(() => {});
          hostItemsBeforeRestart.push(...(await hostLog.since(hostRestarted ? 0 : scenarioSeq)));
          const restartStarted = Date.now();
          await activeWorld.host.restart();
          hostRestarted = true;
          const restartMs = Date.now() - restartStarted;
          if (hostLatency) await hostLog.setLatency(hostLatency);
          log(`bench: host restarted in ${restartMs} ms; large page visit on a cold page object`);
          const page = await kept.context.newPage();
          await throttlePage(page, { cpu: throttle.cpu });
          const fromRequest = kept.requests.length;
          const load = await settle(page, await measureLoad({ profile: kept, page, url, hostLog, timeoutMs }), kept);
          const pageHost = new URL(url).hostname;
          const network = kept.requests
            .slice(fromRequest)
            .filter((request) => request.status !== null && new URL(request.url).hostname === pageHost)
            .sort((a, b) => a.startWall - b.startWall);
          const describe = (request: (typeof network)[number] | undefined) =>
            request && {
              method: request.method,
              path: new URL(request.url).pathname.replace(/[a-f0-9]{64}/g, (m) => m.slice(0, 8) + '…'),
              status: request.status,
              worker: !request.frame,
              start: Math.round(request.startWall - load.timeOrigin),
              ttfb: request.ttfb >= 0 ? Math.round(request.ttfb) : null,
              serverTiming: request.serverTiming,
              ...(request.serverTiming ? { serverTimingMs: parseServerTiming(request.serverTiming) } : {}),
            };
          const hostItems = (await hostLog.since(0)).slice(0, 16).map((item) => ({
            t: Math.round(item.t - load.timeOrigin),
            method: item.method,
            route: item.route,
            status: item.status,
            ms: item.ms,
            ws: item.ws || undefined,
            serverTiming: item.serverTiming,
          }));
          result.scenarios['large-cold-object'] = {
            restartMs,
            simulated: 'host restart (all Workers and Durable Objects cold, storage persisted)',
            firstRequest: describe(network[0]),
            firstRequests: network.slice(0, 8).map(describe),
            firstHostItems: hostItems,
            // The request that constructed the page's Durable Object (its Server-Timing has do-construct,
            // do-first-request and the control-replica load/restore/fold of server/src/tendril.ts).
            pageObjectStart: describe(network.find((request) => /do-construct/.test(request.serverTiming ?? ''))) ?? null,
            metrics: load.metrics,
            backgroundSpans: (load as LoadMeasurement & { backgroundSpans?: Record<string, unknown> }).backgroundSpans,
            perf: load.perf,
            waterfall: load.waterfall,
          };
          log(
            `bench: cold page object: first request ${network[0]?.method} ${network[0] ? new URL(network[0].url).pathname : '-'} ttfb ${network[0]?.ttfb} ms; dataRendered ${load.metrics.dataRendered} ms`,
          );
          await page.close();
          await kept.context.close();
          profiles.splice(profiles.indexOf(kept), 1);
          // The owner comes back, so later scenarios (the agent's admission) find an online member.
          ownerTabs.bulk = await owner.context.newPage();
          await openOwnerTab(ownerTabs.bulk, url);
        });
      }
    });
  }
  if (scenarios.includes('agent')) {
    await runScenario('agent', async () => {
      if (!warm) throw Error('warm profile unavailable');
      const { hubMs, admittedMs } = await startAgent();
      const cli = async (args: string[]): Promise<{ ms: number; value: unknown }> => {
        const begun = Date.now();
        const { stdout } = await execute(process.execPath, ['--import', activeWorld.preload, activeWorld.cli, ...args], {
          cwd: activeWorld.app,
          timeout: 120_000,
          maxBuffer: 16 * 1024 * 1024,
        });
        return { ms: Date.now() - begun, value: JSON.parse(stdout) };
      };
      // First attach-CLI round trip to the running agent program (retried until it answers).
      const statusStarted = Date.now();
      for (let attempt = 0; ; attempt++) {
        try {
          await cli(['--page', 'small', 'status']);
          break;
        } catch (error) {
          if (attempt >= 60) throw error;
          await sleep(500);
        }
      }
      const firstStatusMs = Date.now() - statusStarted;
      const seq = await hostLog.seq();
      // The agent authors through the attach CLI; the warm browser profile observes.
      const outcome = await converge('agent', async (text) => {
        const t0 = Date.now();
        const reply = await cli(['--page', 'small', 'data', 'run', 'putNote', JSON.stringify({ noteId: randomUUID(), text }), '--operation-id', randomUUID()]);
        return { t0, cliMs: reply.ms };
      });
      const samples = outcome.samples.map((sample) => ({
        ...sample,
        afterCliMs: sample.remoteMs === null ? null : sample.remoteMs - sample.cliMs,
      }));
      const remoteSummary = summarize(samples.map((s) => s.remoteMs).filter((v): v is number => v !== null));
      const cliSummary = summarize(samples.map((s) => s.cliMs));
      result.scenarios.agent = {
        hubMs,
        admittedMs,
        firstStatusMs,
        ...outcome,
        samples,
        summary: {
          cliMs: cliSummary,
          remoteMs: remoteSummary,
          afterCliMs: summarize(samples.map((s) => s.afterCliMs).filter((v): v is number => v !== null)),
        },
        hostRoutes: aggregateRoutes(await hostLog.since(seq)),
      };
      log(`bench: agent -> browser median ${remoteSummary.median} ms (CLI ${cliSummary.median} ms)`);
    });
  }

  // A brand-new owner device whose only online member is the agent program: the owner
  // browser is closed, so the agent must notice the attested device, admit it and seal the
  // page key. Runs last (it closes the owner browser the other scenarios rely on).
  if (scenarios.includes('cold-agent')) {
    await runScenario('cold-agent', async () => {
      await startAgent();
      // Let the agent settle (snapshot upload, sync) before the owner goes away.
      await sleep(3_000);
      for (const tab of Object.values(ownerTabs)) await tab.close().catch(() => {});
      await owner.context.close().catch(() => {});
      log('bench: owner browser closed; the agent program is the only other member online');
      const loads: LoadMeasurement[] = [];
      for (let index = 0; index < runs; index++) {
        // --cpu-profile: profile the last device (the longest control log), not the first.
        if (index === runs - 1) profiled.delete('small');
        else profiled.add('small');
        const { fresh, page, load } = await coldLoad('small', smallItems, `cold-agent-${index}`);
        const key = await page.locator('#public-key').inputValue({ timeout: 5_000 }).catch(() => '');
        const at = (wall: number): number => Math.round(wall - load.timeOrigin);
        const admitted = agentLines.find((line) => line.value?.admission === 'new-device' && line.value.publicKey === key);
        const attest = load.hostItems.find((item) => /\/_tendril\/log\/attest$/.test(item.route) && !/service \/api\/agent/.test(item.route));
        const snapshot = load.hostItems.filter((item) => /snapshot/.test(item.route) && !/service \/api\/agent/.test(item.route));
        Object.assign(load.metrics, {
          agentReportsAdmitted: admitted ? at(admitted.at) : null,
          browserAttestRequest: attest ? at(attest.t) : null,
          snapshotFetchStatus: snapshot.find((item) => item.method === 'GET')?.status ?? null,
        });
        // What the agent did between the device's attestation and its admission: requests it
        // sent right after a notification, or on a timer.
        load.agentActivity = load.hostItems
          .filter((item) => /service \/api\/agent/.test(item.route))
          .map((item) => {
            const target = (item as BenchRequestItem & { target?: unknown }).target;
            return {
              t: at(item.t),
              route: item.route.replace(/^service \/api\/agent\/pages\/:id\//, ''),
              ws: item.ws || undefined,
              status: item.status,
              ...(target ? { target } : {}),
            };
          });
        load.deviceKey = key.slice(0, 12);
        load.agentTimeline = (await readFile(join(directory, 'agent-timeline.jsonl'), 'utf8').catch(() => ''))
          .split('\n')
          .filter(Boolean)
          .map((line) => {
            try {
              return JSON.parse(line) as { at: number; [key: string]: unknown };
            } catch {
              return null;
            }
          })
          .filter((entry): entry is { at: number; [key: string]: unknown } =>
            Boolean(entry && entry.at >= load.timeOrigin && entry.at <= load.timeOrigin + (load.metrics.dataRendered ?? 120_000) + 1_000),
          )
          .map((entry) => ({ ...entry, t: Math.round(entry.at - load.timeOrigin) }));
        if (values.frames) {
          load.frames = (await hostLog.socketFrames(load.timeOrigin - 1))
            .filter((frame: SocketFrameEvent) => frame.t <= load.timeOrigin + (load.metrics.dataRendered ?? 120_000) + 1_000)
            .map((frame: SocketFrameEvent) => ({ ...frame, t: at(frame.t) }));
        }
        load.agentLines = agentLines
          .filter((line) => line.at >= load.timeOrigin && line.at <= load.timeOrigin + (load.metrics.dataRendered ?? 120_000) + 1_000)
          .map((line) => ({ t: at(line.at), ...line.value }));
        loads.push(load);
        await fresh.context.close().catch(() => {});
      }
      loadScenario('cold-agent', loads);
    });
  }

  /** Every other device of the pages goes: the owner's browser and the agent program. */
  const everyoneElseLeaves = async (): Promise<void> => {
    for (const tab of Object.values(ownerTabs)) await tab.close().catch(() => {});
    await owner.context.close().catch(() => {});
    await stopAgent().catch(() => {});
  };

  // solo-join: a new device of the owner's account opens the small page while no other device of
  // the page is online (the owner browser closed, the agent program stopped). It admits itself with
  // the host's sign-in attestation and must author at once: no member, admitter or peer to wait for.
  // Measured until it can author (`canAuthor`); `logRequestsUntilWritable` counts its page-log
  // requests to the host until then (nothing else is online, so every one is its own). Gated by
  // `pinnedCounts['solo-join']` (always, `pullsUntilOpened` too) and its time (warned). Runs last: it ends the owner's and
  // the agent's sessions.
  if (scenarios.includes('solo-join')) {
    await runScenario('solo-join', async () => {
      await everyoneElseLeaves();
      log('bench: owner browser closed and agent program stopped; a new device joins alone');
      const loads: LoadMeasurement[] = [];
      for (let index = 0; index < runs; index++) {
        const fresh = await profile({ label: `solo-join-${index}`, expected: 0 });
        const page = await fresh.context.newPage();
        await throttlePage(page, { cpu: throttle.cpu });
        // A wait on a peer has no peer to end it: the load times out and the scenario fails
        const load = await measureLoad({ profile: fresh, page, url: activeWorld.pages.small.page_url, hostLog, until: 'canAuthor', timeoutMs: 30_000 });
        load.errors = fresh.errors;
        // measureLoad keeps the host's requests up to the milestone (`canAuthor`)
        if (Number.isFinite(load.metrics.canAuthor)) {
          load.metrics.logRequestsUntilWritable = load.hostItems.filter((item) => /\/_tendril\/log\//u.test(item.route) && !/\[ws\]/u.test(item.route)).length;
        }
        // The log's pulls the page waited for: those sent before its log was open. Later ones hold up nobody
        const opened = load.perf?.marks?.['worker:log-opened'];
        if (opened !== undefined && Number.isFinite(opened)) {
          load.metrics.pullsUntilOpened = load.hostItems.filter(
            (item) => /^GET .*\/_tendril\/log\/pullAfter$/u.test(`${item.method} ${item.route}`) && item.t <= load.timeOrigin + opened,
          ).length;
        }
        loads.push(load);
        await fresh.context.close().catch(() => {});
      }
      loadScenario('solo-join', loads);
    });
  }

  // private-alone: the same with the private page, until its notes are on the screen: the keys, the
  // sealed app and the notes all have to reach a new device that finds nobody else there.
  if (scenarios.includes('private')) {
    await runScenario('private-alone', async () => {
      if (!result.scenarios.private?.summary) throw Error('the private page was never measured, so there is none to open alone');
      await everyoneElseLeaves();
      log('bench: owner browser closed and agent program stopped; a new device opens the private page alone');
      const loads: LoadMeasurement[] = [];
      for (let index = 0; index < runs; index++) {
        const { fresh, load } = await coldLoad('private', smallItems, `private-alone-${index}`, { timeoutMs: 60_000 });
        // `usable` is the notes and the right to write
        if (load.timedOut || !Number.isFinite(load.metrics.usable)) {
          throw Error(`a new device alone did not get into the private page: ${JSON.stringify(load.metrics)}`);
        }
        // The app's sealed files come together: one after another, each costs a round trip on a phone's connection
        load.metrics.contentRequestsUntilUsable = load.hostItems.filter((item) => /\/_tendril\/log\/getContent$/u.test(item.route)).length;
        loads.push(load);
        await fresh.context.close();
        profiles.splice(profiles.indexOf(fresh), 1);
      }
      loadScenario('private-alone', loads);
    });
  }

  result.server.scenarios = aggregateRoutes([...hostItemsBeforeRestart, ...(await hostLog.since(hostRestarted ? 0 : scenarioSeq))]);
  result.server.setupRequests = setupSeq;
  result.finishedAt = new Date().toISOString();
  if (front) result.environment.front = front.stats();
  const loadEnd = loadavg().map((v) => Math.round(v * 10) / 10);
  const loadStart = result.environment.loadAverageAtStart as number[];
  result.environment.loadAverageAtEnd = loadEnd;
  if (Math.max(loadStart[0], loadEnd[0]) > cpus().length / 2) {
    log(`bench: WARNING load average ${loadStart[0]} -> ${loadEnd[0]} on ${cpus().length} CPUs; compare only against runs made under similar load`);
  }
  // The engine is snapshotted at setup, but server/public assets are served live from --root.
  const buildAtEnd = await buildIdentity(measured);
  result.environment.buildChangedDuringRun = buildAtEnd.engineSha256 !== build.engineSha256 || buildAtEnd.workerBuiltAt !== build.workerBuiltAt;
  if (result.environment.buildChangedDuringRun) log('bench: WARNING the measured checkout was rebuilt during the run; use --root with a private build for stable numbers');
  await checkpoint();
  printReport(result);
  if (result.failures?.length) process.exitCode = 1;
  console.log(`\nbench: wrote ${outPath}`);
} finally {
  await turns?.leave().catch(() => {});
  for (const value of profiles) await value.context.close().catch(() => {});
  await browser?.close().catch(() => {});
  await front?.close().catch(() => {});
  if (agent) await agent.stop().catch(() => {});
  await world?.host.dispose().catch(() => {});
  if (!values.keep) await rm(directory, { recursive: true, force: true }).catch(() => {});
  else console.log(`bench: kept ${directory}`);
  await dispatcher.close().catch(() => {});
}

function printReport(report: BenchResult): void {
  const loadKeys = ['ttfb', 'domContentLoaded', ...MILESTONES, 'requests', 'requestSteps', 'transferBytes', 'hostRequests', 'idleGapMs'];
  const rows: Array<Record<string, unknown>> = [];
  for (const name of ['cold', 'warm', 'private', 'private-warm', 'fresh-large', ...LARGE_LOADS, 'solo-join', 'private-alone']) {
    const scenario = report.scenarios[name];
    if (!scenario?.summary) continue;
    for (const key of [
      ...loadKeys,
      ...(name === 'solo-join' ? ['logRequestsUntilWritable', 'pullsUntilOpened'] : []),
      ...(name === 'private-alone' ? ['contentRequestsUntilUsable'] : []),
      ...(name.startsWith('private') ? PRIVATE_PHASES : []),
      ...(LARGE_LOADS.includes(name) ? LARGE_KEYS : []),
    ]) {
      if (scenario.summary[key]) rows.push({ scenario: name, metric: key, ...scenario.summary[key] });
    }
  }
  for (const [name, keys] of [
    ['navigation', ['openMs', 'closeMs', 'documentRequests']],
    ['converge', ['localMs', 'remoteMs']],
    ['agent', ['cliMs', 'remoteMs', 'afterCliMs']],
  ] as Array<[string, string[]]>) {
    const scenario = report.scenarios[name];
    if (!scenario?.summary) continue;
    for (const key of keys) rows.push({ scenario: name, metric: key, ...scenario.summary[key] });
  }
  console.log('\n' + table(rows, ['scenario', 'metric', 'n', 'median', 'p90', 'min', 'max']));
  for (const name of ['cold', 'warm', 'private', 'private-warm', 'fresh-large', 'large', 'large-phone']) {
    const phases = report.scenarios[name]?.phases;
    if (!phases || !Object.keys(phases).length) continue;
    console.log(`\n${name} boot phases (tendril.perf(): 'at' = ms since navigation start, 'span' = duration; medians over runs):`);
    console.log(
      table(
        Object.entries(phases)
          .filter(([key]) => !key.endsWith('@start'))
          .map(([key, value]) => ({ phase: key, start: key.startsWith('span ') ? phases[`${key}@start`]?.median : value.median, ...value }))
          .sort((a, b) => ((a.start as number | null) ?? 0) - ((b.start as number | null) ?? 0)),
        ['phase', 'n', 'start', 'median', 'p90', 'min', 'max'],
      ),
    );
  }
  const coldObject = report.scenarios['large-cold-object'] as
    | {
        restartMs?: number;
        firstRequest?: { method: string; path: string; status: number; ttfb: number | null; serverTiming: string | null };
        pageObjectStart?: { method: string; path: string; serverTiming: string | null } | null;
        metrics?: Record<string, number | null>;
      }
    | undefined;
  if (coldObject?.firstRequest) {
    console.log(
      `\nlarge cold page object (host restarted ${coldObject.restartMs} ms): first request ${coldObject.firstRequest.method} ${coldObject.firstRequest.path} ` +
        `${coldObject.firstRequest.status} ttfb ${coldObject.firstRequest.ttfb} ms, Server-Timing: ${coldObject.firstRequest.serverTiming ?? '-'}; dataRendered ${coldObject.metrics?.dataRendered} ms` +
        (coldObject.pageObjectStart ? `\n  page object constructed by ${coldObject.pageObjectStart.method} ${coldObject.pageObjectStart.path}: ${coldObject.pageObjectStart.serverTiming}` : ''),
    );
  }
  if (report.failures?.length) console.log(`\nFAILED scenarios: ${report.failures.join(', ')}`);
  for (const name of ['cold', 'fresh-large']) {
    for (const run of report.scenarios[name]?.runs ?? []) {
      const cpuProfiles = (run.cpuProfiles as Array<{ target?: string; busyMs?: number; totalMs?: number; file?: string; topFunctions?: Array<{ name: string; ms: number }> }> | undefined) ?? [];
      for (const profile of cpuProfiles) {
        if (!profile.topFunctions) continue;
        console.log(`\n${name} CPU ${profile.target} (${profile.busyMs} ms busy of ${profile.totalMs} ms; ${profile.file}):`);
        console.log(table(profile.topFunctions.slice(0, 15), ['name', 'ms']));
      }
    }
  }
  for (const name of ['cold', 'warm', 'private', 'private-warm']) {
    const scenario = report.scenarios[name];
    if (!scenario?.runs || !scenario.representative) continue;
    const run = scenario.runs[scenario.representative.run];
    console.log(`\n${name} waterfall (run ${scenario.representative.run}, ms since navigation start; * = worker request):`);
    console.log('milestones: ' + Object.entries(run.marks).sort((a, b) => a[1] - b[1]).map(([key, value]) => `${key} ${Math.round(value)}`).join(' | '));
    console.log('idle gaps >= 20 ms: ' + scenario.representative.waterfall.gaps.map((gap) => `${Math.round(gap.from)}-${Math.round(gap.to)}`).join(', '));
    console.log(
      table(
        scenario.representative.waterfall.rows.slice(0, 120).map((row) => ({
          start: row.start,
          dur: row.duration,
          ttfb: row.ttfb,
          type: row.type + (row.worker ? '*' : ''),
          status: row.status,
          bytes: row.bytes,
          cached: row.cached ? 'y' : '',
          url: row.url.slice(0, 80),
        })),
        ['start', 'dur', 'ttfb', 'type', 'status', 'bytes', 'cached', 'url'],
      ),
    );
  }
  console.log('\nhost endpoints during scenarios (top 20 by count):');
  console.log(
    table(
      ((report.server.scenarios as RouteAggregate[] | undefined) ?? []).slice(0, 20).map((group) => ({
        endpoint: group.endpoint.slice(0, 70),
        count: group.count,
        median: group.ms.median,
        p90: group.ms.p90,
        max: group.ms.max,
        timing: Object.keys(group.serverTiming).join(',').slice(0, 30),
      })),
      ['endpoint', 'count', 'median', 'p90', 'max', 'timing'],
    ),
  );
}
