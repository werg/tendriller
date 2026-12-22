#!/usr/bin/env node
// Runs the Node test suites of `npm run check`, reusing a test file's earlier pass only when
// everything it could depend on is unchanged.
//
//   node scripts/test-cache/run.mjs <suite>...              run suites in order (npm scripts use this)
//   node scripts/test-cache/run.mjs --plan <out> --shards N [--server-parts K]
//                                                           assign every unit to a shard (CI)
//   node scripts/test-cache/run.mjs --plan-file <plan> --shard I [--keep-going]
//                                                           run one shard of a plan (CI)
//   --report <path>        write the per-unit report (JSON)
//   --new-entries <dir>    also write each newly stored result there (CI uploads them)
//
// Environment:
//   TENDRILLER_TEST_CACHE=0        run every file without tracing or reuse, exactly as `node --test`
//   TENDRILLER_TEST_CACHE_FULL=1   run every file, and report any whose cached result would differ
//   TENDRILLER_TEST_CACHE_DIR      the result store (default .cache/test-results)
//   TENDRILLER_TEST_CACHE_MAX_AGE_DAYS  ignore results older than this (default 7)
//
// A file is reused only from a stored pass whose key (Node, OS, lockfiles, suite flags and cwd,
// allowed environment, tracer version) equals this run's and whose recorded inputs (every module
// loaded, file read, directory listed and path probed, by the test and every process it started)
// all hash as they did. See docs/DEVELOPMENT.md#incremental-checks.
import { spawn, execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inputContext } from './inputs.mjs';
import { fileOutcomes } from './reporter.mjs';
import { ResultStore, fileKey, runKey, writeEntry } from './store.mjs';
import { SUITES, allUnits, neverCached, suiteByName, suiteFiles } from './suites.mjs';
import { inputsFromTrace, readTraces } from './traces.mjs';
import { ownedTempDir } from '../lib/owned-temp-dir.mjs';

const root = resolve(import.meta.dirname, '../..');
const here = import.meta.dirname;
const TRACER = pathToFileURL(join(here, 'tracer.mjs')).href;
const REPORTER = pathToFileURL(join(here, 'reporter.mjs')).href;
const PRIVATE_TMP = join(root, 'scripts/private-tmp.mjs');

export function cacheSettings(env = process.env) {
  return {
    enabled: env.TENDRILLER_TEST_CACHE !== '0' && env.TENDRILLER_TEST_CACHE !== 'false',
    full: env.TENDRILLER_TEST_CACHE_FULL === '1' || env.TENDRILLER_TEST_CACHE_FULL === 'true',
    dir: resolve(root, env.TENDRILLER_TEST_CACHE_DIR || '.cache/test-results'),
    maxAgeDays: Number(env.TENDRILLER_TEST_CACHE_MAX_AGE_DAYS || 7),
  };
}

function git(...args) {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}
const short = id => (id ?? 'unknown').slice(0, 12);

function parseArgs(argv) {
  const options = { suites: [], keepGoing: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const value = () => argv[++index];
    if (arg === '--plan') options.plan = value();
    else if (arg === '--shards') options.shards = Number(value());
    else if (arg === '--server-parts') options.serverParts = Number(value());
    else if (arg === '--plan-file') options.planFile = value();
    else if (arg === '--shard') options.shard = Number(value());
    else if (arg === '--report') options.report = value();
    else if (arg === '--new-entries') options.newEntries = value();
    else if (arg === '--keep-going') options.keepGoing = true;
    else if (arg === '--file') (options.files ??= []).push(value());
    else if (arg.startsWith('--')) throw Error(`unknown option ${arg}`);
    else options.suites.push(arg);
  }
  return options;
}

/** The context every lookup and new entry in this run shares. */
export function runContext(settings, /** @type {{ at?: string, head?: string, tree?: string, nodeVersion?: string }} */ { at = root, head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}'), nodeVersion } = {}) {
  const store = new ResultStore(settings.dir, { maxAgeDays: settings.maxAgeDays });
  if (settings.enabled) store.load();
  return { root: at, settings, store, head, run: runKey(at, { nodeVersion }), ctx: inputContext(at, { normalize: [head, tree] }) };
}

/** Whether a unit's stored pass can stand in for running it now. */
export function decide(context, unit, suite = suiteByName(unit.suite)) {
  if (suite.command) return { reuse: null, cacheable: false, why: 'runs as a whole (not traced)' };
  if (!context.settings.enabled) return { reuse: null, cacheable: false, why: 'test cache off (TENDRILLER_TEST_CACHE=0)' };
  const never = neverCached(context.root, unit.file);
  if (never) return { reuse: null, cacheable: false, why: never };
  const { keyDigest } = fileKey(context.run, suite, unit.file);
  const found = context.store.lookup(keyDigest, context.ctx);
  if (context.settings.full) return { reuse: null, wouldReuse: found.entry, cacheable: true, why: 'full run' };
  return { reuse: found.entry, cacheable: true, why: found.why };
}

const defaultReporter = () => process.stdout.isTTY || Number(process.versions.node.split('.')[0]) >= 23 ? 'spec' : 'tap';

function run(command, args, /** @type {{ cwd?: string, env?: NodeJS.ProcessEnv, stdio?: import('node:child_process').StdioOptions }} */ { cwd, env, stdio = 'inherit' }) {
  return new Promise(resolveRun => {
    const started = Date.now();
    const child = spawn(command, args, { cwd, env, stdio });
    for (const signal of /** @type {NodeJS.Signals[]} */ (['SIGINT', 'SIGTERM', 'SIGHUP'])) process.once(signal, () => child.kill(signal));
    child.once('error', error => { console.error(error.message); resolveRun({ code: 127, seconds: (Date.now() - started) / 1000 }); });
    child.once('exit', (code, signal) => resolveRun({ code: code ?? (signal ? 128 : 1), seconds: (Date.now() - started) / 1000 }));
  });
}

function childEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  // A runner started from inside a test must not look like that test's child.
  for (const name of ['NODE_TEST_CONTEXT', 'TENDRILLER_TEST_TRACE_OWNER', 'TENDRILLER_TEST_TRACE_SPAWN', 'TENDRILLER_TEST_TRACE_DIR', 'TENDRILLER_TEST_TRACE_ROOT']) {
    if (!(name in extra)) delete env[name];
  }
  return env;
}

/** Run the given units of one `node` suite; returns per-unit report rows and the exit code. */
export async function runNodeSuite(context, suite, units, options = {}) {
  const rows = [];
  const toRun = [];
  for (const unit of units) {
    const decision = decide(context, unit, suite);
    if (decision.reuse) {
      const entry = decision.reuse;
      rows.push({ ...unit, status: 'reused', reusedFrom: { commit: entry.commit, digest: entry.digest, passedAt: entry.passedAt }, seconds: 0 });
      console.log(`reused ${unit.file} from ${short(entry.commit)} (inputs ${short(entry.digest)})`);
    } else {
      toRun.push({ unit, decision });
    }
  }
  if (toRun.length === 0) return { rows, code: 0 };
  const tracing = context.settings.enabled;
  const at = context.root;
  const traceDir = ownedTempDir('tendriller-test-trace-');
  try {
    const events = join(traceDir, 'events.jsonl');
    const cwd = join(at, suite.cwd);
    const files = toRun.map(({ unit }) => suite.cwd === '.' ? unit.file : unit.file.slice(suite.cwd.length + 1));
    const reporters = tracing ? [`--test-reporter=${defaultReporter()}`, '--test-reporter-destination=stdout', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${events}`] : [];
    const env = tracing
      ? childEnv({ TENDRILLER_TEST_TRACE_DIR: traceDir, TENDRILLER_TEST_TRACE_ROOT: at, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${TRACER}`].filter(Boolean).join(' ') })
      : childEnv();
    const { code } = await run(process.execPath, [PRIVATE_TMP, '--strict', process.execPath, '--test', ...suite.flags, ...reporters, ...files], { cwd, env, stdio: options.stdio });
    if (!tracing) {
      for (const { unit, decision } of toRun) rows.push({ ...unit, status: code === 0 ? 'passed' : 'unknown', cache: 'off', reasons: [decision.why] });
      return { rows, code };
    }
    const outcomes = fileOutcomes(existsSync(events) ? readFileSync(events, 'utf8') : '');
    const traces = readTraces(traceDir);
    for (const { unit, decision } of toRun) {
      const outcome = outcomes.get(join(at, unit.file));
      const row = { ...unit, status: outcome?.status ?? 'not-reported', tests: outcome ? { passed: outcome.passed, failed: outcome.failed, skipped: outcome.skipped } : null, seconds: (outcome?.ms ?? 0) / 1000 };
      if (decision.cacheable) {
        const traced = inputsFromTrace(context.ctx, traces.get(unit.file));
        if (!traced.cacheable) { row.cache = 'uncacheable'; row.reasons = traced.reasons; }
        else if (row.status !== 'passed') { row.cache = row.status === 'no-tests' ? 'no evidence (no test passed)' : 'not stored (did not pass)'; }
        else {
          const { key, keyDigest } = fileKey(context.run, suite, unit.file);
          const entry = context.store.add({ suite, file: unit.file, key, keyDigest, inputs: traced.inputs, commit: context.head, durationMs: outcome.ms, tests: row.tests });
          if (options.newEntries) writeEntry(options.newEntries, entry);
          row.cache = 'stored';
          row.digest = entry.digest;
          row.inputCount = entry.inputCount;
        }
        if (decision.wouldReuse) row.divergence = compare(decision.wouldReuse, row, traced);
        if (!decision.wouldReuse && !context.settings.full) row.why = decision.why;
      } else {
        row.cache = 'never';
        row.reasons = [decision.why];
      }
      rows.push(row);
    }
    return { rows, code };
  } finally {
    rmSync(traceDir, { recursive: true, force: true });
  }
}

/** In a full run: what reusing the stored pass would have hidden, if anything. */
function compare(entry, row, traced) {
  const from = `${short(entry.commit)} (inputs ${short(entry.digest)})`;
  if (row.status !== 'passed') return { kind: 'outcome', message: `would have reused a pass from ${from}, but the file now ${row.status === 'failed' ? 'fails' : `reports ${row.status}`}` };
  if (!traced.cacheable) return { kind: 'cacheability', message: `would have reused ${from}, but this run is uncacheable: ${traced.reasons.join('; ')}` };
  const recorded = new Set(Object.keys(entry.inputs.f));
  const now = Object.keys(traced.inputs.f);
  const added = now.filter(path => !recorded.has(path));
  const dropped = [...recorded].filter(path => !now.includes(path));
  if (added.length || dropped.length) return { kind: 'inputs', message: `would have reused ${from}, but this run read different files (+${added.slice(0, 5).join(', ') || '-'}; -${dropped.slice(0, 5).join(', ') || '-'})` };
  return null;
}

async function runCommandSuite(suite, unit) {
  const [command, ...args] = suite.command;
  const bin = command === 'node' ? process.execPath : join(root, command);
  const partArgs = unit.part ? [suite.shardFlag(unit.part)] : [];
  // (under its own TMPDIR, so what workerd and Miniflare leave there goes with it)
  const { code, seconds } = await run(process.execPath, [PRIVATE_TMP, bin, ...args, ...partArgs], { cwd: root, env: childEnv() });
  return { rows: [{ ...unit, status: code === 0 ? 'ran' : 'failed', cache: 'never', reasons: ['runs as a whole (not traced)'], seconds }], code };
}

/** Run units grouped by suite in suite order. */
export async function runUnits(context, units, options = {}) {
  const rows = [];
  const failedSuites = [];
  for (const suite of SUITES) {
    const mine = units.filter(unit => unit.suite === suite.name);
    if (mine.length === 0) continue;
    if (failedSuites.length && !options.keepGoing) {
      rows.push(...mine.map(unit => ({ ...unit, status: 'not-run', reasons: ['an earlier suite failed'] })));
      continue;
    }
    const results = [];
    if (suite.command) for (const unit of mine) results.push(await runCommandSuite(suite, unit));
    else results.push(await runNodeSuite(context, suite, mine, options));
    for (const result of results) {
      rows.push(...result.rows);
      if (result.code !== 0) failedSuites.push(suite.name);
    }
  }
  return { rows, failedSuites };
}

export function planShards(units, { shards, estimate }) {
  const loads = Array.from({ length: shards }, () => 0);
  const sorted = units.map(unit => ({ ...unit, estimate: estimate(unit) }))
    .sort((a, b) => b.estimate - a.estimate || (a.id < b.id ? -1 : 1));
  for (const unit of sorted) {
    let target = 0;
    for (let index = 1; index < shards; index++) if (loads[index] < loads[target]) target = index;
    unit.shard = target + 1;
    loads[target] += unit.estimate;
  }
  return { units: sorted.sort((a, b) => (a.id < b.id ? -1 : 1)), loads };
}

function printReport(rows) {
  const counts = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  const uncacheable = rows.filter(row => row.cache === 'uncacheable');
  if (uncacheable.length) {
    console.log(`\nUncacheable (${uncacheable.length}): these always run`);
    for (const row of uncacheable) console.log(`  ${row.file}: ${row.reasons.join('; ')}`);
  }
  for (const row of rows.filter(row => row.divergence)) {
    const line = `${row.id}: ${row.divergence.message}`;
    console.log(row.divergence.kind === 'outcome' ? `::error title=Test cache would have hidden a failure::${line}` : `::warning title=Test cache divergence (${row.divergence.kind})::${line}`);
  }
  for (const row of rows.filter(row => ['not-reported', 'not-run', 'no-tests'].includes(row.status))) console.log(`NO EVIDENCE: ${row.id} was neither run nor reused (${row.status})`);
  console.log(`\nTest files: ${Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(', ')}`);
}

export function reportOf(context, rows, extra = {}) {
  return { version: 1, commit: context.head, node: process.version, full: context.settings.full, cache: context.settings.enabled, ...extra, units: rows };
}

async function main(argv) {
  const options = parseArgs(argv);
  const settings = cacheSettings();
  const context = runContext(settings);
  if (options.plan) {
    const shards = options.shards || 4;
    const serverParts = options.serverParts || 1;
    const durations = context.store.readDurations();
    const units = allUnits(root, { serverParts }).map(unit => {
      const decision = unit.file ? decide(context, unit) : { reuse: null };
      return { ...unit, reusable: Boolean(decision.reuse) };
    });
    const plan = planShards(units, { shards, estimate: unit => {
      if (unit.reusable) return 0.05;
      const suite = suiteByName(unit.suite);
      return durations[unit.id] ?? (unit.part ? suite.defaultSeconds / serverParts : suite.defaultSeconds);
    } });
    mkdirSync(resolve(options.plan, '..'), { recursive: true });
    writeFileSync(options.plan, JSON.stringify({ version: 1, commit: context.head, shards, serverParts, full: settings.full, loads: plan.loads, units: plan.units }, null, 1) + '\n');
    console.log(`Planned ${units.length} units (${units.filter(unit => unit.reusable).length} reusable) over ${shards} shards; estimated seconds: ${plan.loads.map(load => Math.round(load)).join(', ')}`);
    return 0;
  }
  let units;
  if (options.planFile) {
    const plan = JSON.parse(readFileSync(options.planFile, 'utf8'));
    if (plan.commit !== context.head) throw Error(`The plan is for ${plan.commit}, but this checkout is ${context.head}`);
    units = plan.units.filter(unit => unit.shard === options.shard);
  } else {
    const names = options.suites.length ? options.suites : SUITES.map(suite => suite.name);
    for (const name of names) if (!suiteByName(name)) throw Error(`unknown suite ${name}`);
    units = allUnits(root).filter(unit => names.includes(unit.suite) && (!options.files || options.files.includes(unit.file)));
    if (options.files && units.length !== options.files.length) throw Error(`--file names ${options.files.length} file(s) but ${units.length} match the suites`);
    const empty = names.filter(name => suiteByName(name).files && suiteFiles(root, suiteByName(name)).length === 0);
    if (empty.length) throw Error(`no test files in ${empty.join(', ')}: an empty suite gives no evidence`);
  }
  const { rows, failedSuites } = await runUnits(context, units, options);
  const durations = Object.fromEntries(rows.filter(row => row.seconds > 0 && row.status !== 'reused').map(row => [row.id, Math.round(row.seconds * 10) / 10]));
  if (settings.enabled && Object.keys(durations).length) context.store.writeDurations(durations);
  if (options.report) {
    mkdirSync(resolve(options.report, '..'), { recursive: true });
    writeFileSync(options.report, JSON.stringify(reportOf(context, rows, { shard: options.shard ?? null, failedSuites }), null, 1) + '\n');
  }
  printReport(rows);
  const noEvidence = rows.filter(row => ['not-reported', 'not-run', 'unknown', 'no-tests'].includes(row.status) && !(row.status === 'not-run' && failedSuites.length));
  return failedSuites.length || noEvidence.length || rows.some(row => row.status === 'failed' || row.divergence?.kind === 'outcome') ? 1 : 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error.stack ?? error); process.exitCode = 2; });
}
