// Chaos report assembly. The report is self-contained: seed, configuration,
// versions, the exact action log (replayable with --replay), invariant results,
// convergence timings, final snapshots and evidence paths.
import { execFileSync } from 'node:child_process';
import { INVARIANTS } from './invariants.ts';

export const REPORT_FORMAT = 'tendriller-chaos-report-v1';

/**
 * Soft latency budgets (p95, ms) reported for every run. They never change the run's
 * status: a chaos run's timings include injected faults and shared CPU. Stress runs
 * compare them across commits with bench:compare instead.
 */
export const LATENCY_BUDGETS = Object.freeze({ 'save.stored': 3_000, 'composer.usable': 3_000, 'native.command': 5_000, 'admission.approveToReady': 15_000, 'heal.converge': 30_000 } as const);

export interface SampleSummary {
  count: number;
  p50: number | null;
  p95: number | null;
  max: number;
  mean: number;
}

export interface HostRequestSummary {
  total: number;
  perMinute: number;
  injected: { failed: number; truncated: number };
  top: unknown[];
  faulted?: unknown[];
}

export interface ChaosReportEntry {
  name: string;
  params: Record<string, unknown>;
  status?: string;
  final?: boolean;
  [key: string]: unknown;
}

export interface ChaosOutcome {
  violations: Array<{ invariant: string; [key: string]: unknown }>;
  invariantChecks: Record<string, number>;
  entries: ChaosReportEntry[];
  convergence: Array<{ ok: boolean; ms: number; requests?: HostRequestSummary; [key: string]: unknown }>;
  samples?: Record<string, number[]>;
  resources?: unknown[];
  removals?: unknown[];
  notes: unknown[];
  recoveries?: unknown[];
  admissions?: unknown[];
  messages: { pageErrors: unknown[]; consoleErrorCount: number; [key: string]: unknown };
  snapshots: unknown;
}

export interface ChaosReport {
  format: typeof REPORT_FORMAT;
  status: 'passed' | 'failed';
  actions: ChaosReportEntry[];
  [key: string]: unknown;
}

const quantile = (sorted: number[], q: number): number | null =>
  sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))] : null;

/** Summaries of latency samples: { name: { count, p50, p95, max, mean } }. */
export function summarizeSamples(samples: Record<string, number[]> = {}): Record<string, SampleSummary> {
  return Object.fromEntries(Object.entries(samples).filter(([, list]) => list.length).sort(([a], [b]) => a.localeCompare(b)).map(([name, list]) => {
    const sorted = [...list].sort((a, b) => a - b);
    return [name, {
      count: sorted.length,
      p50: quantile(sorted, 0.5),
      p95: quantile(sorted, 0.95),
      max: sorted.at(-1)!,
      mean: Math.round(sorted.reduce((a, b) => a + b, 0) / sorted.length),
    }];
  }));
}

/** Latency samples as bench-format scenarios (one run per observation), so `npm run bench:compare` compares chaos and stress reports. */
export const samplesAsScenarios = (samples: Record<string, number[]> = {}) => Object.fromEntries(Object.entries(samples).map(([name, list]) =>
  [`chaos:${name}`, { runs: list.map(ms => ({ metrics: { ms } })) }]));

export function harnessIdentity(root: string) {
  const git = (args: string[]): string | null => { try { return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim(); } catch { return null; } };
  return { commit: git(['rev-parse', 'HEAD']), dirty: Boolean(git(['status', '--porcelain'])), node: process.version, platform: `${process.platform}-${process.arch}` };
}

export function buildReport({
  seed,
  config,
  golden,
  harness,
  browserVersion,
  started,
  finished,
  outcome,
  limits = [],
  evidence = {},
}: {
  seed: number;
  config: unknown;
  golden: { core: unknown; chronolog: unknown; composition: unknown };
  harness: unknown;
  browserVersion: unknown;
  started: number;
  finished: number;
  outcome: ChaosOutcome;
  limits?: unknown[];
  evidence?: Record<string, unknown>;
}): ChaosReport {
  const results = Object.fromEntries(Object.entries(INVARIANTS).map(([name, description]) => {
    const violations = outcome.violations.filter(item => item.invariant === name);
    return [name, {
      description,
      checks: outcome.invariantChecks[name] ?? 0,
      violations: violations.length,
      status: violations.length ? 'failed' : (outcome.invariantChecks[name] ? 'passed' : 'not-checked'),
    }];
  }));
  const actionCounts: Record<string, { ok: number; skipped: number; error: number }> = {};
  for (const entry of outcome.entries) {
    const counts = actionCounts[entry.name] ??= { ok: 0, skipped: 0, error: 0 };
    counts[entry.status === 'ok' ? 'ok' : entry.status === 'error' ? 'error' : 'skipped']++;
  }
  const timings = outcome.convergence.filter(item => item.ok).map(item => item.ms);
  const metrics = summarizeSamples(outcome.samples);
  const budgets = Object.entries(LATENCY_BUDGETS).filter(([name]) => metrics[name]).map(([name, p95Budget]) =>
    ({ metric: name, p95Budget, p95: metrics[name].p95, withinBudget: (metrics[name].p95 ?? Infinity) <= p95Budget }));
  const requests = outcome.convergence.map(item => item.requests).filter((r): r is HostRequestSummary => Boolean(r));
  return {
    format: REPORT_FORMAT,
    status: outcome.violations.length ? 'failed' : 'passed',
    seed,
    config,
    startedAt: new Date(started).toISOString(),
    finishedAt: new Date(finished).toISOString(),
    durationMs: finished - started,
    versions: { harness, core: golden.core, chronolog: golden.chronolog, composition: golden.composition, browser: browserVersion },
    limits,
    summary: {
      actions: outcome.entries.length,
      actionErrors: outcome.entries.filter(entry => entry.status === 'error').length,
      violations: outcome.violations.length,
      heals: outcome.convergence.length,
      convergeMs: timings.length ? { min: Math.min(...timings), max: Math.max(...timings), mean: Math.round(timings.reduce((a, b) => a + b, 0) / timings.length) } : null,
      pageErrors: outcome.messages.pageErrors.length,
      consoleErrors: outcome.messages.consoleErrorCount,
      notes: outcome.notes.length,
    },
    invariants: results,
    violations: outcome.violations,
    // Performance under chaos: latency summaries, soft budgets, host request volume and agent memory per heal.
    metrics,
    budgets,
    host: {
      requests: requests.reduce((total, item) => total + item.total, 0),
      injected: requests.reduce((total, item) => ({ failed: total.failed + item.injected.failed, truncated: total.truncated + item.injected.truncated }), { failed: 0, truncated: 0 }),
      perHeal: requests.map(({ total, perMinute, injected, top, faulted = [] }) => ({ total, perMinute, injected, top: top.slice(0, 5), faulted })),
    },
    resources: outcome.resources ?? [],
    removals: outcome.removals ?? [],
    scenarios: samplesAsScenarios(outcome.samples),
    convergence: outcome.convergence,
    actionCounts,
    actions: outcome.entries,
    notes: outcome.notes,
    // No "selected history changed" notice exists; these are excluded
    // selected operations or not-current live views seen in tabs (empty = none observed).
    recoveries: outcome.recoveries ?? [],
    // Automatic browser admissions (by an online member, or by the reopened harness owner profile).
    admissions: outcome.admissions ?? [],
    messages: outcome.messages,
    snapshots: outcome.snapshots,
    evidence,
  };
}

/** The replayable entries of a report (the runner re-adds the final heal). */
export function replayEntries(report: ChaosReport | null | undefined): Array<{ name: string; params: Record<string, unknown> }> {
  if (report?.format !== REPORT_FORMAT) throw Error('Not a chaos report (format mismatch).');
  return report.actions.filter(entry => !entry.final).map(({ name, params }) => ({ name, params }));
}
