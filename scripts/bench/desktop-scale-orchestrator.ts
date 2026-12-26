#!/usr/bin/env node
// Large-scale browser-equivalent headless peer & long-history orchestrator for Chronolog OS Desktop.
//
// Tests what browsers alone cannot easily scale to:
//   1. Long machine histories (500-2000+ operations across WM, VFS, multi-app turns, and
//      dozens of historical proc-tree/* topics) with periodic per-topic segmented checkpoints.
//   2. 50-200+ concurrent browser-equivalent peers (`topicAffinity: focused`, `residentTopics: []`,
//      `derive: 'submitters'`, isolated stores & post-quantum identities, optional WAN RTT).
//   3. Cold latecomer probes after long histories verifying O(1) boot latency, zero fetches of
//      unfocused historical topic pages, on-demand hydration, and exact cryptographic convergence.
//
// Usage:
//   node scripts/bench/desktop-scale-orchestrator.ts --peers 100 --writers 10 --history 400 --cold-topics 40 --checkpoint-every 100 --latecomers 10
//   node scripts/bench/desktop-scale-orchestrator.ts --url https://chronolog-os.tendriller.site/ --peers 20 --rtt 100
import { writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import {
  ContentAddressedStore,
  LogService,
  LogSession,
  MemoryBytesStore,
  admitPrincipal,
  createLog,
  createLogIdentity,
  notaryPolicy,
  perfCounters,
  resetPerfCounters,
  seedStandardModules,
} from '@chronolog/peer-session/log-service';
import { QuickJsSandbox } from '@chronolog/peer-session/kernel';
import { imports as desktopImports } from '../../docs/tutorial/templates/desktop/domain.ts';
import { DESKTOP_ALWAYS_TOPICS, createSharedBuiltins, openDesktopPeer } from './desktop-peer-client.ts';

interface MemSnapshot {
  rssMb: number;
  heapUsedMb: number;
  externalMb: number;
  arrayBuffersMb: number;
}

interface ScaleSummary {
  n: number;
  min: number;
  p50: number;
  p95: number;
  p99: number;
  max: number;
}

type DesktopPeer = Awaited<ReturnType<typeof openDesktopPeer>>;

const { values } = parseArgs({
  options: {
    peers: { type: 'string', default: '100' },
    writers: { type: 'string', default: '8' },
    history: { type: 'string', default: '300' },
    'cold-topics': { type: 'string', default: '32' },
    'checkpoint-every': { type: 'string', default: '100' },
    latecomers: { type: 'string', default: '10' },
    rounds: { type: 'string', default: '5' },
    rtt: { type: 'string', default: '0' },
    url: { type: 'string' },
    out: { type: 'string' },
    help: { type: 'boolean', short: 'h' },
  },
});

if (values.help) {
  console.log('Usage: node scripts/bench/desktop-scale-orchestrator.ts [--peers 100] [--writers 8] [--history 300] [--cold-topics 32] [--checkpoint-every 100] [--latecomers 10] [--rounds 5] [--rtt 0] [--url URL] [--out report.json]');
  process.exit(0);
}

const PEER_COUNT = Math.max(2, Number(values.peers) || 100);
const WRITER_COUNT = Math.max(1, Math.min(PEER_COUNT, Number(values.writers) || 8));
const HISTORY_OPS = Math.max(0, Number(values.history) || 300);
const COLD_TOPIC_COUNT = Math.max(0, Number(values['cold-topics']) || 32);
const CHECKPOINT_EVERY = Math.max(0, Number(values['checkpoint-every']) || 100);
const LATECOMER_COUNT = Math.max(1, Number(values.latecomers) || 10);
const SWARM_ROUNDS = Math.max(1, Number(values.rounds) || 5);
const RTT_MS = Math.max(0, Number(values.rtt) || 0);

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return Math.round(sorted[idx]);
}

function summarize(samples: number[]): ScaleSummary {
  const sorted = [...samples].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) return { n: 0, min: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  return {
    n: sorted.length,
    min: Math.round(sorted[0]),
    p50: percentile(sorted, 0.50),
    p95: percentile(sorted, 0.95),
    p99: percentile(sorted, 0.99),
    max: Math.round(sorted[sorted.length - 1]),
  };
}

function memSnapshot(): MemSnapshot {
  const m = process.memoryUsage();
  const toMb = (b: number): number => Math.round((b / (1024 * 1024)) * 10) / 10;
  return {
    rssMb: toMb(m.rss),
    heapUsedMb: toMb(m.heapUsed),
    externalMb: toMb(m.external),
    arrayBuffersMb: toMb(m.arrayBuffers),
  };
}

function rssMb(): number {
  return memSnapshot().rssMb;
}

function beginPhaseProbe() {
  resetPerfCounters();
  const el = monitorEventLoopDelay({ resolution: 10 });
  el.enable();
  const t0 = performance.now();
  const cpu0 = process.cpuUsage();
  const mem0 = memSnapshot();
  return () => {
    const wallMs = Math.max(1, Math.round(performance.now() - t0));
    const cpu = process.cpuUsage(cpu0);
    el.disable();
    const mem1 = memSnapshot();
    const counters: Record<string, number> = {};
    for (const [k, v] of Object.entries(perfCounters() as Record<string, number>)) {
      if (v) counters[k] = v;
    }
    const cpuUserMs = Math.round(cpu.user / 1000);
    const cpuSysMs = Math.round(cpu.system / 1000);
    return {
      wallMs,
      cpuUserMs,
      cpuSysMs,
      cpuPct: Math.round(((cpuUserMs + cpuSysMs) / wallMs) * 100),
      eventLoopLagMs: {
        p50: Math.round(el.percentile(50) / 1e6),
        p95: Math.round(el.percentile(95) / 1e6),
        p99: Math.round(el.percentile(99) / 1e6),
        max: Math.round(el.max / 1e6),
      },
      memDeltaMb: {
        rss: Math.round((mem1.rssMb - mem0.rssMb) * 10) / 10,
        heapUsed: Math.round((mem1.heapUsedMb - mem0.heapUsedMb) * 10) / 10,
        external: Math.round((mem1.externalMb - mem0.externalMb) * 10) / 10,
        arrayBuffers: Math.round((mem1.arrayBuffersMb - mem0.arrayBuffersMb) * 10) / 10,
      },
      memEndMb: mem1,
      perfCounters: counters,
    };
  };
}

// Lightweight proc-tree/app topic reducer for long-history multi-topic scale testing:
// stores realistic >10 KiB terminal/session payloads so segmented checkpoints externalize them.
const HIST_PROC_MODULE = `
export default {
  reduce(state, tx) {
    const cur = state && typeof state === 'object' ? state : { pid: '', steps: 0, chunks: [], status: 'running' };
    const p = tx.payload ?? {};
    if (p.action === 'append') {
      return { ok: true, state: { ...cur, pid: p.pid || cur.pid, steps: cur.steps + 1, chunks: [...cur.chunks, p.data] } };
    }
    if (p.action === 'exit') {
      return { ok: true, state: { ...cur, status: 'exited', exitCode: p.code ?? 0 } };
    }
    return { ok: true, state: cur };
  },
  query(state) { return state; },
};
`;

const SIMPLE_TOPIC_MODULE = `
export default {
  reduce(state, tx) {
    const cur = state && typeof state === 'object' ? state : { count: 0, last: null };
    return { ok: true, state: { count: cur.count + 1, last: tx.payload ?? null } };
  },
  query(state) { return state; },
};
`;

async function runRemoteProbe(url: string): Promise<void> {
  console.log(`Running remote headless scale probe: ${PEER_COUNT} peers against ${url} (rtt=${RTT_MS}ms)`);
  const builtins = createSharedBuiltins();
  const peers: DesktopPeer[] = [];
  const bootTimes: number[] = [];
  try {
    // Open peers in waves of 10 so we do not stampede DNS/TLS handshake simultaneously.
    for (let i = 0; i < PEER_COUNT; i += 10) {
      const wave = Array.from({ length: Math.min(10, PEER_COUNT - i) }, (_, j) =>
        openDesktopPeer({ label: `remote-${i + j}`, url, builtins, rttMs: RTT_MS }),
      );
      const opened = await Promise.all(wave);
      for (const p of opened) {
        peers.push(p);
        bootTimes.push(p.bootMs);
      }
    }
    const windows = await Promise.all(peers.map((p) => p.listWindows()));
    const roots = new Set(peers.map((p) => p.stateRoot('os')));
    const report = {
      mode: 'remote',
      url,
      peers: PEER_COUNT,
      rttMs: RTT_MS,
      bootMs: summarize(bootTimes),
      convergedRoots: roots.size,
      windowCounts: summarize(windows.map((w) => w.length)),
      rssMb: rssMb(),
    };
    console.log(JSON.stringify(report, null, 2));
    if (values.out) await writeFile(values.out, JSON.stringify(report, null, 2));
  } finally {
    await Promise.all(peers.map((p) => p.close().catch(() => {})));
  }
}

async function runSelfContainedScale(): Promise<void> {
  const startRss = rssMb();
  const SLACK = 1_000;
  const notaryId = createLogIdentity();
  const ownerId = createLogIdentity();
  const clock = { offsetMs: 0 };
  const now = (): number => 1_700_000_000_000 + clock.offsetMs;
  const host = new LogService({ identity: notaryId, store: new MemoryBytesStore(), now, autoVote: false });
  const settlement = notaryPolicy(notaryId.publicKeyHex, { quietMs: SLACK, intervalMs: 0 });

  const coldTopics = Array.from({ length: COLD_TOPIC_COUNT }, (_, i) => `proc-tree/hist-${String(i).padStart(3, '0')}`);
  const allOsTopics = [...DESKTOP_ALWAYS_TOPICS, ...coldTopics];
  const genesis = await createLog(host, {
    creator: ownerId,
    finality: settlement,
    domains: [
      { domain: 'app', isDefaultDomain: true, topics: ['home'] },
      { domain: 'os', isDefaultDomain: false, topics: allOsTopics },
    ],
  });

  // Provision real Desktop WM, real Chronolog VFS, and historical proc-tree/* topics.
  const setupCas = new ContentAddressedStore({ store: new MemoryBytesStore() });
  const stdImports = await seedStandardModules(setupCas);
  const setup = new LogSession({
    logId: genesis.logId,
    identity: ownerId,
    host,
    domains: genesis.domains,
    modules: { cas: setupCas, sandbox: new QuickJsSandbox() },
    now,
  });
  await setup.bootFromHost();

  const wmSource = desktopImports['app/wm'];
  if (!wmSource) throw new Error('Desktop wm reducer source missing from domain.ts');
  const wmModRef = `cas:sha256-${await setupCas.put(new TextEncoder().encode(wmSource), [], 'public')}`;
  const histModRef = `cas:sha256-${await setupCas.put(new TextEncoder().encode(HIST_PROC_MODULE), [], 'public')}`;
  const simpleModRef = `cas:sha256-${await setupCas.put(new TextEncoder().encode(SIMPLE_TOPIC_MODULE), [], 'public')}`;

  await setup.bindTopic({ domain: 'app', topic: 'home', module: simpleModRef, initialState: { count: 0, last: null } });
  await setup.bindTopic({ domain: 'os', topic: 'wm', module: wmModRef, imports: stdImports, initialState: null });
  await setup.bindTopic({ domain: 'os', topic: 'vfs', module: stdImports['chronolog/vfs'], imports: stdImports, config: { allowPublicWrite: true } });
  for (const t of ['os/desktop', 'os/journals', 'accounts', 'runs']) {
    await setup.bindTopic({ domain: 'os', topic: t, module: simpleModRef, initialState: { count: 0, last: null } });
  }
  for (const t of coldTopics) {
    await setup.bindTopic({ domain: 'os', topic: t, module: histModRef, initialState: { pid: t, steps: 0, chunks: [], status: 'running' } });
  }

  // Admit all peers (writers get 'writer', readers get 'reader') so they mirror real members.
  const peerIds = Array.from({ length: PEER_COUNT }, () => createLogIdentity());
  const lateIds = Array.from({ length: LATECOMER_COUNT }, () => createLogIdentity());
  for (let i = 0; i < peerIds.length; i++) {
    await admitPrincipal(host, genesis.logId, {
      admitter: ownerId,
      principalHex: peerIds[i].publicKeyHex,
      role: i < WRITER_COUNT ? 'writer' : 'reader',
    });
  }
  for (const id of lateIds) {
    await admitPrincipal(host, genesis.logId, {
      admitter: ownerId,
      principalHex: id.publicKeyHex,
      role: 'reader',
    });
  }

  const builtins = createSharedBuiltins();
  const admin = await openDesktopPeer({ label: 'admin', genesis, host, identity: ownerId, builtins, now });

  const settleAndCheckpoint = async (tag: string) => {
    await admin.app.caughtUp();
    await host.vote();
    clock.offsetMs += SLACK + 5_000;
    await host.vote();
    await admin.app.caughtUp();
    await admin.app.caughtUp();
    const t0 = performance.now();
    const exported = (await admin.app.session.exportCheckpoint('os')) as {
      header: { entryCount: number; topicPages?: Record<string, { ref?: string }> };
    } | null;
    if (!exported) throw new Error(`exportCheckpoint returned null at ${tag}`);
    const headerBytes = new TextEncoder().encode(JSON.stringify(exported.header)).byteLength;
    const topicPageCount = Object.keys(exported.header.topicPages ?? {}).length;
    await admin.app.publishCheckpoint('os');
    const ms = Math.round(performance.now() - t0);
    return { tag, ms, entryCount: exported.header.entryCount, headerBytes, topicPageCount, topicPages: exported.header.topicPages ?? {} };
  };

  console.log(`\n=== PHASE 1: Long-history accumulation (${COLD_TOPIC_COUNT} historical proc-tree topics + ${HISTORY_OPS} mixed OS ops, checkpoint every ${CHECKPOINT_EVERY}) ===`);
  const phase1Start = performance.now();
  const checkpoints: Array<{ tag: string; ms: number; entryCount: number; headerBytes: number; topicPageCount: number }> = [];
  const historyLatencies: Record<'histProc' | 'vfs' | 'wm' | 'journal', number[]> = {
    histProc: [],
    vfs: [],
    wm: [],
    journal: [],
  };

  // Seed historical proc-tree/* topics with >12 KiB of terminal/session output each so
  // segmented checkpoints externalize them as independent CAS topicPages.
  const bigChunk = 'stdout-line: ' + '0123456789abcdef'.repeat(768);
  for (const topic of coldTopics) {
    const t0 = performance.now();
    const op = await admin.app.submit({
      updates: [{ topic, command: 'append', input: { action: 'append', pid: topic, data: bigChunk } }],
    });
    const done = await op.materialized();
    if (done.outcome !== 'accepted') throw new Error(`hist seed failed for ${topic}: ${done.rejectionCode}`);
    historyLatencies.histProc.push(performance.now() - t0);
  }

  const appRotation = ['life', 'chess', 'fifteen', 'notebook', 'nethack', 'freedoom', 'terminal'];
  const activeWinIds: string[] = [];
  for (let i = 0; i < HISTORY_OPS; i++) {
    const kind = i % 4;
    if (kind === 0) {
      const res = await admin.writeVfsFile(`/shared/history/file-${i % 40}.txt`, `rev=${i} payload=${'a'.repeat(256)}`);
      historyLatencies.vfs.push(res.ms);
    } else if (kind === 1) {
      const appName = appRotation[i % appRotation.length];
      const wid = `hist-win-${i % 8}`;
      if (activeWinIds.includes(wid)) {
        const res = await admin.closeWindow(wid);
        historyLatencies.wm.push(res.ms);
        activeWinIds.splice(activeWinIds.indexOf(wid), 1);
      } else {
        const res = await admin.openWindow({ id: wid, kind: appName === 'terminal' ? 'terminal' : 'gui', appName, title: `${appName} #${i}` });
        historyLatencies.wm.push(res.ms);
        activeWinIds.push(wid);
      }
    } else if (kind === 2) {
      const t0 = performance.now();
      const op = await admin.app.submit({
        updates: [{ topic: 'os/journals', command: 'log', input: { seq: i, app: appRotation[i % appRotation.length] } }],
      });
      await op.materialized();
      historyLatencies.journal.push(performance.now() - t0);
    } else {
      const res = await admin.writeVfsFile(`/shared/notes-${i % 16}.md`, `# Note ${i}\nUpdated at step ${i}\n`);
      historyLatencies.vfs.push(res.ms);
    }

    if (CHECKPOINT_EVERY > 0 && (i + 1) % CHECKPOINT_EVERY === 0) {
      const cp = await settleAndCheckpoint(`op-${i + 1}`);
      checkpoints.push({ tag: cp.tag, ms: cp.ms, entryCount: cp.entryCount, headerBytes: cp.headerBytes, topicPageCount: cp.topicPageCount });
      console.log(`  checkpoint @ ${cp.tag}: ${cp.ms}ms | entries=${cp.entryCount} | header=${Math.round(cp.headerBytes / 1024)}KiB | segmentedTopicPages=${cp.topicPageCount}`);
    }
  }

  const finalPreSwarmCp = await settleAndCheckpoint('pre-swarm');
  checkpoints.push({
    tag: finalPreSwarmCp.tag,
    ms: finalPreSwarmCp.ms,
    entryCount: finalPreSwarmCp.entryCount,
    headerBytes: finalPreSwarmCp.headerBytes,
    topicPageCount: finalPreSwarmCp.topicPageCount,
  });
  const coldPageHashes = new Set(
    coldTopics
      .map((t) => finalPreSwarmCp.topicPages[t]?.ref?.slice('cas:sha256-'.length))
      .filter((h): h is string => Boolean(h)),
  );
  const phase1Ms = Math.round(performance.now() - phase1Start);
  console.log(`  Phase 1 done in ${phase1Ms}ms | segmented cold pages=${coldPageHashes.size}/${COLD_TOPIC_COUNT} | header=${Math.round(finalPreSwarmCp.headerBytes / 1024)}KiB | rss=${rssMb()}MB`);

  console.log(`\n=== PHASE 2: Booting ${PEER_COUNT} browser-equivalent peers (${WRITER_COUNT} writers, ${PEER_COUNT - WRITER_COUNT} observers, rtt=${RTT_MS}ms) ===`);
  const peers: DesktopPeer[] = [];
  const bootTimes: number[] = [];
  const endBootProbe = beginPhaseProbe();
  try {
    // Open in waves of 20 to mirror realistic burst arrival.
    for (let i = 0; i < PEER_COUNT; i += 20) {
      const wave = Array.from({ length: Math.min(20, PEER_COUNT - i) }, (_, j) => {
        const idx = i + j;
        return openDesktopPeer({
          label: idx < WRITER_COUNT ? `writer-${idx}` : `observer-${idx}`,
          genesis,
          host,
          identity: peerIds[idx],
          builtins,
          rttMs: RTT_MS,
          now,
        });
      });
      const opened = await Promise.all(wave);
      for (const p of opened) {
        peers.push(p);
        bootTimes.push(p.bootMs);
      }
    }

    // Verify ZERO unfocused historical proc-tree/* topic pages were downloaded by ANY of the N peers!
    let leakedColdFetches = 0;
    for (const p of peers) {
      for (const h of coldPageHashes) {
        if (p.net.fetchedHashes.has(h)) leakedColdFetches += 1;
      }
    }
    const bootProbe = endBootProbe();
    const bootSummary = summarize(bootTimes);
    console.log(`  Booted ${PEER_COUNT} peers in ${bootProbe.wallMs}ms | bootMs p50=${bootSummary.p50} p95=${bootSummary.p95} p99=${bootSummary.p99} max=${bootSummary.max} | leakedColdTopicFetches=${leakedColdFetches}`);
    console.log(`  Boot machine probe: cpu=${bootProbe.cpuPct}% (user=${bootProbe.cpuUserMs}ms sys=${bootProbe.cpuSysMs}ms) | elLag p50=${bootProbe.eventLoopLagMs.p50}ms p99=${bootProbe.eventLoopLagMs.p99}ms max=${bootProbe.eventLoopLagMs.max}ms`);
    console.log(`  Boot mem delta: rss=+${bootProbe.memDeltaMb.rss}MB (${Math.round((bootProbe.memDeltaMb.rss / PEER_COUNT) * 100) / 100}MB/peer) heap=+${bootProbe.memDeltaMb.heapUsed}MB ext=+${bootProbe.memDeltaMb.external}MB ab=+${bootProbe.memDeltaMb.arrayBuffers}MB`);
    console.log(`  Boot perfCounters:`, JSON.stringify(bootProbe.perfCounters));

    // Multi-round concurrent multi-writer mixed workload across all N peers!
    console.log(`\n=== PHASE 2b: ${SWARM_ROUNDS} rounds of concurrent ${WRITER_COUNT}-writer mutations + ${PEER_COUNT}-peer convergence ===`);
    const endSwarmProbe = beginPhaseProbe();
    const writerCommitMs: number[] = [];
    const fanoutSyncMs: number[] = [];
    const verifyReadMs: number[] = [];

    for (let r = 0; r < SWARM_ROUNDS; r++) {
      const roundTag = `r${r}`;
      const writePromises: Array<Promise<{ ms: number }>> = [];
      for (let w = 0; w < WRITER_COUNT; w++) {
        const writer = peers[w];
        if (w % 2 === 0) {
          writePromises.push(writer.writeVfsFile(`/shared/swarm/w${w}-${roundTag}.txt`, `swarm-ok-${w}-${roundTag}`));
        } else {
          writePromises.push(
            writer.openWindow({
              id: `swarm-w${w}-${r}`,
              kind: 'gui',
              appName: appRotation[(w + r) % (appRotation.length - 1)],
              title: `Swarm ${w} ${roundTag}`,
            }),
          );
        }
      }
      const writeResults = await Promise.all(writePromises);
      for (const res of writeResults) writerCommitMs.push(res.ms);

      // Measure fan-out convergence across ALL N peers.
      const syncResults = await Promise.all(peers.map((p) => p.sync()));
      for (const ms of syncResults) fanoutSyncMs.push(ms);

      // Spot-check VFS read on observers to confirm actual data visibility (not just sync).
      const sampleObservers = peers.slice(WRITER_COUNT, Math.min(PEER_COUNT, WRITER_COUNT + 16));
      for (const obs of sampleObservers) {
        const t0 = performance.now();
        const text = await obs.readVfsFile(`/shared/swarm/w0-${roundTag}.txt`);
        if (text !== `swarm-ok-0-${roundTag}`) {
          throw new Error(`Convergence mismatch on ${obs.label}: got ${JSON.stringify(text)}`);
        }
        verifyReadMs.push(performance.now() - t0);
      }
    }

    // Verify exact cryptographic stateRoot convergence across ALL N peers + admin!
    await admin.sync();
    const swarmProbe = endSwarmProbe();
    const adminRoot = admin.stateRoot('os');
    const uniqueRoots = new Set(peers.map((p) => p.stateRoot('os')));
    uniqueRoots.add(adminRoot);
    const converged = uniqueRoots.size === 1;
    console.log(`  Writer commit ms:  ${JSON.stringify(summarize(writerCommitMs))}`);
    console.log(`  ${PEER_COUNT}-peer sync ms: ${JSON.stringify(summarize(fanoutSyncMs))}`);
    console.log(`  Observer read ms:  ${JSON.stringify(summarize(verifyReadMs))}`);
    console.log(`  Swarm machine probe: cpu=${swarmProbe.cpuPct}% (user=${swarmProbe.cpuUserMs}ms sys=${swarmProbe.cpuSysMs}ms) | elLag p50=${swarmProbe.eventLoopLagMs.p50}ms p99=${swarmProbe.eventLoopLagMs.p99}ms max=${swarmProbe.eventLoopLagMs.max}ms`);
    console.log(`  Swarm mem delta: rss=+${swarmProbe.memDeltaMb.rss}MB heap=+${swarmProbe.memDeltaMb.heapUsed}MB ext=+${swarmProbe.memDeltaMb.external}MB ab=+${swarmProbe.memDeltaMb.arrayBuffers}MB`);
    console.log(`  Swarm perfCounters:`, JSON.stringify(swarmProbe.perfCounters));
    console.log(`  StateRoot convergence across ${PEER_COUNT + 1} replicas: ${converged ? '100% IDENTICAL' : `DIVERGED (${uniqueRoots.size} roots!)`}`);

    // Phase 3: Fresh segmented checkpoint after swarm + cold latecomer O(1) boot & selective hydration test!
    console.log(`\n=== PHASE 3: Post-swarm segmented checkpoint + ${LATECOMER_COUNT} cold latecomers ===`);
    const postSwarmCp = await settleAndCheckpoint('post-swarm');
    checkpoints.push({
      tag: postSwarmCp.tag,
      ms: postSwarmCp.ms,
      entryCount: postSwarmCp.entryCount,
      headerBytes: postSwarmCp.headerBytes,
      topicPageCount: postSwarmCp.topicPageCount,
    });
    const postSwarmRoot = admin.stateRoot('os');
    const latecomers: DesktopPeer[] = [];
    const lateBootMs: number[] = [];
    const lateHydrateMs: number[] = [];
    let lateLeakedCold = 0;

    try {
      for (let i = 0; i < LATECOMER_COUNT; i++) {
        const late = await openDesktopPeer({
          label: `latecomer-${i}`,
          genesis,
          host,
          identity: lateIds[i],
          builtins,
          rttMs: RTT_MS,
          now,
        });
        latecomers.push(late);
        lateBootMs.push(late.bootMs);
        if (late.stateRoot('os') !== postSwarmRoot) {
          throw new Error(`Latecomer ${i} stateRoot mismatch!`);
        }
        for (const h of coldPageHashes) {
          if (late.net.fetchedHashes.has(h)) lateLeakedCold += 1;
        }
        // Selective on-demand hydration of ONE specific historical cold topic:
        if (coldTopics.length > 0) {
          const targetTopic = coldTopics[i % coldTopics.length];
          const t0 = performance.now();
          const state = (await late.app.query(targetTopic, null)) as { steps?: number } | null;
          lateHydrateMs.push(performance.now() - t0);
          if (!state || state.steps !== 1) throw new Error(`Latecomer ${i} failed to hydrate ${targetTopic}`);
        }
      }
      const lateSummary = summarize(lateBootMs);
      const hydrateSummary = summarize(lateHydrateMs);
      console.log(`  Post-swarm checkpoint: ${postSwarmCp.ms}ms | entries=${postSwarmCp.entryCount} | header=${Math.round(postSwarmCp.headerBytes / 1024)}KiB | topicPages=${postSwarmCp.topicPageCount}`);
      console.log(`  Cold latecomer boot ms:     ${JSON.stringify(lateSummary)} | leakedColdBeforeQuery=${lateLeakedCold}`);
      console.log(`  On-demand cold hydrate ms:  ${JSON.stringify(hydrateSummary)}`);
      console.log(`  Final RSS: ${rssMb()}MB (delta ${Math.round((rssMb() - startRss) * 10) / 10}MB for ${PEER_COUNT + LATECOMER_COUNT + 1} peers)`);

      const report = {
        mode: 'self-contained',
        config: {
          peers: PEER_COUNT,
          writers: WRITER_COUNT,
          historyOps: HISTORY_OPS,
          coldTopics: COLD_TOPIC_COUNT,
          checkpointEvery: CHECKPOINT_EVERY,
          swarmRounds: SWARM_ROUNDS,
          latecomers: LATECOMER_COUNT,
          rttMs: RTT_MS,
        },
        phase1: {
          durationMs: phase1Ms,
          vfsWriteMs: summarize(historyLatencies.vfs),
          wmMs: summarize(historyLatencies.wm),
          journalMs: summarize(historyLatencies.journal),
          histProcMs: summarize(historyLatencies.histProc),
          checkpoints,
        },
        phase2: {
          bootMs: bootSummary,
          bootProbe,
          leakedColdTopicFetches: leakedColdFetches,
          writerCommitMs: summarize(writerCommitMs),
          fanoutSyncMs: summarize(fanoutSyncMs),
          observerReadMs: summarize(verifyReadMs),
          swarmProbe,
          converged,
          uniqueRoots: uniqueRoots.size,
        },
        phase3: {
          checkpoint: {
            ms: postSwarmCp.ms,
            entryCount: postSwarmCp.entryCount,
            headerBytes: postSwarmCp.headerBytes,
            topicPageCount: postSwarmCp.topicPageCount,
          },
          latecomerBootMs: lateSummary,
          latecomerLeakedColdBeforeQuery: lateLeakedCold,
          onDemandColdHydrateMs: hydrateSummary,
        },
        memory: {
          startRssMb: startRss,
          endRssMb: rssMb(),
          mbPerPeer: Math.round(((rssMb() - startRss) / (PEER_COUNT + LATECOMER_COUNT + 1)) * 100) / 100,
        },
      };
      if (values.out) {
        await writeFile(values.out, JSON.stringify(report, null, 2));
        console.log(`\nSaved scale report to ${values.out}`);
      }
      if (!converged || leakedColdFetches > 0 || lateLeakedCold > 0) {
        process.exitCode = 1;
      }
    } finally {
      await Promise.all(latecomers.map((p) => p.close().catch(() => {})));
    }
  } finally {
    await Promise.all(peers.map((p) => p.close().catch(() => {})));
    await admin.close().catch(() => {});
  }
}

if (values.url) await runRemoteProbe(values.url);
else await runSelfContainedScale();
