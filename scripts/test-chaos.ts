// Seeded monkey/chaos testing of the first-app workspace: one agent program,
// several notes pages and several real Chromium profiles, driven by a weighted,
// precondition-checked random action stream with continuous safety invariants and
// periodic liveness ("heal") phases. See docs/CHAOS_TESTING.md.
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { parseArgs } from 'node:util';
import { parseSeed, randomSeed } from '../test/chaos/prng.ts';
import { createPlanner, runIdForSeed } from '../test/chaos/planner.ts';
import { runChaos, INJECTED_FAULTS } from '../test/chaos/runner.ts';
import type { ChaosWorld } from '../test/chaos/types.ts';
import { buildReport, harnessIdentity, replayEntries, type ChaosOutcome, type ChaosReport } from '../test/chaos/report.ts';
import { ddmin } from '../test/chaos/shrink.ts';
import { applicableEntries, PRESETS, MEDIA_PRESETS, OPEN_PRESETS, registryFor } from '../test/chaos/actions.ts';
import { createModel } from '../test/chaos/model.ts';
import { installLocalDispatcher, makeWorkDirectory, openWorld, prepareGolden } from '../test/chaos/environment.ts';
import { readTabState } from '../test/chaos/driver.ts';

const repository = resolve(import.meta.dirname, '..');
const { values } = parseArgs({
  options: {
    seed: { type: 'string' }, steps: { type: 'string' }, duration: { type: 'string' },
    browsers: { type: 'string', default: '3' }, pages: { type: 'string', default: '2' },
    profile: { type: 'string', default: 'events' },
    'first-app-archive': { type: 'string' }, report: { type: 'string' },
    replay: { type: 'string' }, shrink: { type: 'boolean' }, 'shrink-budget': { type: 'string', default: '40' },
    'shrink-attempts': { type: 'string', default: '1' },
    network: { type: 'boolean' }, transport: { type: 'string', default: 'direct' },
    'heal-every': { type: 'string', default: '15' }, 'heal-deadline': { type: 'string', default: '120s' },
    'no-host-restart': { type: 'boolean' }, 'keep-going': { type: 'boolean' },
    fixture: { type: 'string' }, port: { type: 'string', default: '8791' }, keep: { type: 'boolean' },
    headed: { type: 'boolean' }, 'no-trace': { type: 'boolean' },
    'inject-fault': { type: 'string' }, help: { type: 'boolean' },
    preset: { type: 'string', default: 'chaos' }, 'no-accounts': { type: 'boolean' }, 'no-shaping': { type: 'boolean' }, 'no-skew': { type: 'boolean' },
    'artifact-root': { type: 'string' }, 'rate-limit': { type: 'string' }, 'heap-snapshots': { type: 'boolean' },
  },
});

const USAGE = `Usage: npm run test:chaos -- [--profile events|sql] [--seed N] [--steps N | --duration 10m] [--browsers N] [--pages N]
  [--first-app-archive dist/tendriller-first-app-VERSION.tgz] [--report FILE] [--transport direct|relay]
  [--replay REPORT.json] [--shrink [--shrink-budget N] [--shrink-attempts N]] [--network] [--heal-every N] [--heal-deadline 120s]
  [--no-host-restart] [--keep-going] [--fixture DIR] [--port 8791] [--keep] [--headed] [--no-trace]
  [--preset ${Object.keys(PRESETS).join('|')}] [--no-accounts] [--no-shaping] [--no-skew] [--rate-limit N] [--heap-snapshots]
  [--artifact-root DIR]   (dist/ and package.json of a clean build, e.g. from npm run artifacts:snapshot)
  [--inject-fault ${Object.keys(INJECTED_FAULTS).join('|')}]   (test-only, demonstrates shrinking)`;
if (values.help) { console.log(USAGE); process.exit(0); }

const DURATION_UNITS: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };

export function parseDuration(text: string | undefined): number {
  if (text === undefined) return Infinity;
  const match = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(text).trim());
  if (!match) throw Error(`Invalid duration: ${text}`);
  return Math.round(Number(match[1]) * (DURATION_UNITS[match[2] ?? 'ms'] ?? 1));
}

const positive = (name: string, text: string | undefined): number => {
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 1) throw Error(`--${name} must be a positive integer`);
  return value;
};

if (!['direct', 'relay'].includes(values.transport)) throw Error('Choose --transport direct or relay.');
if (!['events', 'sql'].includes(values.profile)) throw Error('Choose --profile events or sql.');
if (values['inject-fault'] && !(values['inject-fault'] in INJECTED_FAULTS)) throw Error(`Unknown --inject-fault. ${USAGE}`);
if (!(values.preset in PRESETS)) throw Error(`Unknown --preset. ${USAGE}`);
// Release artifacts (dist/, package.json) may come from a clean snapshot build of this working tree.
const root = values['artifact-root'] ? resolve(values['artifact-root']) : repository;

interface ChaosConfig {
  profile: string;
  steps: number;
  durationMs: number;
  browsers: number;
  pages: number;
  healEvery: number;
  healDeadlineMs: number;
  transport: string;
  network: boolean;
  hostRestart: boolean;
  failFast: boolean;
  injectFault: string | null;
  preset: string;
  accounts: boolean;
  shaping: boolean;
  skew: boolean;
  rateLimit: number | null;
  heapSnapshots: boolean;
}

type ReplayReport = ChaosReport & {
  config: ChaosConfig;
  seed: number;
  violations: Array<{ invariant: string }>;
};

const replayed = values.replay ? (JSON.parse(await readFile(resolve(values.replay), 'utf8')) as ReplayReport) : null;
const profile = replayed?.config?.profile ?? values.profile;
const seed = replayed ? replayed.seed : (parseSeed(values.seed) ?? randomSeed());
const version = (JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as { version: string }).version;
const firstAppArchive = resolve(values['first-app-archive'] ?? join(root, 'dist', `tendriller-first-app-${version}.tgz`));
const durationMs = parseDuration(values.duration);
const config: ChaosConfig = replayed ? { ...replayed.config, failFast: !values['keep-going'] } : {
  profile,
  steps: values.steps ? positive('steps', values.steps) : (Number.isFinite(durationMs) ? Infinity : 60),
  durationMs,
  browsers: positive('browsers', values.browsers),
  pages: Math.min(positive('pages', values.pages), 4),
  healEvery: positive('heal-every', values['heal-every']),
  healDeadlineMs: parseDuration(values['heal-deadline']),
  transport: values.transport,
  network: Boolean(values.network),
  hostRestart: !values['no-host-restart'],
  failFast: !values['keep-going'],
  injectFault: values['inject-fault'] ?? null,
  preset: values.preset,
  accounts: !values['no-accounts'],
  shaping: !values['no-shaping'],
  skew: !values['no-skew'],
  rateLimit: values['rate-limit'] ? positive('rate-limit', values['rate-limit']) : null,
  heapSnapshots: Boolean(values['heap-snapshots']),
};
if (replayed && values['inject-fault']) config.injectFault = values['inject-fault'];
const reportPath = resolve(values.report ?? join(repository, '.results/chaos', `chaos-${profile === 'sql' ? 'sql-' : ''}${seed}${replayed ? '-replay' : ''}.json`));
const evidenceDirectory = reportPath.replace(/\.json$/, '');
const port = positive('port', values.port);
console.log(`chaos seed: ${seed} (profile: ${profile})${replayed ? ` (replaying ${replayed.actions.length} entries from ${values.replay})` : ''}`);
console.log(`chaos config: ${JSON.stringify({ ...config, durationMs: Number.isFinite(config.durationMs) ? config.durationMs : null })}`);
if (!existsSync(firstAppArchive)) throw Error(`First-app archive not found: ${firstAppArchive}. Run npm run build:artifacts && npm run release:artifacts.`);

const limits = [
  'Synthetic local owner session on an isolated packed host; no OAuth provider, Internet or mobile device.',
  profile === 'sql'
    ? 'SQLite-CAS + chronolog/sql inventory pages from the SQL first-app kit.'
    : 'Events-backed notes pages from the first-app kit; run --profile sql to exercise SQLite-CAS inventory.',
  'Actions are sequential except browser.burst (several tabs and the agent save at once); other concurrency comes from the product.',
  'Traffic shaping happens at the host front Worker (HTTP latency, 503s, truncated bodies, WebSocket drops), not at the packet level; peer-to-peer RTC traffic is not shaped.',
  'Clock skew applies to the agent program only (browser page workers keep the true clock).',
];
const dispatcher = installLocalDispatcher();
let faults: ChaosWorld['faults'] = undefined;
if (config.network) {
  const { createFaults } = await import('../test/e2e/network-qualification/faults.ts');
  const candidate = createFaults();
  try { await candidate.restoreUdp(); faults = candidate as unknown as ChaosWorld['faults']; }
  catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.log(`chaos: --network requested but the Docker network lab is unavailable (${message}); packet-fault actions are disabled.`);
    limits.push(`Network faults requested but unavailable: ${message}`);
    config.network = false;
  }
}

const work = makeWorkDirectory({ keep: values.keep });
// A run killed with SIGINT/SIGTERM must not leave its agent program, browsers or host running:
// orphans keep the same page identities and would deliver their work into the next run's host.
let activeWorld: Awaited<ReturnType<typeof openWorld>> | null = null;
let interrupted = false;

function killAgentNow(): void {
  const agent = activeWorld?.agent;
  if (!agent || agent.child.exitCode !== null || agent.child.signalCode !== null) return;
  agent.requestedExit = true;
  try { agent.child.kill('SIGCONT'); agent.child.kill('SIGKILL'); } catch {}
}

// Backstop: whatever path exits the process, never leave the agent program behind.
process.on('exit', killAgentNow);
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.once(signal, () => {
  if (interrupted) return;
  interrupted = true;
  console.log(`chaos: ${signal}, closing the world`);
  // The agent program first: closing browsers can outlast the hard exit below, and an agent left
  // running keeps delivering into the next run's host on this port (seen in practice).
  killAgentNow();
  const hard = setTimeout(() => process.exit(130), 30_000);
  hard.unref();
  // (exiting removes the work directory)
  void (activeWorld?.close() ?? Promise.resolve()).catch(() => {}).finally(() => process.exit(130));
});

const goldenDirectory = values.fixture ? resolve(values.fixture) : join(work, 'golden');
// Media presets need the call page (and fake media devices) in the fixture.
const wantsMedia = MEDIA_PRESETS.includes(config.preset ?? 'chaos');
// Open-write presets need the agent-created open page.
const wantsOpen = OPEN_PRESETS.includes(config.preset ?? 'chaos');
let golden: Awaited<ReturnType<typeof prepareGolden>>;
if (existsSync(join(goldenDirectory, 'golden.json'))) {
  golden = JSON.parse(await readFile(join(goldenDirectory, 'golden.json'), 'utf8')) as Awaited<ReturnType<typeof prepareGolden>>;
  if (golden.port !== port || Object.keys(golden.pages).length !== config.pages || (golden.profile ?? 'events') !== profile) {
    throw Error(`Fixture ${goldenDirectory} was prepared for profile ${golden.profile ?? 'events'}, port ${golden.port}, ${Object.keys(golden.pages).length} pages.`);
  }
  if (wantsMedia && !golden.media) throw Error(`Fixture ${goldenDirectory} has no media page; preset ${config.preset} needs one (prepare a new fixture).`);
  if (wantsOpen && !golden.open) throw Error(`Fixture ${goldenDirectory} has no open-write page; preset ${config.preset} needs one (prepare a new fixture).`);
  console.log(`chaos: reusing prepared fixture ${goldenDirectory}`);
} else {
  golden = await prepareGolden({ root, firstAppArchive, directory: goldenDirectory, port, pages: config.pages, profile, media: wantsMedia, open: wantsOpen });
}
const goldenWithWorkarounds = golden as typeof golden & { workarounds?: string[] };
for (const item of goldenWithWorkarounds.workarounds ?? []) limits.push(`Fixture workaround for a known product bug: ${item}.`);
if (golden.open) limits.push('Open page: one agent-created notes page with --access write-anonymous (a public log anyone reads and writes) and a signed-frontier history schedule signed by the agent program; visitors are browser profiles without an account cookie.');
if (golden.media) limits.push('Media: one call page (call template) with Chromium fake camera, microphone and screen capture; no TURN/SFU locally, so a relay-only participant is simulated by a tab that cannot create RTCPeerConnections.');
const harness = harnessIdentity(repository);

/** One complete run from a fresh copy of the golden fixture. */
async function runOnce({ label, replay, injectFault, saveEvidence }: {
  label: string;
  replay?: Parameters<typeof runChaos>[0]['replay'];
  injectFault: string | null;
  saveEvidence: boolean;
}) {
  const started = Date.now();
  const world = activeWorld = await openWorld({
    golden,
    goldenDirectory,
    directory: join(work, label),
    transport: config.transport,
    trace: !values['no-trace'],
    headless: !values.headed,
    rateLimit: config.rateLimit ?? null,
  });
  world.faults = faults;
  let outcome: Awaited<ReturnType<typeof runChaos>> | undefined;
  let browserVersion: string | null = null;
  const evidence: Record<string, unknown> = {};
  try {
    await world.startAgent();
    const planner = replay ? undefined : createPlanner({ seed, runId: runIdForSeed(seed), healEvery: config.healEvery, registry: registryFor(config.preset ?? 'chaos') });
    outcome = await runChaos({ world, config, planner, replay, injectFault: (injectFault ?? undefined) as Parameters<typeof runChaos>[0]['injectFault'] });
    // Host relay counters since the last host (re)start: relay mode must show relay bytes.
    evidence.transport = await fetch(`${world.host.service}/__first_app_transport`, { cache: 'no-store' })
      .then(async response => {
        if (!response.ok) return null;
        const { requestActivity: _ignored, ...counters } = (await response.json()) as Record<string, unknown>;
        return counters;
      }).catch(() => null);
    const anyContext = [...outcome.runtime.profiles.values()].find(handle => handle.context)?.context;
    browserVersion = anyContext?.browser()?.version() ?? null;
    if (saveEvidence && outcome.violations.length) {
      await mkdir(evidenceDirectory, { recursive: true });
      const screenshots: string[] = [];
      const traces: string[] = [];
      evidence.screenshots = screenshots;
      for (const [profileName, handle] of outcome.runtime.profiles) {
        if (!handle.context) continue;
        for (const [tab, page] of handle.tabs) {
          if (page.isClosed()) continue;
          const file = join(evidenceDirectory, `screenshot-${profileName}-${tab}.png`);
          if (await page.screenshot({ path: file, fullPage: true, timeout: 10_000 }).then(() => true, () => false)) screenshots.push(file);
          evidence[`state-${profileName}-${tab}`] = await readTabState(page).then(({ html: _html, ...state }) => state).catch(() => null);
        }
        if (world.trace) {
          const file = join(evidenceDirectory, `trace-${profileName}.zip`);
          await handle.context.tracing.stop({ path: file }).then(() => { traces.push(file); }, () => {});
        }
      }
      for (const trace of outcome.runtime.traces) {
        const file = join(evidenceDirectory, basename(trace.path));
        await cp(trace.path, file).then(() => { traces.push(file); }, () => {});
      }
      if (traces.length) evidence.traces = traces;
    }
  } finally {
    await world.close();
    if (activeWorld === world) activeWorld = null;
    if (saveEvidence && outcome?.violations.length) {
      await mkdir(evidenceDirectory, { recursive: true });
      await cp(world.logs, join(evidenceDirectory, 'agent-logs'), { recursive: true }).catch(() => {});
      evidence.agentLogs = join(evidenceDirectory, 'agent-logs');
    }
    if (!values.keep) await rm(join(work, label), { recursive: true, force: true }).catch(() => {});
  }
  return { outcome: outcome!, started, finished: Date.now(), browserVersion, evidence };
}

let exitCode = 0;
try {
  const replay = replayed ? (replayEntries(replayed) as Parameters<typeof runChaos>[0]['replay']) : undefined;
  const first = await runOnce({ label: 'run', replay, injectFault: config.injectFault, saveEvidence: true });
  const report = buildReport({
    seed,
    config: { ...config, durationMs: Number.isFinite(config.durationMs) ? config.durationMs : null, steps: Number.isFinite(config.steps) ? config.steps : null },
    golden,
    harness,
    browserVersion: first.browserVersion,
    started: first.started,
    finished: first.finished,
    outcome: first.outcome as unknown as ChaosOutcome,
    limits,
    evidence: first.evidence,
  });
  if (replayed) report.replayOf = { path: resolve(values.replay!), seed: replayed.seed, status: replayed.status, actions: replayed.actions.length };
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
  for (const [name, item] of Object.entries(report.metrics as Record<string, { count: number; p50: number; p95: number; max: number }>)) {
    console.log(`chaos metric ${name}: n=${item.count} p50=${item.p50}ms p95=${item.p95}ms max=${item.max}ms`);
  }
  for (const item of report.budgets as Array<{ withinBudget: boolean; metric: string; p95: number; p95Budget: number }>) {
    if (!item.withinBudget) console.log(`chaos budget exceeded (soft): ${item.metric} p95 ${item.p95}ms > ${item.p95Budget}ms`);
  }
  const reportHost = report.host as { requests: number; injected: unknown };
  const reportSummary = report.summary as { actions: number; violations: number; actionErrors: number };
  console.log(`chaos host: ${reportHost.requests} requests, injected ${JSON.stringify(reportHost.injected)}`);
  console.log(`chaos ${report.status}: ${reportSummary.actions} entries, ${reportSummary.violations} violations, ${reportSummary.actionErrors} action errors; report ${reportPath}`);

  // Replaying a failed report whose failure is timing-dependent may pass once; shrink its recorded failure anyway.
  const shrinkFrom = (report.status === 'failed' ? report : replayed?.status === 'failed' ? replayed : null) as { violations: Array<{ invariant: string }> } | null;
  if (values.shrink && shrinkFrom && shrinkFrom.violations[0]) {
    const signature = shrinkFrom.violations[0].invariant;
    const candidates = replayEntries(report) as Parameters<typeof applicableEntries>[0];
    console.log(`chaos shrink: ddmin over ${candidates.length} entries for invariant ${signature} (budget ${values['shrink-budget']} trials)`);
    let trial = 0;
    const attempts = positive('shrink-attempts', values['shrink-attempts']);
    const shrinkConfig = { ...config, failFast: true };
    const shrunk = await ddmin(candidates, async (subset: typeof candidates) => {
      trial++;
      const savedConfig = { ...config };
      Object.assign(config, shrinkConfig);
      try {
        // A timing-dependent failure counts as reproduced if any attempt shows it.
        for (let attempt = 1; attempt <= attempts; attempt++) {
          const { outcome } = await runOnce({ label: `shrink-${trial}-${attempt}`, replay: subset as Parameters<typeof runChaos>[0]['replay'], injectFault: config.injectFault, saveEvidence: false });
          if (outcome.violations.some((item: { invariant: string }) => item.invariant === signature)) return true;
        }
        return false;
      } catch (error) {
        console.log(`chaos shrink trial ${trial} errored: ${error instanceof Error ? error.message : String(error)}`);
        return false;
      } finally {
        Object.assign(config, savedConfig);
      }
    }, {
      budget: positive('shrink-budget', values['shrink-budget']),
      // Entries a candidate cannot apply would be skipped anyway; equivalent candidates share a trial.
      normalize: (subset: typeof candidates) => applicableEntries(subset, {
        pages: Object.keys(golden.pages),
        browsers: config.browsers,
        network: config.network,
        hostRestart: config.hostRestart,
        accounts: config.accounts,
        shaping: config.shaping,
        skew: config.skew,
        media: Object.keys(golden.media ?? {}),
        open: Object.keys(golden.open ?? {}),
      }, createModel),
      onTrial: ({ trial: t, size, failed }: { trial: number; size: number; failed: boolean }) => console.log(`chaos shrink trial ${t}: ${size} entries -> ${failed ? 'reproduces' : 'passes'}`),
    });
    const shrinkInfo: Record<string, unknown> = { signature, original: candidates.length, minimal: shrunk.minimal, trials: shrunk.trials, exhausted: shrunk.exhausted, history: shrunk.history };
    report.shrink = shrinkInfo;
    const minimalPath = reportPath.replace(/\.json$/, '-minimal.json');
    // The minimal sequence as a replayable report.
    const minimalRun = await runOnce({ label: 'minimal', replay: shrunk.minimal as Parameters<typeof runChaos>[0]['replay'], injectFault: config.injectFault, saveEvidence: false });
    await writeFile(minimalPath, JSON.stringify(buildReport({
      seed,
      config: report.config,
      golden,
      harness,
      browserVersion: minimalRun.browserVersion,
      started: minimalRun.started,
      finished: minimalRun.finished,
      outcome: minimalRun.outcome as unknown as ChaosOutcome,
      limits,
    }), null, 2) + '\n');
    shrinkInfo.minimalReport = minimalPath;
    await writeFile(reportPath, JSON.stringify(report, null, 2) + '\n');
    console.log(`chaos shrink: ${candidates.length} -> ${shrunk.minimal.length} entries in ${shrunk.trials} trials: ${(shrunk.minimal as Array<{ name: string }>).map(entry => entry.name).join(', ')}`);
    console.log(`chaos shrink: minimal replayable report ${minimalPath}`);
  }
  if (report.status !== 'passed') exitCode = 1;
  console.log(`chaos seed: ${seed} (replay with: npm run test:chaos -- --replay ${reportPath})`);
} finally {
  if (values.keep) console.log(`chaos: work directory retained: ${work}`);
  await dispatcher.close().catch(() => {});
}
process.exit(exitCode);
