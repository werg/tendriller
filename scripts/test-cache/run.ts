#!/usr/bin/env node
// Runs the Node test suites of `npm run check`, reusing a test file's earlier pass only when
// everything it could depend on is unchanged.
//
//   node scripts/test-cache/run.ts <suite>...              run suites in order (npm scripts use this)
//   node scripts/test-cache/run.ts --plan <out> --shards N [--server-parts K]
//                                                           assign every unit to a shard (CI)
//   node scripts/test-cache/run.ts --plan-file <plan> --shard I [--keep-going]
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
import { spawn, execFileSync, type StdioOptions } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { inputContext, type InputContext } from './inputs.ts';
import { fileOutcomes } from './reporter.ts';
import { ResultStore, fileKey, runKey, writeEntry, type RunKey, type StoreEntry, type TestCounts } from './store.ts';
import { SUITES, allUnits, neverCached, suiteByName, suiteFiles, type CommandSuiteSpec, type NodeSuiteSpec, type SuiteSpec, type TestUnit } from './suites.ts';
import { inputsFromTrace, readTraces, type TraceInputsResult } from './traces.ts';
import { ownedTempDir } from '../lib/owned-temp-dir.ts';
import type { Divergence, PlanFile, ReportRow } from './summary.ts';

const root = resolve(import.meta.dirname, '../..');
const here = import.meta.dirname;
const TRACER = pathToFileURL(join(here, 'tracer.ts')).href;
const REPORTER = pathToFileURL(join(here, 'reporter.ts')).href;
const PRIVATE_TMP = join(root, 'scripts/private-tmp.ts');

export interface CacheSettings {
  enabled: boolean;
  full: boolean;
  dir: string;
  maxAgeDays: number;
}

export interface RunContext {
  root: string;
  settings: CacheSettings;
  store: ResultStore;
  head: string | null;
  run: RunKey;
  ctx: InputContext;
}

export interface Decision {
  reuse: StoreEntry | null;
  wouldReuse?: StoreEntry | null;
  cacheable: boolean;
  why?: string;
}

export interface RunOptions {
  suites: string[];
  keepGoing: boolean;
  plan?: string;
  shards?: number;
  serverParts?: number;
  planFile?: string;
  shard?: number;
  report?: string;
  newEntries?: string;
  files?: string[];
  stdio?: StdioOptions;
}

interface DetailedReportRow extends ReportRow {
  tests?: TestCounts | null;
  inputCount?: number;
}

export function cacheSettings(env: NodeJS.ProcessEnv = process.env): CacheSettings {
  return {
    enabled: env.TENDRILLER_TEST_CACHE !== '0' && env.TENDRILLER_TEST_CACHE !== 'false',
    full: env.TENDRILLER_TEST_CACHE_FULL === '1' || env.TENDRILLER_TEST_CACHE_FULL === 'true',
    dir: resolve(root, env.TENDRILLER_TEST_CACHE_DIR || '.cache/test-results'),
    maxAgeDays: Number(env.TENDRILLER_TEST_CACHE_MAX_AGE_DAYS || 7),
  };
}

function git(...args: string[]): string | null {
  try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
}
const short = (id: string | null | undefined): string => (id ?? 'unknown').slice(0, 12);

function parseArgs(argv: string[]): RunOptions {
  const options: RunOptions = { suites: [], keepGoing: false };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === undefined) continue;
    const value = (): string => {
      const next = argv[++index];
      if (next === undefined) throw Error(`missing value for ${arg}`);
      return next;
    };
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
export function runContext(
  settings: CacheSettings,
  { at = root, head = git('rev-parse', 'HEAD'), tree = git('rev-parse', 'HEAD^{tree}'), nodeVersion }: {
    at?: string;
    head?: string | null;
    tree?: string | null;
    nodeVersion?: string;
  } = {},
): RunContext {
  const store = new ResultStore(settings.dir, { maxAgeDays: settings.maxAgeDays });
  if (settings.enabled) store.load();
  return { root: at, settings, store, head, run: runKey(at, { nodeVersion }), ctx: inputContext(at, { normalize: [head, tree] }) };
}

/** Whether a unit's stored pass can stand in for running it now. */
export function decide(context: RunContext, unit: TestUnit, suite: SuiteSpec | undefined = suiteByName(unit.suite)): Decision {
  if (!suite || suite.command) return { reuse: null, cacheable: false, why: 'runs as a whole (not traced)' };
  if (!context.settings.enabled) return { reuse: null, cacheable: false, why: 'test cache off (TENDRILLER_TEST_CACHE=0)' };
  const file = unit.file ?? '';
  const never = neverCached(context.root, file);
  if (never) return { reuse: null, cacheable: false, why: never };
  const { keyDigest } = fileKey(context.run, suite, file);
  const found = context.store.lookup(keyDigest, context.ctx);
  if (context.settings.full) return { reuse: null, wouldReuse: found.entry, cacheable: true, why: 'full run' };
  return { reuse: found.entry, cacheable: true, why: found.why };
}

const defaultReporter = (): string => process.stdout.isTTY || Number(process.versions.node.split('.')[0]) >= 23 ? 'spec' : 'tap';

function run(command: string, args: string[], { cwd, env, stdio = 'inherit' }: { cwd?: string; env?: NodeJS.ProcessEnv; stdio?: StdioOptions }): Promise<{ code: number; seconds: number }> {
  return new Promise(resolveRun => {
    const started = Date.now();
    const child = spawn(command, args, { cwd, env, stdio });
    for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as NodeJS.Signals[]) process.once(signal, () => child.kill(signal));
    child.once('error', error => { console.error(error.message); resolveRun({ code: 127, seconds: (Date.now() - started) / 1000 }); });
    child.once('exit', (code, signal) => resolveRun({ code: code ?? (signal ? 128 : 1), seconds: (Date.now() - started) / 1000 }));
  });
}

function childEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...extra };
  // A runner started from inside a test must not look like that test's child.
  for (const name of ['NODE_TEST_CONTEXT', 'TENDRILLER_TEST_TRACE_OWNER', 'TENDRILLER_TEST_TRACE_SPAWN', 'TENDRILLER_TEST_TRACE_DIR', 'TENDRILLER_TEST_TRACE_ROOT']) {
    if (!(name in extra)) delete env[name];
  }
  return env;
}

/** Run the given units of one `node` suite; returns per-unit report rows and the exit code. */
export async function runNodeSuite(
  context: RunContext,
  suite: NodeSuiteSpec,
  units: TestUnit[],
  options: Partial<RunOptions> = {},
): Promise<{ rows: DetailedReportRow[]; code: number }> {
  const rows: DetailedReportRow[] = [];
  const toRun: Array<{ unit: TestUnit; decision: Decision }> = [];
  for (const unit of units) {
    const decision = decide(context, unit, suite);
    if (decision.reuse) {
      const entry = decision.reuse;
      rows.push({ ...unit, status: 'reused', reusedFrom: { commit: entry.commit ?? 'unknown', digest: entry.digest, passedAt: entry.passedAt }, seconds: 0 });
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
    const files = toRun.map(({ unit }) => {
      const file = unit.file ?? '';
      return suite.cwd === '.' ? file : file.slice(suite.cwd.length + 1);
    });
    const reporters = tracing ? [`--test-reporter=${defaultReporter()}`, '--test-reporter-destination=stdout', `--test-reporter=${REPORTER}`, `--test-reporter-destination=${events}`] : [];
    const env = tracing
      ? childEnv({ TENDRILLER_TEST_TRACE_DIR: traceDir, TENDRILLER_TEST_TRACE_ROOT: at, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${TRACER}`].filter(Boolean).join(' ') })
      : childEnv();
    const { code } = await run(process.execPath, [PRIVATE_TMP, '--strict', process.execPath, '--test', ...suite.flags, ...reporters, ...files], { cwd, env, stdio: options.stdio });
    if (!tracing) {
      for (const { unit, decision } of toRun) rows.push({ ...unit, status: code === 0 ? 'passed' : 'unknown', cache: 'off', reasons: decision.why ? [decision.why] : [] });
      return { rows, code };
    }
    const outcomes = fileOutcomes(existsSync(events) ? readFileSync(events, 'utf8') : '');
    const traces = readTraces(traceDir);
    for (const { unit, decision } of toRun) {
      const file = unit.file ?? '';
      const outcome = outcomes.get(join(at, file));
      const row: DetailedReportRow = { ...unit, status: outcome?.status ?? 'not-reported', tests: outcome ? { passed: outcome.passed, failed: outcome.failed, skipped: outcome.skipped } : null, seconds: (outcome?.ms ?? 0) / 1000 };
      if (decision.cacheable) {
        const traced = inputsFromTrace(context.ctx, traces.get(file));
        if (!traced.cacheable || !traced.inputs) { row.cache = 'uncacheable'; row.reasons = traced.reasons; }
        else if (row.status !== 'passed') { row.cache = row.status === 'no-tests' ? 'no evidence (no test passed)' : 'not stored (did not pass)'; }
        else {
          const { key, keyDigest } = fileKey(context.run, suite, file);
          const entry = context.store.add({ suite, file, key, keyDigest, inputs: traced.inputs, commit: context.head, durationMs: outcome?.ms ?? 0, tests: row.tests ?? null });
          if (options.newEntries) writeEntry(options.newEntries, entry);
          row.cache = 'stored';
          row.digest = entry.digest;
          row.inputCount = entry.inputCount;
        }
        if (decision.wouldReuse) row.divergence = compare(decision.wouldReuse, row, traced);
        if (!decision.wouldReuse && !context.settings.full) row.why = decision.why;
      } else {
        row.cache = 'never';
        row.reasons = decision.why ? [decision.why] : [];
      }
      rows.push(row);
    }
    return { rows, code };
  } finally {
    rmSync(traceDir, { recursive: true, force: true });
  }
}

/** In a full run: what reusing the stored pass would have hidden, if anything. */
function compare(entry: StoreEntry, row: DetailedReportRow, traced: TraceInputsResult): Divergence | null {
  const from = `${short(entry.commit)} (inputs ${short(entry.digest)})`;
  if (row.status !== 'passed') return { kind: 'outcome', message: `would have reused a pass from ${from}, but the file now ${row.status === 'failed' ? 'fails' : `reports ${row.status}`}` };
  if (!traced.cacheable || !traced.inputs) return { kind: 'cacheability', message: `would have reused ${from}, but this run is uncacheable: ${traced.reasons.join('; ')}` };
  const recorded = new Set(Object.keys(entry.inputs.f));
  const now = Object.keys(traced.inputs.f);
  const added = now.filter(path => !recorded.has(path));
  const dropped = [...recorded].filter(path => !now.includes(path));
  if (added.length || dropped.length) return { kind: 'inputs', message: `would have reused ${from}, but this run read different files (+${added.slice(0, 5).join(', ') || '-'}; -${dropped.slice(0, 5).join(', ') || '-'})` };
  return null;
}

async function runCommandSuite(suite: CommandSuiteSpec, unit: TestUnit): Promise<{ rows: DetailedReportRow[]; code: number }> {
  const [command, ...args] = suite.command;
  if (!command) throw Error(`suite ${suite.name} has an empty command`);
  const bin = command === 'node' ? process.execPath : join(root, command);
  const partArgs = unit.part && suite.shardFlag ? [suite.shardFlag(unit.part)] : [];
  // (under its own TMPDIR, so what workerd and Miniflare leave there goes with it)
  const { code, seconds } = await run(process.execPath, [PRIVATE_TMP, bin, ...args, ...partArgs], { cwd: root, env: childEnv() });
  return { rows: [{ ...unit, status: code === 0 ? 'ran' : 'failed', cache: 'never', reasons: ['runs as a whole (not traced)'], seconds }], code };
}

/** Run units grouped by suite in suite order. */
export async function runUnits(context: RunContext, units: TestUnit[], options: Partial<RunOptions> = {}): Promise<{ rows: DetailedReportRow[]; failedSuites: string[] }> {
  const rows: DetailedReportRow[] = [];
  const failedSuites: string[] = [];
  for (const suite of SUITES) {
    const mine = units.filter(unit => unit.suite === suite.name);
    if (mine.length === 0) continue;
    if (failedSuites.length && !options.keepGoing) {
      rows.push(...mine.map(unit => ({ ...unit, status: 'not-run', reasons: ['an earlier suite failed'] })));
      continue;
    }
    const results: Array<{ rows: DetailedReportRow[]; code: number }> = [];
    if (suite.command) for (const unit of mine) results.push(await runCommandSuite(suite, unit));
    else results.push(await runNodeSuite(context, suite, mine, options));
    for (const result of results) {
      rows.push(...result.rows);
      if (result.code !== 0) failedSuites.push(suite.name);
    }
  }
  return { rows, failedSuites };
}

export interface PlannedUnit extends TestUnit {
  estimate: number;
  shard?: number;
  reusable?: boolean;
}

export function planShards(units: TestUnit[], { shards, estimate }: { shards: number; estimate: (unit: TestUnit) => number }): { units: PlannedUnit[]; loads: number[] } {
  const loads = Array.from({ length: shards }, () => 0);
  const sorted: PlannedUnit[] = units.map(unit => ({ ...unit, estimate: estimate(unit) }))
    .sort((a, b) => b.estimate - a.estimate || (a.id < b.id ? -1 : 1));
  for (const unit of sorted) {
    let target = 0;
    for (let index = 1; index < shards; index++) if ((loads[index] ?? 0) < (loads[target] ?? 0)) target = index;
    unit.shard = target + 1;
    loads[target] = (loads[target] ?? 0) + unit.estimate;
  }
  return { units: sorted.sort((a, b) => (a.id < b.id ? -1 : 1)), loads };
}

function printReport(rows: DetailedReportRow[]): void {
  const counts: Record<string, number> = {};
  for (const row of rows) counts[row.status] = (counts[row.status] ?? 0) + 1;
  const uncacheable = rows.filter(row => row.cache === 'uncacheable');
  if (uncacheable.length) {
    console.log(`\nUncacheable (${uncacheable.length}): these always run`);
    for (const row of uncacheable) console.log(`  ${row.file}: ${(row.reasons ?? []).join('; ')}`);
  }
  for (const row of rows.filter(row => row.divergence)) {
    const line = `${row.id}: ${row.divergence?.message}`;
    console.log(row.divergence?.kind === 'outcome' ? `::error title=Test cache would have hidden a failure::${line}` : `::warning title=Test cache divergence (${row.divergence?.kind})::${line}`);
  }
  for (const row of rows.filter(row => ['not-reported', 'not-run', 'no-tests'].includes(row.status))) console.log(`NO EVIDENCE: ${row.id} was neither run nor reused (${row.status})`);
  console.log(`\nTest files: ${Object.entries(counts).map(([status, count]) => `${count} ${status}`).join(', ')}`);
}

export function reportOf(context: RunContext, rows: DetailedReportRow[], extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { version: 1, commit: context.head, node: process.version, full: context.settings.full, cache: context.settings.enabled, ...extra, units: rows };
}

async function main(argv: string[]): Promise<number> {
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
      const reusable = (unit as TestUnit & { reusable?: boolean }).reusable;
      if (reusable) return 0.05;
      const suite = suiteByName(unit.suite);
      const defaultSeconds = suite?.defaultSeconds ?? 1;
      return durations[unit.id] ?? (unit.part ? defaultSeconds / serverParts : defaultSeconds);
    } });
    mkdirSync(resolve(options.plan, '..'), { recursive: true });
    writeFileSync(options.plan, JSON.stringify({ version: 1, commit: context.head, shards, serverParts, full: settings.full, loads: plan.loads, units: plan.units }, null, 1) + '\n');
    console.log(`Planned ${units.length} units (${units.filter(unit => unit.reusable).length} reusable) over ${shards} shards; estimated seconds: ${plan.loads.map(load => Math.round(load)).join(', ')}`);
    return 0;
  }
  let units: TestUnit[];
  if (options.planFile) {
    const plan = JSON.parse(readFileSync(options.planFile, 'utf8')) as PlanFile;
    if (plan.commit !== context.head) throw Error(`The plan is for ${plan.commit}, but this checkout is ${context.head}`);
    units = plan.units.filter(unit => unit.shard === options.shard) as TestUnit[];
  } else {
    const names = options.suites.length ? options.suites : SUITES.map(suite => suite.name);
    for (const name of names) if (!suiteByName(name)) throw Error(`unknown suite ${name}`);
    units = allUnits(root).filter(unit => names.includes(unit.suite) && (!options.files || (unit.file !== undefined && options.files.includes(unit.file))));
    if (options.files && units.length !== options.files.length) throw Error(`--file names ${options.files.length} file(s) but ${units.length} match the suites`);
    const empty = names.filter(name => {
      const suite = suiteByName(name);
      return suite?.files && suiteFiles(root, suite).length === 0;
    });
    if (empty.length) throw Error(`no test files in ${empty.join(', ')}: an empty suite gives no evidence`);
  }
  const { rows, failedSuites } = await runUnits(context, units, options);
  const durations = Object.fromEntries(rows.filter(row => (row.seconds ?? 0) > 0 && row.status !== 'reused').map(row => [row.id, Math.round((row.seconds ?? 0) * 10) / 10]));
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
  main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.stack ?? error.message : error); process.exitCode = 2; });
}
