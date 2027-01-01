// Performance gate: compares a bench result (`npm run bench`) with committed budgets.
//
//   node scripts/bench/gate.ts --result <bench.json> [--budgets scripts/bench/budgets.json] [--enforce-times]
//   node scripts/bench/gate.ts --result <baseline.json> --write-budgets [--budgets <out>]
//
// Two kinds of budget per load scenario (cold, warm, fresh-large):
// - Counters: Chronolog's boot work counters (`worker:perf-counters`: QuickJS calls and bridges,
//   SQLite, CBOR, hashing; reducer counters keyed by mode and export, not module hash: `counterKey`).
//   Call counts are deterministic for a workload, so their ceilings hold
//   on any machine and are always enforced. A counter the baseline never saw has a small fixed
//   allowance: a new hot path (70,835 view-bridge calls once slipped to production) fails at once.
// - Times: medians of the user-facing metrics (tendrilReady, dataRendered). They depend on the
//   machine, so they are reported, and fail the gate only with --enforce-times (once the budgets
//   were written on the runner that enforces them).
// The large-page scenarios (large, large-warm, large-phone, large-phone-warm; `--scenarios large`)
// are heavy, so their budgets are `optional` (written only from a result that has them; a result
// without them fails the gate, as every skipped scenario does) and
// pinned to the fixture they were measured on (`fixture`: result.options.large; another fixture
// fails, its counters are not comparable). Their time budgets are tighter: the baseline median
// +20%, but at least the median + 1,000 ms (a floor, so short metrics such as a warm reopen do not
// fail on scheduling noise). Add or refresh only them, keeping every other budget:
//   node scripts/bench/gate.ts --result <large-baseline.json> --write-budgets --scenarios large,large-warm,large-phone,large-phone-warm
// Exit 1 when an enforced budget is exceeded or a scenario is missing; the report goes to stdout.
// Desktop results (`node scripts/bench/desktop-os.ts`) are gated against `budgets.desktop`: no
// failed step and host requests per step always; desktop times only with --enforce-times.
// Peer mesh results (`node scripts/bench/mesh.ts`, format tendriller-bench-mesh-v1) are gated
// against `budgets.mesh` per member count: link shortfalls, missed deliveries, host requests per
// write and per member-minute, sockets per member and the modelled USD per page-month are
// enforced; formation, write, signal and presence times only with --enforce-times.
// Every result is also checked by the finality-wait guard (finality-guard.ts, `finalityWaits`):
// a new `.finalized(` call in shipped code fails. Every page result is checked for the size of the
// kit's main file (kit-main.ts, `kitMain`).
// Pinned counters (`pinnedCounters.<scenario>`) are ceilings a baseline never rewrites: what an open
// may do at all, not what it did last time (a warm open of an unchanged page runs no reducer; a
// fresh device folds and checks only the facts after the page's checkpoint). An absent counter is 0.
// Checkpoint publication cost (`checkpoints.<page>`, from the bench's `checkpoints`): publications
// per seeded page, requests and bytes uploaded per publication, so a cadence that publishes too
// eagerly or a bundle that grows shows up as cost. Both are always enforced and kept on rewrite.
// Pinned counts (`pinnedCounts.<scenario>.<metric>`) are likewise decisions, on a load metric's
// middle run: solo-join's page-log requests until a lone new device can author
// (`logRequestsUntilWritable`), and the pulls it waited for (`pullsUntilOpened`). The look at the log
// that follows an opening falls before its end in a single run now and then. A scenario budget written by hand before its first baseline has no
// `counters`: it is gated on its pinned counts and times until a baseline adds them.
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { checkFinality } from './finality-guard.ts';
import type { FinalityBudgets } from './finality-guard.ts';
import { checkKitMain } from './kit-main.ts';

/** One line of the gate's report. */
export interface GateCheckRow {
  scenario: string;
  kind: string;
  metric: string;
  value: unknown;
  budget: unknown;
  ok: boolean;
  enforced: boolean;
  reported?: boolean;
  pinned?: boolean;
  worst?: number | null;
}

interface CounterStat {
  n?: number;
  max: number;
  median?: number;
  [key: string]: number | undefined;
}

interface ScenarioBudget {
  optional?: boolean;
  fixture?: Record<string, unknown>;
  timeRule?: { factor: number; floorMs: number };
  times: Record<string, number>;
  memory?: Record<string, number>;
  hostRoutes?: Record<string, number>;
  counters?: Record<string, number>;
}

interface BudgetsDoc extends FinalityBudgets {
  format?: string;
  newCounterAllowance?: number;
  scenarios: Record<string, ScenarioBudget>;
  pinnedCounters?: Record<string, Record<string, number>>;
  pinnedCounts?: Record<string, Record<string, number>>;
  checkpoints?: Record<string, Record<string, number | [number, number]>>;
  kitMain?: { files: number; bytes: number };
  pageSizes?: Record<string, unknown>;
  mesh?: {
    measuredOn?: unknown;
    sizes?: Record<string, { counts?: Record<string, number>; times?: Record<string, number> }>;
  };
  desktop?: {
    measuredOn?: unknown;
    counts?: Record<string, number>;
    times?: Record<string, number>;
  };
}

interface BenchScenarioEntry {
  error?: unknown;
  summary?: Record<string, CounterStat>;
  counters?: Record<string, CounterStat>;
  runs?: Array<{ timedOut?: boolean; hostRoutes?: Array<{ endpoint: string; count: number }> }>;
}

interface BenchResult {
  format?: string;
  error?: unknown;
  failures?: string[];
  environment?: { measuredRoot?: string; build?: { source?: string | null }; loadAverageAtStart?: unknown };
  options?: { large?: Record<string, unknown>; noLinks?: boolean; sizes?: number[] };
  scenarios?: Record<string, BenchScenarioEntry>;
  checkpoints?: Record<string, { status?: readonly { tip?: number; checkpointed?: number }[]; [metric: string]: unknown }>;
  sizes?: Record<string, MeshSizeEntry>;
  summary?: Record<string, Record<string, { median?: number }>>;
  runs?: Array<{ samples: Array<{ error?: unknown }> }>;
}

interface MeshSizeEntry {
  formation?: { membersShort?: number; allExpectedLinksMs?: number };
  join?: { firstLinkMs?: { median?: number } };
  write?: { missed?: number; hostRequestsPerWrite?: number; remoteMs?: { p90?: number } };
  writeLinksOnly?: { missed?: number; remoteMs?: { p90?: number } };
  signal?: { missed?: number; ms?: { median?: number } };
  presence?: { missed?: number; ms?: { median?: number } };
  idle?: { requestsPerMemberMinute?: number; socketsPerMember?: number; usdPerPageMonth?: number };
  active?: { requestsPerMemberMinute?: number; usdPerPageMonth?: number };
}

// cold-agent: a fresh device whose only online member is the agent program (no owner browser as a
// peer). A staging regression once left such devices waiting ~16 s for admission and without data
// while every scenario with a browser peer online stayed fast.
// solo-join: a fresh device with nobody online (no owner browser, no agent) admits itself and
// authors; its time to author is budgeted (warned), its page-log requests until then pinned.
export const SCENARIOS = ['cold', 'warm', 'fresh-large', 'cold-agent', 'solo-join'];
export const LARGE_SCENARIOS = ['large', 'large-warm', 'large-phone', 'large-phone-warm'];
export const TIME_METRICS = ['tendrilReady', 'dataRendered', 'usable'];
/**
 * Memory budgeted (the worst run): the page's JS heap, and what the bench process retains after a
 * full collection: the packed host, Miniflare and the HTTP/2 front (Playwright's browser server
 * runs in its own process, and the owner's profile records no requests, so no browser request
 * body is kept there; scripts/bench/browser.ts `launchBrowser`). Its RSS is the allocator's high-water mark (freed buffers stay mapped), which
 * follows the bytes its HTTP/2 front carried rather than what it holds, so it is only reported
 * (`HOST_REPORTED_METRICS`), with those bytes.
 */
export const MEMORY_METRICS = ['jsHeapUsedMiB', 'hostHeapUsedAfterGcMiB', 'hostArrayBuffersAfterGcMiB'];
export const HOST_REPORTED_METRICS = ['hostRssMiB', 'hostFrontToHostMiB', 'hostFrontFromHostMiB'];
/** Chronolog's count of a device's own writes refused for good, by code: always budget 0 (`check`, `budgets.checkpoints`). */
export const OWN_WRITE_REFUSED = 'session.ownWrite.refused:';
/** Time metrics of a scenario: a large page's cold visit also budgets history and its background replay. */
export const timeMetricsOf = (name: string): string[] =>
  name === 'solo-join' ? ['canAuthor'] : ['large', 'large-phone'].includes(name) ? [...TIME_METRICS, 'historyCurrent'] : TIME_METRICS;
const TIME_FACTOR = 2.0;
const COUNTER_FACTOR = 1.35;
const COUNTER_SLACK = 15;
const NEW_COUNTER_ALLOWANCE = 50;
const MEMORY_FACTOR = 1.5;
const MEMORY_FLOOR_MIB = 32;
export const LARGE_TIME = Object.freeze({ factor: 1.2, floorMs: 1000 });
const largeTimeBudget = (median: number): number => Math.round(Math.max(median * LARGE_TIME.factor, median + LARGE_TIME.floorMs));
const memoryBudget = (maxMiB: number): number => Math.ceil(Math.max(maxMiB * MEMORY_FACTOR, maxMiB + MEMORY_FLOOR_MIB));
// Totals and byte counts are timings or sizes, not call counts (a per-kind byte count is named
// `<name>.bytes:<kind>`, as Chronolog's `signal.bytes:<topic>`).
const isCount = (name: string): boolean => !name.endsWith('.ms') && !/\.bytes(?::|$)/u.test(name);

/**
 * Reducer counters are named `reducer.<mode>.<module hash prefix>:<export>.<metric>`. The hash
 * changes with every edit of a standard module, so budgets key them by mode and export alone
 * (`reducer.metered.attestedAdmission.fuel`). Exports of different modules that share a name
 * (`default`) add up under one key.
 */
export const counterKey = (name: string): string => name.replace(/^(reducer\.[a-z]+\.)[0-9a-f]{8}:/u, '$1');

// Checked messages of other devices (presence, connection setup): how many arrive before a page is
// usable is a matter of timing, so they have their own ceiling and are no part of the total
const VERIFY = 'mldsa65.verify';
const LIVE_VERIFY = VERIFY + ':chronolog/log-signal/v1';
// These counts follow from when messages and entries of others arrive, so one run says little about them.
// A device that joins while its first look at the log is still on the way takes the same entries twice, about
// one opening in fifteen: each is named once more (`noticeTag`)
const BY_ARRIVAL = new Set([LIVE_VERIFY, 'cbor.encode', 'cbor.decode', 'noticeTag']);
// On the phone-sized large page these follow arrival so closely that no middle run is steady: reported, not budgeted
const NOT_BUDGETED: Record<string, readonly string[]> = { 'large-phone': ['cbor.encode', 'cbor.decode'] };
// Every time mark of the log a device is handed is hashed, also one it holds. The service adds marks while a
// page is written to, so the count is the page's age; the marks a device checks (`…verify:chronolog/anchor/v1`) keep their limit
const BY_AGE = new Set(['anchor.statement.hashed']);
const onlyReported = (scenario: string, metric: string): boolean =>
  BY_AGE.has(metric) || Boolean(NOT_BUDGETED[scenario]?.includes(metric));

const sum = (known: CounterStat, value: CounterStat): CounterStat =>
  Object.fromEntries(
    Object.entries(value).map(([field, number]) => [
      field,
      field === 'n' ? Math.max(known.n ?? 0, number ?? 0) : (known[field] ?? 0) + (number ?? 0),
    ]),
  ) as CounterStat;

/** `counters` ({ name: { max, median, ... } }) keyed by `counterKey`; colliding entries add up.
 * The signature checks' total is that of the page's own work: every kind but live messages. */
export function byCounterKey(counters: Record<string, CounterStat> = {}): Record<string, CounterStat> {
  const out: Record<string, CounterStat> = {};
  for (const [name, value] of Object.entries(counters)) {
    const key = counterKey(name);
    const known = out[key];
    out[key] = known === undefined ? { ...value } : sum(known, value);
  }
  if (out[LIVE_VERIFY]) {
    const own = Object.keys(out).filter((key) => key.startsWith(VERIFY + ':') && key !== LIVE_VERIFY && isCount(key));
    out[VERIFY] = own.map((key) => out[key]).reduce(sum, { max: 0 });
  }
  return out;
}

/**
 * Budgets from a baseline result: counters at 1.35x the worst run (+ 15 slack), memory at
 * max(1.5x max, max + 32 MiB), times at 2.0x p90 (large-page scenarios: max(median x 1.2,
 * median + 1,000 ms)). `scenarios` limits which are written.
 */
export function budgetsFrom(result: BenchResult, { scenarios: names }: { scenarios?: string[] } = {}): BudgetsDoc {
  const scenarios: Record<string, ScenarioBudget> = {};
  for (const name of names ?? [...SCENARIOS, ...LARGE_SCENARIOS.filter((n) => result.scenarios?.[n]?.summary)]) {
    const scenario = result.scenarios?.[name];
    if (!scenario?.summary) throw Error(`baseline has no ${name} scenario`);
    const large = LARGE_SCENARIOS.includes(name);
    if (large && !result.options?.large) throw Error(`baseline ${name} has no options.large fixture`);
    const memory = Object.fromEntries(
      MEMORY_METRICS.filter((key) => Number.isFinite(scenario.summary![key]?.max)).map((key) => [
        key,
        memoryBudget(scenario.summary![key].max),
      ]),
    );
    scenarios[name] = {
      ...(large ? { optional: true, fixture: result.options!.large, timeRule: { ...LARGE_TIME } } : {}),
      times: Object.fromEntries(
        timeMetricsOf(name)
          .filter((key) => typeof scenario.summary![key]?.median === 'number' && Number.isFinite(scenario.summary![key].median))
          .map((key) => [
            key,
            large ? largeTimeBudget(scenario.summary![key].median!) : Math.round((scenario.summary![key].p90 ?? 0) * TIME_FACTOR),
          ]),
      ),
      ...(Object.keys(memory).length ? { memory } : {}),
      counters: Object.fromEntries(
        Object.entries(byCounterKey(scenario.counters))
          .filter(([key]) => isCount(key) && !onlyReported(name, key))
          .map(([key, value]) => [key, Math.ceil(value.max * COUNTER_FACTOR + COUNTER_SLACK)]),
      ),
    };
  }
  return { format: 'tendriller-perf-budgets/v1', newCounterAllowance: NEW_COUNTER_ALLOWANCE, scenarios };
}

const FACT_VERIFY = /^mldsa65\.verify:chronolog\/(?:fact|enc-fact-outer)\//u;
/**
 * The large page's facts its last checkpoint does not cover. How many there are depends on when the owner
 * published last (at most `publishEvery`), and a device may check each of them once, also when it reopens
 * the page before it did.
 */
const afterCheckpoint = (result: BenchResult): number =>
  (result.checkpoints?.bulk?.status ?? []).reduce((acc, { tip = 0, checkpointed = 0 }) => acc + Math.max(0, tip - checkpointed), 0);

/** Every budget check for `result`: { scenario, kind, metric, value, budget, ok, enforced }. */
export function check(result: BenchResult, budgets: BudgetsDoc, { enforceTimes = false }: { enforceTimes?: boolean } = {}): GateCheckRow[] {
  const failures = new Set([
    ...(result.failures ?? []),
    ...Object.entries(result.scenarios ?? {})
      .filter(([, scenario]) => scenario.error || scenario.runs?.some((run) => run.timedOut))
      .map(([name]) => name),
  ]);
  const rows: GateCheckRow[] = [...failures].map((name) => ({
    scenario: name, kind: 'scenario', metric: 'completed', value: false, budget: true, ok: false, enforced: true,
  }));
  for (const [name, budget] of Object.entries(budgets.scenarios)) {
    const scenario = result.scenarios?.[name];
    // A budgeted scenario that did not run gives no evidence: it fails (`optional` only marks the
    // heavy large-page scenarios, which run with `--scenarios large` and their fixture)
    if (!scenario?.summary && budget.optional) {
      rows.push({ scenario: name, kind: 'scenario', metric: 'skipped', value: null, budget: null, ok: false, enforced: true });
      continue;
    }
    if (!scenario?.summary) {
      rows.push({ scenario: name, kind: 'scenario', metric: 'present', value: null, budget: null, ok: false, enforced: true });
      continue;
    }
    if (budget.fixture) {
      // Counters of another page shape are not comparable.
      const same = sameFixture(budget.fixture, result.options?.large);
      rows.push({ scenario: name, kind: 'fixture', metric: 'options.large', value: same ? 'same' : 'different', budget: 'same', ok: same, enforced: true });
      if (!same) continue;
    }
    for (const [metric, limit] of Object.entries(budget.times)) {
      const value = scenario.summary[metric]?.median ?? null;
      rows.push({ scenario: name, kind: 'time', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: enforceTimes });
    }
    for (const [metric, limit] of Object.entries(budget.memory ?? {})) {
      const value = scenario.summary[metric]?.max ?? null;
      rows.push({ scenario: name, kind: 'memory', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: true });
    }
    for (const metric of HOST_REPORTED_METRICS) {
      if (!(metric in (budget.memory ?? {})) && Number.isFinite(scenario.summary[metric]?.max)) {
        rows.push({ scenario: name, kind: 'host', metric, value: scenario.summary[metric].max, budget: null, ok: true, enforced: false, reported: true });
      }
    }
    for (const [endpoint, limit] of Object.entries(budget.hostRoutes ?? {})) {
      const counts = (scenario.runs ?? []).map((run) => (run.hostRoutes ?? []).find((r) => r.endpoint === endpoint)?.count ?? 0);
      const value = counts.length ? Math.max(...counts) : 0;
      rows.push({ scenario: name, kind: 'route', metric: endpoint, value, budget: limit, ok: value <= limit, enforced: true });
    }
    for (const [metric, limit] of Object.entries(budgets.pinnedCounts?.[name] ?? {})) {
      if (metric.startsWith('//')) continue;
      const { median: value = null, max: worst = value } = scenario.summary[metric] ?? {};
      rows.push({ scenario: name, kind: 'count', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: true, pinned: true, worst });
    }
    // Not baselined yet (a hand-written budget): no counters to compare
    if (budget.counters === undefined) continue;
    const seen = byCounterKey(scenario.counters);
    if (!Object.keys(seen).length) {
      rows.push({ scenario: name, kind: 'counter', metric: 'worker:perf-counters', value: null, budget: null, ok: false, enforced: true });
    }
    const pinned = budgets.pinnedCounters?.[name] ?? {};
    for (const [metric, value] of Object.entries(seen)) {
      if (!isCount(metric) || metric in pinned) continue;
      if (onlyReported(name, metric)) {
        rows.push({ scenario: name, kind: 'counter', metric, value: value.median ?? value.max, budget: null, ok: true, enforced: false, reported: true });
        continue;
      }
      // A write of the device's own that its signers refused for good: none, whatever a baseline saw
      if (metric.startsWith(OWN_WRITE_REFUSED)) {
        rows.push({ scenario: name, kind: 'counter', metric, value: value.max, budget: 0, ok: value.max === 0, enforced: true, pinned: true });
        continue;
      }
      const limit = budget.counters[metric] ?? budgets.newCounterAllowance ?? NEW_COUNTER_ALLOWANCE;
      if (BY_ARRIVAL.has(metric)) {
        // The middle run is steady; a scenario with a single run has none, so there the count is only reported
        const several = (value.n ?? 1) > 1;
        const count = several ? (value.median ?? value.max) : value.max;
        rows.push({
          scenario: name, kind: 'counter', metric, value: count, budget: several ? limit : null, ok: !several || count <= limit, enforced: several, ...(several ? {} : { reported: true }),
        });
        continue;
      }
      rows.push({ scenario: name, kind: 'counter', metric, value: value.max, budget: limit, ok: value.max <= limit, enforced: true });
    }
    for (const [metric, limit] of Object.entries(pinned)) {
      if (metric.startsWith('//')) continue;
      const value = seen[metric]?.max ?? 0;
      const budgetVal = limit + (name.startsWith('large') && FACT_VERIFY.test(metric) ? afterCheckpoint(result) : 0);
      rows.push({ scenario: name, kind: 'counter', metric, value, budget: budgetVal, ok: value <= budgetVal, enforced: true, pinned: true });
    }
  }
  rows.push(...checkCheckpointCost(result, budgets));
  return rows;
}

/**
 * Rows for the checkpoint publication cost (`result.checkpoints`, written once the seeded pages
 * settled) against `budgets.checkpoints`: a result with fresh-large must carry the small and large
 * pages', one with the large-page scenarios the bulk page's.
 */
export function checkCheckpointCost(result: BenchResult, budgets: BudgetsDoc): GateCheckRow[] {
  const rows: GateCheckRow[] = [];
  for (const [page, limits] of Object.entries(budgets.checkpoints ?? {})) {
    if (page.startsWith('//') || !result.scenarios?.[page === 'bulk' ? 'large' : 'fresh-large']) continue;
    const measured = result.checkpoints?.[page];
    if (!measured) {
      rows.push({ scenario: `checkpoints-${page}`, kind: 'checkpoint', metric: 'present', value: null, budget: null, ok: false, enforced: true });
      continue;
    }
    for (const [metric, limit] of Object.entries(limits)) {
      const value = (measured[metric] as number | undefined) ?? null;
      // A publication count is a floor and a ceiling: none means new devices replay the page
      const ok = value !== null && (Array.isArray(limit) ? value >= limit[0] && value <= limit[1] : value <= limit);
      rows.push({ scenario: `checkpoints-${page}`, kind: 'checkpoint', metric, value, budget: Array.isArray(limit) ? limit.join('..') : limit, ok, enforced: true });
    }
  }
  return rows;
}

/** The gated numbers of one member count of a mesh result: `counts` (always enforced) and `times`. */
export function meshMetrics(entry: MeshSizeEntry): { counts: Record<string, number>; times: Record<string, number> } {
  const counts: Record<string, number | undefined> = {
    'formation.membersShort': entry.formation?.membersShort,
    'write.missed': entry.write?.missed,
    'signal.missed': entry.signal?.missed,
    'presence.missed': entry.presence?.missed,
    'write.hostRequestsPerWrite': entry.write?.hostRequestsPerWrite,
    'writeLinksOnly.missed': entry.writeLinksOnly?.missed,
    'idle.requestsPerMemberMinute': entry.idle?.requestsPerMemberMinute,
    'idle.socketsPerMember': entry.idle?.socketsPerMember,
    'idle.usdPerPageMonth': entry.idle?.usdPerPageMonth,
    'active.requestsPerMemberMinute': entry.active?.requestsPerMemberMinute,
    'active.usdPerPageMonth': entry.active?.usdPerPageMonth,
  };
  const times: Record<string, number | undefined> = {
    'formation.allExpectedLinksMs': entry.formation?.allExpectedLinksMs,
    'join.firstLinkMs.median': entry.join?.firstLinkMs?.median,
    'write.remoteMs.p90': entry.write?.remoteMs?.p90,
    'writeLinksOnly.remoteMs.p90': entry.writeLinksOnly?.remoteMs?.p90,
    'signal.ms.median': entry.signal?.ms?.median,
    'presence.ms.median': entry.presence?.ms?.median,
  };
  const known = (values: Record<string, number | undefined>): Record<string, number> =>
    Object.fromEntries(Object.entries(values).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])));
  return { counts: known(counts), times: known(times) };
}

/** Mesh budgets from a baseline mesh result: rates and costs at 1.5x (+ a small floor), misses and shortfalls at 0, times at 2x. */
export function meshBudgetsFrom(result: BenchResult) {
  const sizes: Record<string, { counts: Record<string, number>; times: Record<string, number> }> = {};
  for (const [size, entry] of Object.entries(result.sizes ?? {})) {
    const { counts, times } = meshMetrics(entry);
    sizes[size] = {
      counts: Object.fromEntries(
        Object.entries(counts).map(([key, value]) => [
          key,
          /missed|membersShort/.test(key)
            ? 0
            : /usd/.test(key)
              ? Math.round(Math.max(value * 1.5, value + 0.01) * 1e4) / 1e4
              : Math.round(Math.max(value * 1.5, value + 1) * 100) / 100,
        ]),
      ),
      times: Object.fromEntries(Object.entries(times).map(([key, value]) => [key, Math.round(Math.max(value * 2, value + 1000))])),
    };
  }
  return {
    measuredOn: {
      gitHead: result.environment?.build?.source ?? null,
      noLinks: result.options?.noLinks ?? false,
      loadAverageAtStart: result.environment?.loadAverageAtStart,
    },
    sizes,
  };
}

/** Rows for a mesh result against `budgets.mesh`. */
export function checkMesh(result: BenchResult, budgets: BudgetsDoc, { enforceTimes = false }: { enforceTimes?: boolean } = {}): GateCheckRow[] {
  const rows: GateCheckRow[] = [];
  if (result.error) rows.push({ scenario: 'mesh', kind: 'scenario', metric: 'completed', value: false, budget: true, ok: false, enforced: true });
  for (const [size, budget] of Object.entries(budgets.mesh?.sizes ?? {})) {
    const entry = result.sizes?.[size];
    if (!entry) {
      const requested = Boolean(result.options?.sizes?.includes(Number(size)));
      rows.push({
        scenario: `mesh-${size}`, kind: 'scenario', metric: 'present', value: null, budget: null,
        ok: !result.options?.sizes || !requested, enforced: requested,
      });
      continue;
    }
    const { counts, times } = meshMetrics(entry);
    for (const [metric, limit] of Object.entries(budget.counts ?? {})) {
      const value = counts[metric] ?? null;
      rows.push({ scenario: `mesh-${size}`, kind: 'count', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: true });
    }
    for (const [metric, limit] of Object.entries(budget.times ?? {})) {
      const value = times[metric] ?? null;
      rows.push({ scenario: `mesh-${size}`, kind: 'time', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: enforceTimes });
    }
  }
  return rows;
}

/** The gated numbers of a desktop result (`desktop-os.ts`): `counts` (always enforced) and `times`. */
export function desktopMetrics(result: BenchResult): { counts: Record<string, number>; times: Record<string, number> } {
  const summary = result.summary ?? {};
  const median = (sample: string, key: string): number | undefined => summary[sample]?.[key]?.median;
  const counts: Record<string, number | undefined> = {
    failedSamples: (result.runs ?? []).reduce((n, run) => n + run.samples.filter((sample) => sample.error).length, 0),
    'local echo.hostRequests': median('local echo', 'hostRequests'),
    'shared echo.hostRequests': median('shared echo', 'hostRequests'),
    'shared shell window.hostRequests': median('shared shell window', 'hostRequests'),
    'shared app window.hostRequests': median('shared app window', 'hostRequests'),
    'warm reload.hostRequests': median('warm reload', 'hostRequests'),
    'cold load.cls': median('cold load', 'cls'),
    'warm reload.cls': median('warm reload', 'cls'),
  };
  const times: Record<string, number | undefined> = {
    'cold load.desktop.interactive': median('cold load', 'desktop.interactive'),
    'cold load.desktop.session-ready': median('cold load', 'desktop.session-ready'),
    'sign in to shared.canWrite': median('sign in to shared', 'canWrite'),
    'time to first keystroke.roundTripMs': median('time to first keystroke', 'roundTripMs'),
    'command palette.ms': median('command palette', 'ms'),
    'files app.ms': median('files app', 'ms'),
    'split drag smoothness.frameP95Ms': median('split drag smoothness', 'frameP95Ms'),
    'local echo.roundTripMs': median('local echo', 'roundTripMs'),
    'shared echo.roundTripMs': median('shared echo', 'roundTripMs'),
    'shared app window.ms': median('shared app window', 'ms'),
    'shared echo seen by peer.visibleMs': median('shared echo seen by peer', 'visibleMs'),
    'warm reload.desktop.session-ready': median('warm reload', 'desktop.session-ready'),
  };
  const known = (values: Record<string, number | undefined>): Record<string, number> =>
    Object.fromEntries(Object.entries(values).filter((entry): entry is [string, number] => typeof entry[1] === 'number' && Number.isFinite(entry[1])));
  return { counts: known(counts), times: known(times) };
}

/** Desktop budgets from a baseline: no failed step, host requests at 1.5x (+2), times at 2x (+1 s). */
export function desktopBudgetsFrom(result: BenchResult) {
  const { counts, times } = desktopMetrics(result);
  return {
    measuredOn: { gitHead: result.environment?.build?.source ?? null, loadAverageAtStart: result.environment?.loadAverageAtStart },
    counts: Object.fromEntries(
      Object.entries(counts).map(([key, value]) => [key, key === 'failedSamples' ? 0 : Math.round(Math.max(value * 1.5, value + 2))]),
    ),
    times: Object.fromEntries(Object.entries(times).map(([key, value]) => [key, Math.round(Math.max(value * 2, value + 1000))])),
  };
}

/** Rows for a desktop result against `budgets.desktop`. */
export function checkDesktop(result: BenchResult, budgets: BudgetsDoc, { enforceTimes = false }: { enforceTimes?: boolean } = {}): GateCheckRow[] {
  const rows: GateCheckRow[] = [];
  if (result.error) rows.push({ scenario: 'desktop', kind: 'scenario', metric: 'completed', value: false, budget: true, ok: false, enforced: true });
  const { counts, times } = desktopMetrics(result);
  for (const [metric, limit] of Object.entries(budgets.desktop?.counts ?? {})) {
    const value = counts[metric] ?? null;
    rows.push({ scenario: 'desktop', kind: 'count', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: true });
  }
  for (const [metric, limit] of Object.entries(budgets.desktop?.times ?? {})) {
    const value = times[metric] ?? null;
    rows.push({ scenario: 'desktop', kind: 'time', metric, value, budget: limit, ok: value !== null && value <= limit, enforced: enforceTimes });
  }
  return rows;
}

/** Whether two large-page fixtures seed the same page (the number of measured runs may differ). */
export function sameFixture(a: Record<string, unknown> | undefined, b: Record<string, unknown> | undefined): boolean {
  if (!a || !b) return false;
  const shape = ({ runs: _runs, ...rest }: Record<string, unknown>): string =>
    JSON.stringify(Object.keys(rest).sort().map((key) => [key, rest[key]]));
  return shape(a) === shape(b);
}

/** `budgets` with the scenarios of `fresh` added or replaced; every other budget is kept. */
export function mergeBudgets(budgets: BudgetsDoc, fresh: BudgetsDoc): BudgetsDoc {
  return { ...fresh, ...budgets, scenarios: { ...budgets?.scenarios, ...fresh.scenarios } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { values } = parseArgs({
    options: {
      result: { type: 'string' },
      budgets: { type: 'string', default: new URL('./budgets.json', import.meta.url).pathname },
      'write-budgets': { type: 'boolean', default: false },
      'enforce-times': { type: 'boolean', default: false },
      scenarios: { type: 'string' },
    },
  });
  if (!values.result) throw Error('--result <bench.json> is required');
  const result = JSON.parse(readFileSync(values.result, 'utf8')) as BenchResult;
  const mesh = result.format === 'tendriller-bench-mesh-v1';
  const desktop = result.format === 'tendriller-bench-desktop-os-v1';
  if ((mesh || desktop) && values['write-budgets']) {
    const budgets = existsSync(values.budgets) ? (JSON.parse(readFileSync(values.budgets, 'utf8')) as Record<string, unknown>) : {};
    const added = mesh ? { mesh: meshBudgetsFrom(result) } : { desktop: desktopBudgetsFrom(result) };
    writeFileSync(values.budgets, JSON.stringify({ ...budgets, ...added }, null, 2) + '\n');
    console.log(`perf gate: wrote ${Object.keys(added)[0]} budgets to ${values.budgets}`);
  } else if (values['write-budgets']) {
    // --scenarios: add or refresh only these, keeping the file's other budgets.
    const only = values.scenarios?.split(',').map((name) => name.trim()).filter(Boolean);
    const fresh = budgetsFrom(result, only ? { scenarios: only } : {});
    const kept = existsSync(values.budgets) ? (JSON.parse(readFileSync(values.budgets, 'utf8')) as BudgetsDoc) : null;
    // Pinned counters and counts and checkpoint cost budgets are decisions, not measurements: a rewrite keeps them
    const written =
      only && kept
        ? mergeBudgets(kept, fresh)
        : {
            ...fresh,
            ...(kept?.pinnedCounters ? { pinnedCounters: kept.pinnedCounters } : {}),
            ...(kept?.pinnedCounts ? { pinnedCounts: kept.pinnedCounts } : {}),
            ...(kept?.checkpoints ? { checkpoints: kept.checkpoints } : {}),
            ...(kept?.kitMain ? { kitMain: kept.kitMain } : {}),
            ...(kept?.pageSizes ? { pageSizes: kept.pageSizes } : {}),
          };
    writeFileSync(values.budgets, JSON.stringify(written, null, 2) + '\n');
    console.log(`perf gate: wrote budgets to ${values.budgets}`);
  } else {
    const budgets = JSON.parse(readFileSync(values.budgets, 'utf8')) as BudgetsDoc;
    const gateFn = mesh ? checkMesh : desktop ? checkDesktop : check;
    const rows: GateCheckRow[] = gateFn(result, budgets, { enforceTimes: values['enforce-times'] });
    // The measured checkout's shipped code must not add a finality wait, nor its kit's main file grow.
    const measured = resolve(result.environment?.measuredRoot ?? new URL('../..', import.meta.url).pathname);
    if (budgets.kitMain && !mesh && !desktop) rows.push(...checkKitMain(measured, budgets.kitMain));
    if (budgets.finalityWaits) rows.push(...checkFinality(measured, budgets).filter((row) => !row.ok || row.kind === 'count'));
    const failed = rows.filter((row) => !row.ok && row.enforced);
    const over = rows.filter((row) => !row.ok && !row.enforced);
    for (const row of rows.filter((row) => row.kind !== 'counter' || row.pinned)) {
      console.log(
        `${row.reported ? 'info' : row.ok ? 'ok  ' : row.enforced ? 'FAIL' : 'warn'} ${row.scenario.padEnd(12)} ${row.kind.padEnd(8)} ${row.metric.padEnd(48)} ${String(row.value).padStart(10)}${row.reported ? '' : ` / ${row.budget}`}${row.worst === undefined ? '' : ` (worst run ${row.worst})`}`,
      );
    }
    for (const row of rows.filter((row) => row.kind === 'counter' && !row.pinned && !row.ok)) {
      console.log(`FAIL ${row.scenario.padEnd(12)} counter  ${row.metric.padEnd(48)} ${String(row.value).padStart(10)} / ${row.budget}`);
    }
    console.log(
      `perf gate: ${rows.filter((row) => !row.reported).length} checks, ${failed.length} failed${over.length ? `, ${over.length} time budget(s) over (not enforced)` : ''}`,
    );
    process.exitCode = failed.length ? 1 : 0;
  }
}
