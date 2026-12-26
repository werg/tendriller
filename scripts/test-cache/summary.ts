#!/usr/bin/env node
// The check's final verdict over sharded test runs (CI's `check` job).
//
//   node scripts/test-cache/summary.ts --plan <plan.json> --reports <dir> [--store <dir>] [--entries <dir>...]
//
// Fails unless every unit the check has at this commit (recomputed from the suites, not taken
// from the plan) appears in exactly one shard report, as either run and passed, or reused from a
// stored pass with identical inputs. A skipped, missing or duplicated unit gives no evidence.
// Then merges the shards' new passes and measured durations into the store and prunes it, and
// writes the per-unit table to $GITHUB_STEP_SUMMARY.
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, type Dirent } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ResultStore } from './store.ts';
import { allUnits } from './suites.ts';

export interface Divergence {
  kind: 'outcome' | 'cacheability' | 'inputs';
  message: string;
}

export interface ReportRow {
  id: string;
  suite?: string;
  file?: string;
  status: string;
  seconds?: number;
  cache?: string;
  digest?: string;
  reasons?: string[];
  why?: string;
  reusedFrom?: { commit: string; digest: string; passedAt?: string };
  divergence?: Divergence | null;
  shard?: number | null;
}

export interface ShardReport {
  version?: number;
  commit: string;
  shard: number | null;
  units: ReportRow[];
}

export interface PlanFile {
  commit: string;
  shards: number;
  serverParts?: number;
  full?: boolean;
  units: Array<{ id: string; suite?: string; file?: string; shard?: number }>;
}

const root = resolve(import.meta.dirname, '../..');
// 'no-tests' (every test skipped, or none registered) is no evidence: only a test that ran and passed counts
const OK = new Set(['passed', 'reused', 'ran']);
const short = (id: string | null | undefined): string => (id ?? 'unknown').slice(0, 12);

const parentPathOf = (entry: Dirent): string =>
  entry.parentPath ?? (entry as Dirent & { path: string }).path;

function findFiles(dir: string, name: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true, recursive: true })
    .filter(entry => entry.isFile() && entry.name === name)
    .map(entry => join(parentPathOf(entry), entry.name))
    .sort();
}

/** Check coverage and outcomes; returns `{ problems, rows }`. */
export function verify({ expected, plan, reports }: { expected: string[]; plan: PlanFile; reports: ShardReport[] }): { problems: string[]; rows: ReportRow[] } {
  const problems: string[] = [];
  const planned = new Set(plan.units.map(unit => unit.id));
  for (const id of expected) if (!planned.has(id)) problems.push(`${id} is a test unit at this commit but the plan does not assign it`);
  for (const id of planned) if (!expected.includes(id)) problems.push(`${id} is in the plan but is not a test unit at this commit`);
  const seen = new Map<string, ReportRow>();
  for (const report of reports) {
    if (report.commit !== plan.commit) problems.push(`shard ${report.shard} reports commit ${report.commit}, not ${plan.commit}`);
    for (const row of report.units) {
      const previous = seen.get(row.id);
      if (previous) problems.push(`${row.id} was reported by shard ${previous.shard} and shard ${report.shard}`);
      else seen.set(row.id, { ...row, shard: report.shard });
    }
  }
  for (const id of expected) {
    const row = seen.get(id);
    if (!row) problems.push(`${id} was neither run nor reused (no shard reported it)`);
    else if (row.status === 'no-tests') problems.push(`${id}: no test passed (every test was skipped or the file registered none): no evidence`);
    else if (!OK.has(row.status)) problems.push(`${id}: ${row.status}${row.reasons?.length ? ` (${row.reasons.join('; ')})` : ''}`);
    else if (row.status === 'reused' && !(row.reusedFrom?.digest && row.reusedFrom?.commit)) problems.push(`${id} claims reuse without naming the stored pass`);
    else if (row.divergence?.kind === 'outcome') problems.push(`${id}: ${row.divergence.message}`);
  }
  for (const id of seen.keys()) if (!expected.includes(id)) problems.push(`${id} was reported but is not a test unit at this commit`);
  return { problems, rows: expected.map(id => seen.get(id)).filter((row): row is ReportRow => Boolean(row)) };
}

export function outcomeText(row: ReportRow): string {
  if (row.status === 'reused') return `reused from ${short(row.reusedFrom?.commit)} (inputs ${short(row.reusedFrom?.digest)})`;
  const ran = row.status === 'passed' || row.status === 'ran' ? 'ran' : row.status;
  const seconds = row.seconds ? ` in ${row.seconds.toFixed(1)} s` : '';
  const cache = row.cache === 'stored' ? `, stored as ${short(row.digest)}` : row.cache ? `, ${row.cache}${row.reasons?.length ? `: ${row.reasons.join('; ')}` : ''}` : '';
  return `${ran}${seconds}${cache}${row.why ? ` (not reused: ${row.why})` : ''}`;
}

function markdown({ plan, rows, problems }: { plan: PlanFile; rows: ReportRow[]; problems: string[] }): string {
  const count = (status: string): number => rows.filter(row => row.status === status).length;
  const lines = [`## Node test check${plan.full ? ' (full run: cache ignored, divergences reported)' : ''}`, '',
    `Commit \`${short(plan.commit)}\`: ${rows.length} units; ${count('passed') + count('ran')} ran and passed, ${count('reused')} reused from identical inputs, ${count('no-tests')} with no passing test, ${rows.length - count('passed') - count('ran') - count('reused') - count('no-tests')} other.`,
    'A reused result counts as evidence only because every input it recorded is byte-identical now.', ''];
  const divergent = rows.filter(row => row.divergence);
  if (divergent.length) lines.push('### :warning: Cache divergences', '', ...divergent.map(row => `- **${row.id}** (${row.divergence?.kind}): ${row.divergence?.message}`), '');
  if (problems.length) lines.push('### :x: Problems', '', ...problems.map(problem => `- ${problem}`), '');
  lines.push('<details><summary>Every unit</summary>', '', '| Unit | Shard | Outcome |', '| --- | --- | --- |',
    ...rows.map(row => `| \`${row.id}\` | ${row.shard} | ${outcomeText(row).replaceAll('|', '\\|')} |`), '', '</details>', '');
  return lines.join('\n');
}

function main(argv: string[]): number {
  const args: { plan?: string; reports?: string; store?: string; entries: string[] } = { entries: [] };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index];
    const value = (): string => {
      const next = argv[++index];
      if (next === undefined) throw Error(`missing value for ${flag}`);
      return next;
    };
    if (argv[index] === '--plan') args.plan = value();
    else if (argv[index] === '--reports') args.reports = value();
    else if (argv[index] === '--store') args.store = value();
    else if (argv[index] === '--entries') args.entries.push(value());
    else throw Error(`unknown argument ${argv[index]}`);
  }
  if (!args.plan || !args.reports) throw Error('--plan and --reports are required');
  const plan = JSON.parse(readFileSync(args.plan, 'utf8')) as PlanFile;
  const reports = findFiles(args.reports, 'report.json').map(path => JSON.parse(readFileSync(path, 'utf8')) as ShardReport);
  const expected = allUnits(root, { serverParts: plan.serverParts }).map(unit => unit.id);
  const shardsSeen = new Set(reports.map(report => report.shard));
  const problems: string[] = [];
  for (let shard = 1; shard <= plan.shards; shard++) if (!shardsSeen.has(shard)) problems.push(`shard ${shard} left no report`);
  const verdict = verify({ expected, plan, reports });
  problems.push(...verdict.problems);
  for (const row of verdict.rows.filter(row => row.divergence)) {
    console.log(`::${row.divergence?.kind === 'outcome' ? 'error' : 'warning'} title=Test cache divergence::${row.id}: ${row.divergence?.message}`);
  }
  if (args.store) {
    const store = new ResultStore(resolve(args.store)).load();
    let added = 0;
    for (const dir of [args.reports, ...args.entries]) {
      if (!existsSync(dir)) continue;
      for (const entry of readdirSync(dir, { withFileTypes: true, recursive: true })) {
        const parent = parentPathOf(entry);
        if (!entry.isFile() || !/^[0-9a-f]{64}\.json$/.test(entry.name) || !parent.endsWith('entries')) continue;
        mkdirSync(store.entriesDir, { recursive: true });
        copyFileSync(join(parent, entry.name), join(store.entriesDir, entry.name));
        added += 1;
      }
    }
    store.load();
    if (added > 0) store.markUpdated();
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `merged=${added}\n`);
    const removed = store.prune();
    const durations: Record<string, number> = {};
    for (const report of reports) {
      for (const row of report.units) {
        if ((row.seconds ?? 0) > 0 && row.status !== 'reused') {
          durations[row.id] = Math.round((row.seconds ?? 0) * 10) / 10;
        }
      }
    }
    store.writeDurations(durations);
    console.log(`Store: ${added} new passes merged, ${removed} old entries pruned`);
  }
  const text = markdown({ plan, rows: verdict.rows, problems });
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, text);
  for (const row of verdict.rows) console.log(`${row.id}: ${outcomeText(row)}`);
  if (problems.length) {
    console.error(`\n${problems.length} problem(s):`);
    for (const problem of problems) console.error(`  ${problem}`);
    return 1;
  }
  console.log(`\nAll ${expected.length} units ran and passed or were reused from identical inputs.`);
  return 0;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) process.exitCode = main(process.argv.slice(2));
