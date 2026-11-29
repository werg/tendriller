#!/usr/bin/env node
// End-to-end performance benchmark: isolated packed host + published notes
// starter pages + real Chromium profiles. See scripts/bench/README.md.
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { cpus, loadavg, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { parseArgs, promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { setGlobalDispatcher } from 'undici';
import { createLocalDispatcher, localCertificatePin, startAgentProgram } from '../first-app-fixture.mjs';
import { hostLog as createHostLog } from './host.mjs';
import { buildIdentity, prepareWorld } from './workspace.mjs';
import { launchBrowser, measureLoad, MILESTONES, newProfile, throttlePage } from './browser.mjs';
import { aggregateRoutes, flattenPerf, medianRun, perfCounters, summarize, summarizeRuns, table } from './stats.mjs';

const root = resolve(import.meta.dirname, '../..');
const execute = promisify(execFile);
const ALL = ['cold', 'warm', 'converge', 'fresh-large', 'agent', 'cold-agent'];
const USAGE = `Usage: npm run bench -- [options]
  --runs N            repetitions per load scenario (default 5)
  --ops N             operations for convergence scenarios (default 10)
  --scenarios LIST    comma list of ${ALL.join(',')} (default all)
  --items N           existing notes on the large page (default 200)
  --small-items N     existing notes on the small page (default 10)
  --shape email       small page shaped like a mail dashboard: every other note a 5-16 KB body
                      (use with --small-items 80)
  --throttle          4x CPU (CDP, page main thread) + 150 ms RTT injected at the host
  --cpu N             CPU slowdown factor (overrides --throttle's 4)
  --latency MS        injected RTT in ms (overrides --throttle's 150)
  --root DIR          checkout whose built dist/ + server/public are measured (default this repo;
                      e.g. a clean git worktree built with npm run build)
  --port N            loopback HTTPS port (default 8795)
  --out FILE          result JSON (default test-results/bench/<timestamp>.json)
  --rate-limit N      raise the host's request-rate bindings to at least N/min (default 100000;
                      0 keeps the production values, e.g. PAGE_RATE 600)
  --frames            proxy WebSockets and record host-to-client frames (cold-agent runs keep them)
  --cpu-profile       save DevTools CPU profiles (page + workers) of the first cold and fresh-large run
                      next to the result JSON, and print their top self-time functions
  --headed            show the browser
  --keep              keep the temporary world directory`;
const { values } = parseArgs({ options: {
  runs: { type: 'string', default: '5' }, ops: { type: 'string', default: '10' }, scenarios: { type: 'string', default: ALL.join(',') },
  items: { type: 'string', default: '200' }, 'small-items': { type: 'string', default: '10' }, shape: { type: 'string', default: 'plain' },
  throttle: { type: 'boolean' }, cpu: { type: 'string' }, latency: { type: 'string' },
  port: { type: 'string', default: '8795' }, root: { type: 'string' }, out: { type: 'string' }, headed: { type: 'boolean' }, keep: { type: 'boolean' }, 'cpu-profile': { type: 'boolean' }, frames: { type: 'boolean' }, 'rate-limit': { type: 'string', default: '100000' },
  help: { type: 'boolean' },
} });
if (values.help) { console.log(USAGE); process.exit(0); }
const int = (name, min = 1) => { const value = Number(values[name]); if (!Number.isSafeInteger(value) || value < min) throw Error(`--${name} must be an integer >= ${min}`); return value; };
const runs = int('runs'), ops = int('ops'), items = int('items'), smallItems = int('small-items'), port = int('port', 1024);
const scenarios = values.scenarios.split(',').map(value => value.trim()).filter(Boolean);
for (const scenario of scenarios) if (!ALL.includes(scenario)) throw Error(`Unknown scenario ${scenario}. ${USAGE}`);
const shape = values.shape;
if (!['plain', 'email'].includes(shape)) throw Error(`Unknown --shape ${shape}. ${USAGE}`);
const throttle = { cpu: values.cpu ? Number(values.cpu) : values.throttle ? 4 : 1, latencyMs: values.latency ? Number(values.latency) : values.throttle ? 150 : 0 };
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const outPath = resolve(values.out ?? join(root, 'test-results/bench', `${stamp}${throttle.cpu > 1 || throttle.latencyMs ? '-throttled' : ''}.json`));

const measured = resolve(values.root ?? root);
const profileDir = values['cpu-profile'] ? outPath.replace(/\.json$/, '') + '-profiles' : null;
const profiled = new Set();
const dispatcher = createLocalDispatcher();
setGlobalDispatcher(dispatcher);
const log = message => console.log(`[${new Date().toISOString().slice(11, 23)}] ${message}`);
const sleep = ms => new Promise(done => setTimeout(done, ms));

const build = await buildIdentity(measured);
const git = async args => (await execute('git', args, { cwd: measured })).stdout.trim();
const result = {
  format: 'tendriller-bench-v1', startedAt: new Date().toISOString(),
  options: { runs, ops, items, smallItems, shape, scenarios, throttle, port },
  environment: { measuredRoot: measured, cpus: cpus().length, loadAverageAtStart: loadavg().map(v => Math.round(v * 10) / 10), node: process.version, platform: `${process.platform}-${process.arch}`, gitHead: await git(['rev-parse', 'HEAD']),
    gitDirtyFiles: (await git(['status', '--porcelain'])).split('\n').filter(Boolean).length, build },
  setup: {}, scenarios: {}, server: {},
};
log(`bench: engine ${build.engineSha256.slice(0, 12)} built ${build.engineArchiveBuiltAt}; throttle ${JSON.stringify(throttle)}`);

const directory = await mkdtemp(join(tmpdir(), 'tbn-'));
let world, browser, agent;
// Every agent-program stdout line with its arrival time (wall clock), for timing what it reports.
const agentLines = [];
const profiles = [];
try {
  const setupStarted = Date.now();
  world = await prepareWorld({ root: measured, directory, port, pages: ['small', 'large'], log, frames: Boolean(values.frames), rateLimit: Number(values['rate-limit']) });
  result.setup.worldMs = Date.now() - setupStarted;
  result.setup.pages = world.pages;
  result.setup.chronolog = world.chronolog;
  const hostLog = createHostLog(world.service);
  const setupSeq = await hostLog.seq();

  browser = await launchBrowser({ certificatePin: await localCertificatePin(port), port, headless: !values.headed });
  result.environment.chromium = browser.version();
  const profile = async options => { const value = await newProfile(browser, options); profiles.push(value); return value; };

  // The owner's first browser creates each page's data (browser-first) and stays
  // online for the whole run as the member that admits every new device.
  log('bench: owner browser creates page data and seeds notes');
  const owner = await profile({ label: 'owner', expected: 0 });
  const ownerTabs = {};
  for (const [slug, count] of [['small', smallItems], ['large', items]]) {
    const tab = ownerTabs[slug] = await owner.context.newPage();
    const started = Date.now();
    await tab.goto(world.pages[slug].page_url);
    await tab.waitForFunction(() => window.__bench?.marks.canAuthor !== undefined, null, { timeout: 120_000 });
    const created = Date.now() - started;
    const seedStarted = Date.now();
    // `--shape email` (small page): like a mail dashboard's cached threads, every other note is a
    // 5-16 KB body; raw submits bypass the 2,000-character putNote command bound (the reducer has none).
    const large = shape === 'email' && slug === 'small';
    await tab.evaluate(async ({ count, large }) => {
      // Bounded batches: the session worker limits concurrent pending requests.
      const backend = window.tendril.application.backend;
      const body = offset => {
        if (!large || offset % 2) return `seed note ${offset}`;
        const size = 5_120 + ((offset * 2_654_435_761) >>> 0) % (11 * 1_024);
        const words = 'thread reply invoice meeting schedule attachment forward regards quarterly update'.split(' ');
        let text = `seed thread ${offset}: `;
        for (let i = 0; text.length < size; i++) text += words[(offset + i * 7) % words.length] + (i % 13 ? ' ' : '.\n');
        return text.slice(0, size);
      };
      for (let index = 0; index < count; index += 16) {
        const pending = [];
        for (let offset = index; offset < Math.min(count, index + 16); offset++)
          pending.push(await backend.submit({ operationId: crypto.randomUUID(),
            updates: [{ topic: 'notes', input: { action: 'putNote', noteId: crypto.randomUUID(), text: body(offset) } }] }));
        await Promise.all(pending.map(operation => operation.materialized()));
      }
    }, { count, large });
    await tab.waitForFunction(count => document.querySelectorAll('#notes li').length >= count, count, { timeout: 120_000 });
    result.setup[slug] = { items: count, shape: large ? 'email' : 'plain', firstBrowserCreateMs: created, seedMs: Date.now() - seedStarted, seedMsPerOp: Math.round((Date.now() - seedStarted) / count * 10) / 10 };
    log(`bench: ${slug} page has ${count} notes (create ${created} ms, seed ${result.setup[slug].seedMs} ms)`);
  }
  result.server.setup = aggregateRoutes(await hostLog.since(0));
  if (throttle.latencyMs) await hostLog.setLatency(throttle.latencyMs);
  const scenarioSeq = await hostLog.seq();

  // A failing scenario is recorded and later scenarios still run; results are
  // checkpointed after every scenario so a crash never loses earlier measurements.
  const checkpoint = async () => { await mkdir(resolve(outPath, '..'), { recursive: true }); await writeFile(outPath, JSON.stringify(result, null, 2) + '\n'); };
  const runScenario = async (name, work) => {
    const started = Date.now();
    try { await work(); }
    catch (error) {
      const message = String(error?.stack ?? error).split('\n').slice(0, 6).join('\n');
      result.scenarios[name] = { ...result.scenarios[name], error: message };
      result.failures = [...(result.failures ?? []), name];
      log(`bench: ${name} FAILED after ${Date.now() - started} ms: ${message.split('\n')[0]}`);
    }
    await checkpoint();
  };
  /** Start the agent program once (admitted by the online owner browser); every stdout line is timestamped. */
  let agentStart = null;
  const startAgent = () => agentStart ??= (async () => {
    log('bench: start agent program (admitted by the online owner browser)');
    const events = [], started = Date.now();
    // The agent's own boot/admission timeline (same clock as the browser's), one JSON line per entry.
    const agentPreload = join(directory, 'agent-timeline.mjs');
    await writeFile(agentPreload, `import ${JSON.stringify(pathToFileURL(world.preload).href)};
import { appendFileSync } from 'node:fs';
const { onTimeline } = await import(${JSON.stringify(pathToFileURL(join(world.app, 'node_modules/@tendriller/core/session/timeline.mjs')).href)});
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
`);
    agent = startAgentProgram({ cwd: world.app, preload: agentPreload, cli: world.cli, events,
      onLine: line => { try { agentLines.push({ at: Date.now(), value: JSON.parse(line) }); } catch {} } });
    await agent.waitFor(value => value.hub === 'connected', 'hub connection', 120_000);
    const hubMs = Date.now() - started;
    const small = world.pages.small.id;
    // Every page this program serves must be open: a page still replaying blocks the others.
    for (const slug of Object.keys(world.pages)) await agent.waitFor(value => value.page === world.pages[slug].id && value.canAuthor === true, `${slug} page admitted`, 180_000).catch(error => {
      // Keep the agent program's own status reports with the failure.
      throw Error(`${String(error?.message ?? error).split('\n')[0]}; key diagnoses: ${JSON.stringify(events.filter(event => event.keyDiagnosis))}; last agent events: ${JSON.stringify(events.slice(-12))}`.slice(0, 6000));
    });
    return { hubMs, admittedMs: Date.now() - started };
  })();
  const loadScenario = (name, loads) => {
    const summary = summarizeRuns(loads.map(load => load.metrics));
    const phases = summarizeRuns(loads.map(load => flattenPerf(load.perf)));
    const counters = summarizeRuns(loads.map(load => perfCounters(load.perf)));
    const representative = medianRun(loads, 'dataRendered');
    result.scenarios[name] = { runs: loads.map(({ waterfall, hostItems, ...load }) => ({ ...load, hostRoutes: aggregateRoutes(hostItems) })),
      summary, phases, counters, representative: { run: loads.indexOf(representative), waterfall: representative.waterfall,
        hostRoutes: aggregateRoutes(representative.hostItems) } };
    log(`bench: ${name}: dataRendered median ${summary.dataRendered?.median} ms p90 ${summary.dataRendered?.p90} ms`);
  };
  const coldLoad = async (slug, expected, label) => {
    const fresh = await profile({ label, expected });
    const page = await fresh.context.newPage();
    await throttlePage(page, throttle);
    const load = await measureLoad({ profile: fresh, page, url: world.pages[slug].page_url, hostLog,
      ...(profileDir && !profiled.has(slug) ? { cpuProfile: join(profileDir, `${label}`) } : {}) });
    profiled.add(slug);
    load.errors = fresh.errors;
    // The admitting owner tab's timeline during this load, rebased onto the new device's clock
    // (same machine), so admission shows both sides: attest -> owner admit -> keys arrive.
    load.ownerEntries = await ownerTabs[slug].evaluate(() => {
      const perf = window.tendril?.perf?.(); return perf ? { timeOrigin: perf.timeOrigin, entries: perf.entries } : null;
    }).then(owner => owner ? owner.entries.map(entry => ({ ...entry, t: Math.round((entry.t + owner.timeOrigin - load.timeOrigin) * 10) / 10 }))
      .filter(entry => entry.t >= 0 && entry.t <= (load.metrics.dataRendered ?? Infinity) + 100) : []).catch(() => []);
    if (load.perf) for (const entry of load.ownerEntries) {
      if (entry.ms === undefined) { const key = `owner ${entry.name}`; if (!(key in load.perf.marks)) load.perf.marks[key] = entry.t; }
      else { const key = `owner ${entry.name}`; if (!(key in load.perf.spans)) load.perf.spans[key] = { start: entry.t, ms: entry.ms }; }
    }
    return { fresh, page, load };
  };

  let warm;
  if (scenarios.includes('cold')) await runScenario('cold', async () => {
    const loads = [];
    for (let index = 0; index < runs; index++) {
      log(`bench: cold load ${index + 1}/${runs} (fresh profile, small page)`);
      const { fresh, load } = await coldLoad('small', smallItems, `cold-${index}`);
      loads.push(load);
      await fresh.context.close(); profiles.splice(profiles.indexOf(fresh), 1);
    }
    loadScenario('cold', loads);
  });
  if (scenarios.includes('warm') || scenarios.includes('converge') || scenarios.includes('agent')) await runScenario('warm', async () => {
    log('bench: warm profile first visit (untimed admission)');
    warm = await coldLoad('small', smallItems, 'warm');
    if (scenarios.includes('warm')) {
      const loads = [];
      for (let index = 0; index < runs; index++) {
        log(`bench: warm reload ${index + 1}/${runs}`);
        await sleep(500);
        loads.push(await measureLoad({ profile: warm.fresh, page: warm.page, reload: true, hostLog }));
      }
      loadScenario('warm', loads);
    }
  });

  // A authors through the real form; B is the admitted warm profile on the same page.
  const converge = async (name, author) => {
    const samples = [];
    const seen = await warm.page.evaluate(() => document.querySelectorAll('#notes li').length);
    for (let index = 0; index < ops; index++) {
      const text = `${name} ${index} ${randomUUID()}`;
      const remote = warm.page.evaluate(text => window.__bench.waitForText(text), text).catch(() => null);
      const sample = await author(text, index);
      const remoteAt = await Promise.race([remote, sleep(60_000).then(() => null)]);
      samples.push({ ...sample, remoteMs: remoteAt === null ? null : remoteAt - sample.t0 });
      await sleep(250);
    }
    const after = await warm.page.evaluate(() => document.querySelectorAll('#notes li').length);
    return { samples, notesBefore: seen, notesAfter: after };
  };
  if (scenarios.includes('converge')) await runScenario('converge', async () => {
    if (!warm) throw Error('warm profile unavailable');
    log(`bench: two-browser convergence (${ops} ops, owner -> warm profile)`);
    const transportBefore = await hostLog.transport();
    const seq = await hostLog.seq();
    const a = ownerTabs.small;
    const outcome = await converge('converge', async text => {
      const local = a.evaluate(text => window.__bench.waitForText(text), text).catch(() => null);
      const t0 = await a.evaluate(text => {
        // "New note" first so every operation adds a note rather than editing the last one.
        document.querySelector('#new').click();
        const t0 = Date.now(); document.querySelector('#note').value = text; document.querySelector('#form').requestSubmit(); return t0;
      }, text);
      const localAt = await local;
      return { t0, localMs: localAt === null ? null : localAt - t0 };
    });
    result.scenarios.converge = { ...outcome, summary: { localMs: summarize(outcome.samples.map(s => s.localMs)), remoteMs: summarize(outcome.samples.map(s => s.remoteMs)) },
      transport: { before: transportBefore, after: await hostLog.transport() }, hostRoutes: aggregateRoutes(await hostLog.since(seq)) };
    log(`bench: converge remote median ${result.scenarios.converge.summary.remoteMs.median} ms`);
  });

  if (scenarios.includes('fresh-large')) await runScenario('fresh-large', async () => {
    const loads = [];
    for (let index = 0; index < runs; index++) {
      log(`bench: fresh device on ${items}-note page ${index + 1}/${runs}`);
      const { fresh, load } = await coldLoad('large', items, `fresh-large-${index}`);
      loads.push(load);
      await fresh.context.close(); profiles.splice(profiles.indexOf(fresh), 1);
    }
    loadScenario('fresh-large', loads);
  });

  if (scenarios.includes('agent')) await runScenario('agent', async () => {
    if (!warm) throw Error('warm profile unavailable');
    const { hubMs, admittedMs } = await startAgent();
    const cli = async args => {
      const begun = Date.now();
      const { stdout } = await execute(process.execPath, ['--import', world.preload, world.cli, ...args], { cwd: world.app, timeout: 120_000, maxBuffer: 16 * 1024 * 1024 });
      return { ms: Date.now() - begun, value: JSON.parse(stdout) };
    };
    // First attach-CLI round trip to the running agent program (retried until it answers).
    const statusStarted = Date.now();
    for (let attempt = 0; ; attempt++) {
      try { await cli(['--page', 'small', 'status']); break; }
      catch (error) { if (attempt >= 60) throw error; await sleep(500); }
    }
    const firstStatusMs = Date.now() - statusStarted;
    const seq = await hostLog.seq();
    // The agent authors through the attach CLI; the warm browser profile observes.
    const outcome = await converge('agent', async text => {
      const t0 = Date.now();
      const reply = await cli(['--page', 'small', 'command', 'putNote', JSON.stringify({ noteId: randomUUID(), text }),
        '--operation', randomUUID(), '--wait', 'materialized']);
      return { t0, cliMs: reply.ms };
    });
    for (const sample of outcome.samples) sample.afterCliMs = sample.remoteMs === null ? null : sample.remoteMs - sample.cliMs;
    const { samples } = outcome;
    result.scenarios.agent = { hubMs, admittedMs, firstStatusMs, ...outcome,
      summary: { cliMs: summarize(samples.map(s => s.cliMs)), remoteMs: summarize(samples.map(s => s.remoteMs)), afterCliMs: summarize(samples.map(s => s.afterCliMs)) },
      hostRoutes: aggregateRoutes(await hostLog.since(seq)) };
    log(`bench: agent -> browser median ${result.scenarios.agent.summary.remoteMs.median} ms (CLI ${result.scenarios.agent.summary.cliMs.median} ms)`);
  });

  // A brand-new owner device whose only online member is the agent program: the owner
  // browser is closed, so the agent must notice the attested device, admit it and seal the
  // page key. Runs last (it closes the owner browser the other scenarios rely on).
  if (scenarios.includes('cold-agent')) await runScenario('cold-agent', async () => {
    await startAgent();
    // Let the agent settle (snapshot upload, sync) before the owner goes away.
    await sleep(3_000);
    for (const tab of Object.values(ownerTabs)) await tab.close().catch(() => {});
    await owner.context.close().catch(() => {});
    log('bench: owner browser closed; the agent program is the only other member online');
    const loads = [];
    for (let index = 0; index < runs; index++) {
      // --cpu-profile: profile the last device (the longest control log), not the first.
      if (index === runs - 1) profiled.delete('small'); else profiled.add('small');
      const { fresh, page, load } = await coldLoad('small', smallItems, `cold-agent-${index}`);
      const key = await page.locator('#public-key').inputValue({ timeout: 5_000 }).catch(() => '');
      const at = wall => Math.round(wall - load.timeOrigin);
      const admitted = agentLines.find(line => line.value?.admission === 'new-device' && line.value.publicKey === key);
      const attest = load.hostItems.find(item => /peers\/enrollment/.test(item.route) && !/service \/api\/agent/.test(item.route));
      const snapshot = load.hostItems.filter(item => /snapshot/.test(item.route) && !/service \/api\/agent/.test(item.route));
      Object.assign(load.metrics, {
        agentReportsAdmitted: admitted ? at(admitted.at) : null,
        browserAttestRequest: attest ? at(attest.t) : null,
        snapshotFetchStatus: snapshot.find(item => item.method === 'GET')?.status ?? null,
      });
      // What the agent did between the device's attestation and its admission: requests it
      // sent right after a notification, or on a timer.
      load.agentActivity = load.hostItems.filter(item => /service \/api\/agent/.test(item.route)).map(item => ({ t: at(item.t), route: item.route.replace(/^service \/api\/agent\/pages\/:id\//, ''),
        ws: item.ws || undefined, status: item.status, ...(item.target ? { target: item.target } : {}) }));
      load.deviceKey = key.slice(0, 12);
      load.agentTimeline = (await readFile(join(directory, 'agent-timeline.jsonl'), 'utf8').catch(() => '')).split('\n').filter(Boolean)
        .map(line => { try { return JSON.parse(line); } catch { return null; } })
        .filter(entry => entry && entry.at >= load.timeOrigin && entry.at <= load.timeOrigin + (load.metrics.dataRendered ?? 120_000) + 1_000)
        .map(entry => ({ ...entry, t: Math.round(entry.at - load.timeOrigin) }));
      if (values.frames) load.frames = (await hostLog.socketFrames(load.timeOrigin - 1)).filter(frame => frame.t <= load.timeOrigin + (load.metrics.dataRendered ?? 120_000) + 1_000)
        .map(frame => ({ ...frame, t: at(frame.t) }));
      load.agentLines = agentLines.filter(line => line.at >= load.timeOrigin && line.at <= load.timeOrigin + (load.metrics.dataRendered ?? 120_000) + 1_000)
        .map(line => ({ t: at(line.at), ...line.value }));
      loads.push(load);
      await fresh.context.close().catch(() => {});
    }
    loadScenario('cold-agent', loads);
  });

  result.server.scenarios = aggregateRoutes(await hostLog.since(scenarioSeq));
  result.server.setupRequests = setupSeq;
  result.finishedAt = new Date().toISOString();
  result.environment.loadAverageAtEnd = loadavg().map(v => Math.round(v * 10) / 10);
  if (Math.max(result.environment.loadAverageAtStart[0], result.environment.loadAverageAtEnd[0]) > cpus().length / 2)
    log(`bench: WARNING load average ${result.environment.loadAverageAtStart[0]} -> ${result.environment.loadAverageAtEnd[0]} on ${cpus().length} CPUs; compare only against runs made under similar load`);
  // The engine is snapshotted at setup, but server/public assets are served live from --root.
  const buildAtEnd = await buildIdentity(measured);
  result.environment.buildChangedDuringRun = buildAtEnd.engineSha256 !== build.engineSha256 || buildAtEnd.workerBuiltAt !== build.workerBuiltAt;
  if (result.environment.buildChangedDuringRun) log('bench: WARNING the measured checkout was rebuilt during the run; use --root with a private build for stable numbers');
  await checkpoint();
  printReport(result);
  console.log(`\nbench: wrote ${outPath}`);
} finally {
  for (const value of profiles) await value.context.close().catch(() => {});
  await browser?.close().catch(() => {});
  if (agent) await agent.stop().catch(() => {});
  await world?.host.dispose().catch(() => {});
  if (!values.keep) await rm(directory, { recursive: true, force: true }).catch(() => {});
  else console.log(`bench: kept ${directory}`);
  await dispatcher.close().catch(() => {});
}

function printReport(result) {
  const loadKeys = ['ttfb', 'domContentLoaded', ...MILESTONES, 'requests', 'transferBytes', 'hostRequests', 'idleGapMs'];
  const rows = [];
  for (const name of ['cold', 'warm', 'fresh-large']) {
    const scenario = result.scenarios[name]; if (!scenario?.summary) continue;
    for (const key of loadKeys) if (scenario.summary[key]) rows.push({ scenario: name, metric: key, ...scenario.summary[key] });
  }
  for (const [name, keys] of [['converge', ['localMs', 'remoteMs']], ['agent', ['cliMs', 'remoteMs', 'afterCliMs']]]) {
    const scenario = result.scenarios[name]; if (!scenario?.summary) continue;
    for (const key of keys) rows.push({ scenario: name, metric: key, ...scenario.summary[key] });
  }
  console.log('\n' + table(rows, ['scenario', 'metric', 'n', 'median', 'p90', 'min', 'max']));
  for (const name of ['cold', 'warm', 'fresh-large']) {
    const phases = result.scenarios[name]?.phases; if (!phases || !Object.keys(phases).length) continue;
    console.log(`\n${name} boot phases (tendril.perf(): 'at' = ms since navigation start, 'span' = duration; medians over runs):`);
    console.log(table(Object.entries(phases).filter(([key]) => !key.endsWith('@start'))
      .map(([key, value]) => ({ phase: key, start: key.startsWith('span ') ? phases[`${key}@start`]?.median : value.median, ...value }))
      .sort((a, b) => (a.start ?? 0) - (b.start ?? 0)), ['phase', 'n', 'start', 'median', 'p90', 'min', 'max']));
  }
  if (result.failures?.length) console.log(`\nFAILED scenarios: ${result.failures.join(', ')}`);
  for (const name of ['cold', 'fresh-large']) {
    for (const run of result.scenarios[name]?.runs ?? []) for (const profile of run.cpuProfiles ?? []) {
      if (!profile.topFunctions) continue;
      console.log(`\n${name} CPU ${profile.target} (${profile.busyMs} ms busy of ${profile.totalMs} ms; ${profile.file}):`);
      console.log(table(profile.topFunctions.slice(0, 15), ['name', 'ms']));
    }
  }
  for (const name of ['cold', 'warm']) {
    const scenario = result.scenarios[name]; if (!scenario?.runs) continue;
    const run = scenario.runs[scenario.representative.run];
    console.log(`\n${name} waterfall (run ${scenario.representative.run}, ms since navigation start; * = worker request):`);
    console.log('milestones: ' + Object.entries(run.marks).sort((a, b) => a[1] - b[1]).map(([key, value]) => `${key} ${Math.round(value)}`).join(' | '));
    console.log('idle gaps >= 20 ms: ' + scenario.representative.waterfall.gaps.map(gap => `${Math.round(gap.from)}-${Math.round(gap.to)}`).join(', '));
    console.log(table(scenario.representative.waterfall.rows.slice(0, 120).map(row => ({ start: row.start, dur: row.duration, ttfb: row.ttfb,
      type: row.type + (row.worker ? '*' : ''), status: row.status, bytes: row.bytes, cached: row.cached ? 'y' : '', url: row.url.slice(0, 80) })),
      ['start', 'dur', 'ttfb', 'type', 'status', 'bytes', 'cached', 'url']));
  }
  console.log('\nhost endpoints during scenarios (top 20 by count):');
  console.log(table(result.server.scenarios.slice(0, 20).map(group => ({ endpoint: group.endpoint.slice(0, 70), count: group.count,
    median: group.ms.median, p90: group.ms.p90, max: group.ms.max, timing: Object.keys(group.serverTiming).join(',').slice(0, 30) })),
    ['endpoint', 'count', 'median', 'p90', 'max', 'timing']));
}
