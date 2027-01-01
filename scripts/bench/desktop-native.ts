// A native control for desktop-interactions.ts. Attach once to the workspace's
// existing owner and use its OS, log and image without launching Chromium.
import { desktopBudget, desktopFailures } from './desktop-budget.ts';
import type { DesktopBudgetReport } from './desktop-budget.ts';
import { shellCases, checkShell } from './desktop-shell-native.ts';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { availableParallelism, freemem, loadavg } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import type { ReplicasOptions } from './desktop-replicas.ts';
import type { CliNanoSession } from './desktop-cli-native.ts';
import type { BenchSessionLike } from './desktop-job-native.ts';

interface NativeMeasureSpec {
  name: string;
  wait?: (group: unknown, opId: string | undefined, start: number) => Promise<Array<number | null>>;
  submit?: (operationId: string) => Promise<{ materialized(): Promise<{ opId?: unknown; outcome: string; rejectionCode?: string }> }>;
  verify?: (operationId: string) => Promise<unknown>;
  prepare?: (row: Record<string, unknown>) => void;
  exercise?: (row: Record<string, unknown>, start: number) => Promise<unknown>;
}

interface NativeResults extends DesktopBudgetReport {
  transport: string;
  scenario: string;
  peers: number;
  workers: number;
  startedAt: string;
  node: string;
  attachMs: number;
  cpus?: number;
  stream?: string;
  topicAffinity?: string;
  readerLinks?: unknown;
  connectMs?: number;
  p2pSummary?: {
    connectMs?: number;
    samples: number;
    directRatio: number | null;
    medianP50Ms: number | null;
    medianP95Ms: number | null;
    maxLastMs: number | null;
  };
  readerSetupTraffic?: Record<string, number>;
  readerTotalTraffic?: Record<string, number>;
  guards?: unknown[];
  closed?: boolean;
  budgetFailures?: string[];
  error?: string;
}

const { values } = parseArgs({
  options: {
    transport: { type: 'string', default: 'p2p' },
    budget: { type: 'string' },
    'reader-root': { type: 'string' },
    keep: { type: 'boolean' },
    workers: { type: 'string', default: '0' },
    scenario: { type: 'string', default: 'all' },
    workspace: { type: 'string' },
    page: { type: 'string', default: 'desktop' },
    runs: { type: 'string', default: '1' },
    out: { type: 'string' },
    help: { type: 'boolean' },
    peers: { type: 'string', default: '1' },
    timeout: { type: 'string', default: '90' },
    'topic-affinity': { type: 'string', default: 'all' },
  },
});
if (values.help) {
  console.log('node scripts/bench/desktop-native.ts --workspace DIR [--page desktop] [--scenario all|shell|ls|nano|cli-nano|bc|python|guards] [--transport p2p|guest] [--topic-affinity all|focused] [--peers 8] [--workers 4] [--timeout 90] [--keep] [--runs 1] [--budget limits.json] [--reader-root DIR] [--out file.json]\nAttach to a local fixture agent. Commits real commands to a new shared terminal. Each reader checks the journal or process step. --keep leaves the window open on success. Use --peers 0 for a writer-only baseline.');
  process.exit(0);
}
const transport = values.transport;
if (!['p2p', 'guest'].includes(transport)) throw Error('Choose --transport p2p or guest');
const topicAffinityMode = values['topic-affinity'];
if (!['all', 'focused'].includes(topicAffinityMode)) throw Error('Choose --topic-affinity all or focused');
const runs = Number(values.runs);
if (!values.workspace || !Number.isSafeInteger(runs) || runs < 1) throw Error('Supply --workspace DIR and a positive run count.');
const scenario = values.scenario;
if (!['shell', 'ls', 'nano', 'bc', 'python', 'all', 'guards', 'cli-nano'].includes(scenario)) throw Error('Unknown scenario ' + scenario);
const workers = Number(values.workers);
const count = Number(values.peers);
const timeoutMs = 1000 * Number(values.timeout);
if (
  !Number.isSafeInteger(workers) || workers < 0 || workers > count ||
  !Number.isSafeInteger(count) || count < 0 || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1
) {
  throw Error('Expected 0 <= workers <= peers and a positive timeout in seconds');
}
const limits = values.budget ? desktopBudget(JSON.parse(await readFile(values.budget, 'utf8')), count) : null;
const root = resolve(values.workspace);

// Resolve the fixture's ESM exports, including its import-only native APIs.
async function load(name: string): Promise<Record<string, unknown>> {
  const [pkg, subpath] = name.split('/');
  const dir = join(root, 'node_modules', '@tendriller', pkg);
  const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8')) as {
    exports: Record<string, string | { default?: string; import?: string }>;
  };
  const entry = manifest.exports['./' + subpath];
  const rel = typeof entry === 'string' ? entry : (entry.default ?? entry.import ?? '');
  return import(pathToFileURL(join(dir, rel)).href) as Promise<Record<string, unknown>>;
}

const [wsMod, ownerMod, ipcMod] = await Promise.all(['tools/workspace', 'core/native-owner', 'core/ipc'].map(load));
const openWorkspace = wsMod.openWorkspace as (opts: { root: string }) => Promise<{
  page(slug: string): Promise<{ id: string; page_url: string }>;
  attachBinding(): Promise<{ token: string } | null>;
  paths: { owner: string };
}>;
const attachNativeSession = ownerMod.attachNativeSession as (opts: {
  directory: string;
  page: string;
  applicationId: string;
  token: string;
  timeoutMs: number;
}) => Promise<{ session: Record<string, unknown>; detach(): Promise<void> }>;
const readPrivateJson = ipcMod.readPrivateJson as (dir: string, file: string) => Promise<{ applicationId: string }>;

const workspace = await openWorkspace({ root });
const page = await workspace.page(values.page);
if (!new URL(page.page_url).hostname.endsWith('.localhost')) throw Error('Use a disposable local Desktop fixture.');
const binding = await workspace.attachBinding();
if (!binding) throw Error('Start the local workspace agent first.');
const directory = workspace.paths.owner;
const { applicationId } = await readPrivateJson(directory, 'profile-' + page.id + '.json');
const started = performance.now();
const attached = await attachNativeSession({ directory, page: page.id, applicationId, token: binding.token, timeoutMs });
const s = attached.session as {
  command(name: string, args: Record<string, unknown>, opts: { operationId: string }): Promise<{ materialized(): Promise<{ outcome: string }> }>;
  query(topic: string, req: Record<string, unknown>): Promise<unknown>;
  submit(spec: Record<string, unknown>): Promise<{ materialized(): Promise<{ opId?: unknown; outcome: string; rejectionCode?: string }> }>;
  scopeOperationId(id: string): string;
  admitMember(...args: unknown[]): Promise<unknown>;
  sync(): Promise<unknown>;
  extensions: BenchSessionLike['extensions'];
  interests: unknown;
  grants?: (...args: unknown[]) => unknown;
  onChange?: (...args: unknown[]) => unknown;
  simulate(spec: object): Promise<unknown>;
};
const results: NativeResults = {
  transport: count ? transport : 'local',
  scenario: 'shared-native-' + scenario,
  peers: count,
  workers,
  topicAffinity: topicAffinityMode,
  startedAt: new Date().toISOString(),
  node: process.version,
  attachMs: Math.round(performance.now() - started),
  runs: [],
};
const elapsed = (start: number): number => Math.round(performance.now() - start);
async function checkpoint(): Promise<void> {
  if (!values.out) return;
  await mkdir(dirname(values.out), { recursive: true });
  await writeFile(values.out, JSON.stringify(results, null, 2) + '\n');
}
const delay = monitorEventLoopDelay({ resolution: 20 });
results.cpus = availableParallelism();

interface ReplicasHandle {
  links(): Promise<unknown>;
  traffic(): Promise<Record<string, number>>;
  traces(): Promise<unknown[]>;
  direct(factId: unknown): Promise<boolean[]>;
  wait(opId: string, stream: string, expected: unknown): Promise<Array<number | null>>;
  close(): Promise<void>;
}

let observers: ReplicasHandle | undefined;
let lastTraffic: Record<string, number> | undefined;
let membership: { identities: ReplicasOptions['identities']; close(): Promise<void> } | undefined;
try {
  await checkpoint();
  const id = 'bench-' + crypto.randomUUID().slice(0, 8);
  const open = await s.command('openWindow', { id, title: 'Terminal benchmark', kind: 'terminal' }, { operationId: 'wm.open.' + id });
  if ((await open.materialized()).outcome !== 'accepted') throw Error('Opening terminal failed');
  const wm = (await s.query('wm', {})) as { value: { list: Array<{ id: string; order: number }> } };
  const win = wm.value.list.find((w) => w.id === id)!;
  const stream = (results.stream = 'sh:' + win.order + ':' + id + ':');
  if (count) {
    const { replicas, memberReaders } = await import('./desktop-replicas.ts');
    const begin = performance.now();
    const readerRoot = values['reader-root'] ? resolve(values['reader-root']) : root;
    if (transport === 'p2p') membership = await memberReaders(readerRoot, count, s);
    let topicAffinity: ReplicasOptions['topicAffinity'];
    if (topicAffinityMode === 'focused') {
      const desktopManifest = JSON.parse(await readFile(join(root, 'docs/tutorial/templates/desktop/tendril.json'), 'utf8').catch(() => readFile(resolve('docs/tutorial/templates/desktop/tendril.json'), 'utf8'))) as {
        topicAffinity?: ReplicasOptions['topicAffinity'];
      };
      topicAffinity = desktopManifest.topicAffinity;
    }
    observers = (await replicas({
      root: readerRoot,
      url: page.page_url,
      count,
      timeoutMs,
      workers,
      identities: membership?.identities,
      ...(topicAffinity !== undefined ? { topicAffinity } : {}),
    })) as unknown as ReplicasHandle;
    if (membership) results.readerLinks = await observers.links();
    results.connectMs = elapsed(begin);
    lastTraffic = results.readerSetupTraffic = await observers.traffic();
    console.error('Connected', count, transport, 'native readers in', results.connectMs, 'ms');
  }
  // Match Desktop.runShell's attested, journaled OS call. The native attachment
  // scopes the caller ID before submission. Never change it to retry a lost reply.
  const topic = 'os/desktop';
  const writes = ['mail', 'sudo'];
  // Older fixture packages bind even frozen function properties via proxy.
  const scope = s.scopeOperationId.bind(s);
  for (let run = 1; run <= runs; run++) {
    async function measure({ name, wait, submit, verify, prepare, exercise }: NativeMeasureSpec): Promise<unknown> {
      const callerId = exercise ? undefined : stream + crypto.randomUUID();
      const operationId = callerId && scope(callerId);
      const sample: { name: string; run: number; [metric: string]: unknown } = { run, name, callerId, operationId };
      results.runs.push(sample);
      await checkpoint();
      prepare?.(sample);
      const before = process.cpuUsage();
      delay.reset();
      delay.enable();
      const start = performance.now();
      const seen = observers && wait ? wait(observers, operationId, start) : undefined;
      seen?.catch((error: Error & { times?: Array<number | null> }) => { sample.peerMs = error.times; });
      let value: unknown;
      if (exercise) {
        value = await exercise(sample, start);
      } else {
        const op = await submit!(callerId!);
        sample.submitMs = elapsed(start);
        const done = await op.materialized();
        sample.materializedMs = elapsed(start);
        sample.factId = done.opId;
        if (done.outcome !== 'accepted') throw Error(done.rejectionCode ?? 'Rejected');
        value = await verify!(operationId!);
      }
      sample.writerMs = elapsed(start);
      if (count && values.out) await checkpoint();
      let times: Array<number | null>;
      try {
        times = (await seen) ?? [];
      } catch (error) {
        const err = error as Error & { times?: Array<number | null> };
        sample.peerMs = err.times;
        sample.readerTrace = await observers?.traces();
        if (membership && sample.factId && observers) sample.directReaders = (await observers.direct(sample.factId)).filter(Boolean).length;
        await checkpoint();
        throw error;
      }
      delay.disable();
      const cpu = process.cpuUsage(before);
      sample.clientCpuMs = Math.round((cpu.user + cpu.system) / 1000);
      sample.writerLoopMaxMs = Math.round(delay.max / 1e6);
      sample.hostLoad1m = loadavg()[0];
      sample.hostFreeMiB = Math.round(freemem() / (1024 * 1024));
      sample.peerMs = times.map((ms) => (typeof ms === 'number' && Number.isFinite(ms) ? Math.round(ms) : null));
      const peerMs = sample.peerMs as Array<number | null>;
      if (peerMs.length !== count || !peerMs.every((v): v is number => v !== null && Number.isFinite(v))) throw Error('Missing peer observation');
      if (count && observers && lastTraffic) {
        const sorted = (peerMs as number[]).slice().sort((a, b) => a - b);
        sample.firstMs = sorted[0];
        sample.p50Ms = sorted[Math.ceil(count * 0.5) - 1];
        sample.p95Ms = sorted[Math.ceil(count * 0.95) - 1];
        sample.lastMs = sorted.at(-1);
        // Collect after the observation clocks stop. Counts cover the interval
        // since setup or the preceding sample, including background catch-up.
        const [traffic, traces] = await Promise.all([observers.traffic(), observers.traces()]);
        if (traces.length !== count) throw Error('Missing reader traces');
        sample.readerTrace = traces;
        if (membership) {
          const direct = await observers.direct(sample.factId);
          sample.directReaders = direct.filter(Boolean).length;
          sample.serviceReaders = count - (sample.directReaders as number);
          sample.directRatio = Math.round(((sample.directReaders as number) / count) * 1000) / 1000;
          if (!sample.directReaders) throw Error('No reader received the measured fact over a peer link');
        }
        sample.verifyMs = (sample.writerMs as number) - (sample.materializedMs as number);
        sample.rssMiB = Math.round(process.memoryUsage.rss() / 1048576);
        sample.readerTraffic = Object.fromEntries(Object.entries(traffic).map(([k, v]) => [k, v - lastTraffic![k]]));
        lastTraffic = results.readerTotalTraffic = traffic;
      }
      await checkpoint();
      console.error(
        run,
        name,
        ...(membership ? ['direct', `${sample.directReaders}/${count}`] : []),
        'writer',
        sample.writerMs + 'ms',
        ...(count ? ['readers first / p50 / p95 / last', [sample.firstMs, sample.p50Ms, sample.p95Ms, sample.lastMs].join(' / ') + ' ms'] : []),
      );
      return value;
    }
    for (const { name, expected } of shellCases(id, run)) {
      if (!['all', 'shell', 'ls'].includes(scenario) || (scenario === 'ls' && name !== 'ls')) continue;
      const updates = [
        { topic, command: 'run', input: { command: { cmd: expected.command, cwd: '/mnt/shared' }, writes } },
        { topic: 'os/journals', command: 'record', input: { command: 'record', arguments: { stream } } },
      ];
      await measure({
        name,
        wait: (group, opId) => (group as ReplicasHandle).wait(opId!, stream, expected),
        submit: (operationId: string) => s.submit({ operationId, authorTimeMs: Date.now(), updates }),
        verify: async (operationId: string) =>
          checkShell((await s.query(topic, { query: 'result', operationId })) as Parameters<typeof checkShell>[0], operationId, expected),
      });
    }
    if (scenario === 'cli-nano') {
      const { cliNano } = await import('./desktop-cli-native.ts');
      await cliNano({ s: s as unknown as CliNanoSession, win: { ...win, pid: id }, run, measure: measure as unknown as Parameters<typeof cliNano>[0]['measure'], scope, timeoutMs });
    }
    if (scenario === 'python') {
      const { pythonRepl } = await import('./desktop-job-native.ts');
      await pythonRepl({ s, id, run, measure: measure as unknown as Parameters<typeof pythonRepl>[0]['measure'] });
    }
    if (scenario === 'guards') {
      const { guards } = await import('./desktop-guards-native.ts');
      (results.guards ??= []).push(await guards({ s, id, run, measure: measure as unknown as Parameters<typeof guards>[0]['measure'] }));
    }
    if (['nano', 'all'].includes(scenario)) {
      const { nano } = await import('./desktop-nano-native.ts');
      await nano({ s, id, run, measure: measure as unknown as Parameters<typeof nano>[0]['measure'] });
    }
    if (['bc', 'all'].includes(scenario)) {
      const { bc } = await import('./desktop-bc-native.ts');
      await bc({ s, id, run, measure: measure as unknown as Parameters<typeof bc>[0]['measure'] });
    }
  }
  if (observers) {
    const total = (results.readerTotalTraffic = await observers.traffic());
    // A new member announces its own wrapping key during setup (via submitEntries or submitAuthorityFact).
    if (
      total.submissions > (membership ? (results.readerSetupTraffic?.submissions ?? 0) : 0) ||
      total.contentUploads ||
      total.authorityWrites > (membership ? (results.readerSetupTraffic?.authorityWrites ?? 0) : 0)
    ) {
      throw Error('Read-only replicas published data during observation. See readerTotalTraffic.');
    }
  }
  // A long-running room has a finite window budget. Only clean up a
  // completed benchmark's own terminal. Leave failed runs open for inspection.
  if (!values.keep) {
    const close = await s.command('closeWindow', { id, order: win.order }, { operationId: 'wm.close.' + id });
    if ((await close.materialized()).outcome !== 'accepted') throw Error('Closing benchmark terminal failed');
    results.closed = true;
  }
  if (count && results.runs.length) {
    const medianOf = (xs: number[]): number | null => {
      if (!xs.length) return null;
      const s = xs.slice().sort((a, b) => a - b);
      const mid = Math.floor(s.length / 2);
      return s.length % 2 ? s[mid] : Math.round(((s[mid - 1] + s[mid]) / 2) * 10) / 10;
    };
    const p50s = results.runs.map((r) => r.p50Ms).filter((v): v is number => typeof v === 'number');
    const p95s = results.runs.map((r) => r.p95Ms).filter((v): v is number => typeof v === 'number');
    const lasts = results.runs.map((r) => r.lastMs).filter((v): v is number => typeof v === 'number');
    const totalDirect = results.runs.reduce((acc, r) => acc + (typeof r.directReaders === 'number' ? r.directReaders : 0), 0);
    const measuredDirect = results.runs.filter((r) => typeof r.directReaders === 'number').length * count;
    results.p2pSummary = {
      connectMs: results.connectMs,
      samples: results.runs.length,
      directRatio: measuredDirect > 0 ? Math.round((totalDirect / measuredDirect) * 1000) / 1000 : null,
      medianP50Ms: medianOf(p50s),
      medianP95Ms: medianOf(p95s),
      maxLastMs: lasts.length ? Math.max(...lasts) : null,
    };
  }
  if (limits) {
    results.budgetFailures = desktopFailures(results, limits);
    if (results.budgetFailures.length) throw Error('Latency budget exceeded. ' + results.budgetFailures.join(', '));
  }
} catch (error) {
  results.error = (error as Error).message;
  console.error('Benchmark failed', (error as Error).message);
  process.exitCode = 1;
} finally {
  delay.disable();
  try {
    try { await observers?.close(); } finally { await membership?.close(); }
  } finally {
    await attached.detach();
  }
  await checkpoint();
}
console.log(JSON.stringify(results, null, 2));
