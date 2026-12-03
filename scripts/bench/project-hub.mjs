#!/usr/bin/env node
// Project Hub Performance & Scalability Benchmark (`scripts/bench/project-hub.mjs`).
//
// Measures real encrypted Chronolog (`privateLog: true` + QuickJS-NG + `sqlite-cas.wasm` + FTS5)
// latencies, payload sizes, diff-gating speedup, and cold-peer replay under a realistic busy
// multi-repo Project Command Center workload.
//
// Run:
//   node scripts/bench/project-hub.mjs
//   node scripts/bench/project-hub.mjs --assert --json
import { performance } from 'node:perf_hooks';
import * as p from '@chronolog/peer-session';
import { MemoryBytesStore } from '@chronolog/peer-session/kernel';
import { agentPipe } from '../../docs/tutorial/shared/helpers/agent-pipe.mjs';
import {
  createProjectHub,
  projectHubCommands,
  projectHubImports,
  projectHubQueries,
  projectHubTopics,
} from '../../docs/tutorial/shared/helpers/project-hub.mjs';

const pipe = agentPipe({ module: 'app/hub-events' });
const definition = p.defineApplication({
  id: 'project-hub-bench',
  version: '1',
  commands: { ...projectHubCommands, ...pipe.commands },
  queries: { ...projectHubQueries, ...pipe.queries },
});

function framedPair() {
  const stop = new AbortController(), queues = [[], []], wakes = [[], []];
  let closed = false;
  const side = idx => ({
    signal: stop.signal,
    async send(frame) { if (closed || stop.signal.aborted) return; queues[1 - idx].push(frame.slice()); wakes[1 - idx].splice(0).forEach(fn => fn()); },
    async *frames(sig) {
      const combined = sig ? AbortSignal.any([stop.signal, sig]) : stop.signal;
      while (!combined.aborted) {
        if (queues[idx].length) { yield queues[idx].shift(); continue; }
        await new Promise(resolve => { const wake = () => { combined.removeEventListener('abort', wake); resolve(); }; wakes[idx].push(wake); combined.addEventListener('abort', wake, { once: true }); });
      }
    },
    async close() { if (closed) return; closed = true; if (!stop.signal.aborted) stop.abort(); wakes.flat().forEach(fn => fn()); },
  });
  return [side(0), side(1)];
}

const pct = (samples, q) => {
  if (!samples.length) return 0;
  const sorted = [...samples].sort((a, b) => a - b);
  return Number(sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))].toFixed(2));
};

const settle = op => op.materialized({ signal: AbortSignal.timeout(20_000) });

async function timeOp(fn) {
  const t0 = performance.now();
  const op = await fn();
  const res = await settle(op);
  if (res.outcome !== 'accepted') throw Error(`Benchmark op rejected: ${res.rejectionCode}`);
  return performance.now() - t0;
}

export async function runProjectHubBench() {
  const devA = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const devCold = await p.openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await p.createLogGenesis({
    creator: { publicKey: devA.identity.publicKey, wrapKey: devA.wrapKey.publicKey, reader: true, writer: true, administrator: true, publisher: true },
    members: [{ publicKey: devCold.identity.publicKey, wrapKey: devCold.wrapKey.publicKey, reader: true, writer: true }],
    privateLog: true,
    imports: projectHubImports,
    topics: projectHubTopics,
  });

  const open = dev => p.createApplicationSession({
    device: dev,
    definition,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
    epochKeys: new Map([[0, created.epoch0Key]]),
  });

  const session = await open(devA);
  const hub = createProjectHub(session);

  try {
    // Seed a realistic busy multi-repo Project Command Center:
    // 4 repos, 3 machines, 60 sessions (12 active, 48 ended), 50 worktrees, 25 x 12 KB plans (~300 KB),
    // 6 goals x 4 milestones, 12 widgets, 60 chat messages across 5 rooms, 200 timeline events.
    await settle(await hub.project({ name: 'Multi-Repo Bench Stack', primaryRepo: 'tendriller' }));
    for (const r of ['tendriller', 'chronolog', 'cookbooks', 'infra']) {
      await settle(await hub.repos.upsert(r, { name: r, path: `/src/${r}`, role: r === 'tendriller' ? 'primary' : 'linked' }));
    }
    for (let m = 0; m < 3; m++) {
      await settle(await hub.machines.report(`devbox-${m}`, { hostname: `devbox-${m}`, os: 'linux', arch: 'x64', cpuPct: 25 + m * 10, memUsedMb: 10_000, memTotalMb: 32_768, harnesses: ['claude-code', 'codex', 'antigravity'], runnerOnline: true }));
    }

    const sessionLatencies = [];
    for (let i = 0; i < 60; i++) {
      const ms = await timeOp(() => hub.sessions.upsert(`s-${i}`, {
        handle: `agent-${i % 8}`,
        harness: i % 3 === 0 ? 'codex' : i % 3 === 1 ? 'claude-code' : 'antigravity',
        machineId: `devbox-${i % 3}`,
        repoId: i % 2 ? 'tendriller' : 'chronolog',
        gitBranch: `feat/task-${i}`,
        channel: i < 12 ? `session-${i}` : 'main',
        title: `Implement feature slice ${i}`,
        phase: i < 12 ? 'working' : 'ended',
        statusText: `Running verification suite #${i}`,
        progress: (i % 10) / 10,
        state: i < 12 ? 'active' : 'ended',
        ...(i >= 12 ? { summary: `Completed feature slice ${i} cleanly.` } : {}),
      }));
      sessionLatencies.push(ms);
    }

    // 50 worktrees initial sync vs unchanged diff-gated re-sync vs 2-row delta sync
    const wts50 = Array.from({ length: 50 }, (_, i) => ({
      path: `/wt/tendriller/wt-${i}`,
      branch: `feat/wt-${i}`,
      headSha: `abc${String(i).padStart(4, '0')}`,
      dirty: i % 4 === 0,
      ahead: i % 3,
      behind: 0,
      ...(i < 12 ? { ownerSessionId: `s-${i}`, ownerHandle: `agent-${i % 8}` } : {}),
    }));
    const wtInitialMs = await timeOp(() => hub.worktrees.sync('tendriller', wts50, { machineId: 'devbox-0', prune: true }));
    const wtNoopSamples = [];
    for (let k = 0; k < 5; k++) {
      wtNoopSamples.push(await timeOp(() => hub.worktrees.sync('tendriller', wts50, { machineId: 'devbox-0', prune: true })));
    }
    const wtsDelta = wts50.map((w, idx) => idx < 2 ? { ...w, dirty: !w.dirty, ahead: w.ahead + 1 } : w);
    const wtDeltaMs = await timeOp(() => hub.worktrees.sync('tendriller', wtsDelta, { machineId: 'devbox-0', prune: true }));

    // 25 large 12 KB plans (~300 KB total markdown in SQLite-CAS)
    const planBody = '# Multi-Agent Architecture Plan\n\n' + 'Section covering Chronolog SQLite-CAS indexing, FTS5 rowid mapping, and branch views. '.repeat(140);
    const planLatencies = [];
    for (let i = 0; i < 25; i++) {
      planLatencies.push(await timeOp(() => hub.plans.publish(`plan-${i}`, {
        title: `Architecture Plan ${i}`,
        repoId: 'tendriller',
        filePath: `docs/plans/plan-${i}.md`,
        contentMd: `${planBody}\n\nBenchMarker_${i}`,
        status: i % 2 ? 'approved' : 'active',
        authorHandle: 'agent-0',
      })));
    }

    // 6 goals x 4 milestones + 12 widgets + 60 chat messages + 200 timeline events
    for (let g = 0; g < 6; g++) {
      await settle(await hub.goals.upsert(`g-${g}`, { title: `Milestone Release ${g}`, status: 'active' }));
      for (let m = 0; m < 4; m++) {
        await settle(await hub.goals.milestone(`ms-${g}-${m}`, `g-${g}`, { title: `Step ${g}.${m}`, done: m < 2 }));
      }
    }
    for (let w = 0; w < 12; w++) {
      await settle(await hub.widgets.publish(`w-${w}`, { title: `Metric Card ${w}`, kind: 'metrics', spec: { items: [{ name: 'p95', value: 12 + w, unit: 'ms' }] } }));
    }
    const rooms = ['main', 'agents', 'session-0', 'session-1', 'review-1'];
    for (let c = 0; c < 60; c++) {
      await settle(await hub.chat.post(`@agent-${c % 8} message ${c} linking [Plan ${c % 25}](#/plans/plan-${c % 25})`, {
        room: rooms[c % rooms.length],
        fromHandle: `agent-${(c + 1) % 8}`,
      }));
    }
    const eventLatencies = [];
    for (let e = 0; e < 200; e++) {
      eventLatencies.push(await timeOp(() => hub.event(`CI pipeline run #${e} passed across all workspaces`, { kind: 'test', repoId: 'tendriller', handle: `agent-${e % 8}` })));
    }

    // Steady-state status update latency on the populated DB (20 samples)
    const statusSteadyLatencies = [];
    for (let k = 0; k < 20; k++) {
      statusSteadyLatencies.push(await timeOp(() => hub.sessions.upsert('s-0', {
        statusText: `Steady update tick ${k}`,
        progress: (k % 10) / 10,
      })));
    }

    // Query benchmarks on the populated DB
    const viewSamples = [];
    let viewBytes = 0;
    for (let k = 0; k < 15; k++) {
      const t0 = performance.now();
      const v = await hub.view();
      viewSamples.push(performance.now() - t0);
      if (k === 0) viewBytes = Buffer.byteLength(JSON.stringify(v), 'utf8');
    }

    const planQuerySamples = [];
    for (let k = 0; k < 15; k++) {
      const t0 = performance.now();
      const doc = await hub.plans.get(`plan-${k % 25}`);
      planQuerySamples.push(performance.now() - t0);
      if (!doc?.contentMd?.includes(`BenchMarker_${k % 25}`)) throw Error('hubPlan returned wrong document');
    }

    const searchSamples = [];
    for (const term of ['BenchMarker_12', 'Chronolog', 'pipeline', 'agent-3', 'Milestone', 'feature slice']) {
      const t0 = performance.now();
      const res = await hub.search(term);
      searchSamples.push(performance.now() - t0);
      if (!res.hits.length) throw Error(`hubSearch returned 0 hits for ${term}`);
    }

    const feedSamples = [];
    for (let k = 0; k < 10; k++) {
      const t0 = performance.now();
      await session.query('agentFeed', null);
      feedSamples.push(performance.now() - t0);
    }

    const audit = await hub.audit();

    // Cold-peer full sync + replay of all ~400 operations
    const cold = await open(devCold);
    let coldReplayMs = 0;
    try {
      const [a, b] = framedPair();
      const [linkA, linkB] = await Promise.all([session.connectPeer({ connection: a }), cold.connectPeer({ connection: b })]);
      const t0 = performance.now();
      await Promise.all([linkA.synchronize(), linkB.synchronize()]);
      const coldView = (await cold.query('hubView', null)).value;
      coldReplayMs = Number((performance.now() - t0).toFixed(2));
      if (coldView.plans.length !== 25 || coldView.worktrees.length !== 50) throw Error('Cold replay incomplete');
      await Promise.allSettled([linkA.close(), linkB.close(), a.close(), b.close()]);
    } finally {
      await cold.close();
    }

    return {
      dataset: {
        ...audit.tables,
        ftsRows: audit.ftsCount,
        ftsMapRows: audit.ftsMapCount,
        chatMessages: 60,
        hubViewBytes: viewBytes,
      },
      timingsMs: {
        sessionUpsertP50: pct(sessionLatencies, 0.5),
        sessionUpsertP95: pct(sessionLatencies, 0.95),
        statusSteadyP50: pct(statusSteadyLatencies, 0.5),
        statusSteadyP95: pct(statusSteadyLatencies, 0.95),
        worktrees50Initial: Number(wtInitialMs.toFixed(2)),
        worktrees50NoopP50: pct(wtNoopSamples, 0.5),
        worktrees50Delta2: Number(wtDeltaMs.toFixed(2)),
        plan12KbP50: pct(planLatencies, 0.5),
        plan12KbP95: pct(planLatencies, 0.95),
        eventLogP50: pct(eventLatencies, 0.5),
        eventLogP95: pct(eventLatencies, 0.95),
        hubViewP50: pct(viewSamples, 0.5),
        hubViewP95: pct(viewSamples, 0.95),
        hubPlanP50: pct(planQuerySamples, 0.5),
        hubSearchP50: pct(searchSamples, 0.5),
        hubSearchP95: pct(searchSamples, 0.95),
        agentFeedP50: pct(feedSamples, 0.5),
        coldReplayTotal: coldReplayMs,
      },
    };
  } finally {
    await session.close();
  }
}

const isMain = process.argv[1] && new URL(import.meta.url).pathname === new URL(`file://${process.argv[1]}`).pathname;
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const report = await runProjectHubBench();
  if (args.has('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log('\n=== Project Hub Benchmark ===');
    console.table(report.dataset);
    console.table(report.timingsMs);
  }
  if (args.has('--assert')) {
    const failures = [];
    if (report.dataset.hubViewBytes > 160_000) failures.push(`hubViewBytes ${report.dataset.hubViewBytes} > 160000`);
    if (report.dataset.ftsRows !== report.dataset.ftsMapRows) failures.push(`FTS mismatch: ${report.dataset.ftsRows} vs ${report.dataset.ftsMapRows}`);
    if (report.timingsMs.worktrees50NoopP50 > report.timingsMs.worktrees50Initial) failures.push(`Diff-gated no-op worktree sync (${report.timingsMs.worktrees50NoopP50}ms) not faster than initial 50-row sync (${report.timingsMs.worktrees50Initial}ms)`);
    if (report.timingsMs.hubViewP95 > 250) failures.push(`hubViewP95 ${report.timingsMs.hubViewP95}ms > 250ms`);
    if (report.timingsMs.hubSearchP95 > 150) failures.push(`hubSearchP95 ${report.timingsMs.hubSearchP95}ms > 150ms`);
    if (report.timingsMs.statusSteadyP95 > 250) failures.push(`statusSteadyP95 ${report.timingsMs.statusSteadyP95}ms > 250ms`);
    if (failures.length) {
      console.error('Project Hub benchmark budget failures:\n- ' + failures.join('\n- '));
      process.exit(1);
    }
    console.log('All Project Hub performance budgets PASSED.');
  }
}
