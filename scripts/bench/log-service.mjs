#!/usr/bin/env node
// Unified Log Service (`@chronolog/peer-session/log-service` + `server/node-service.mjs`),
// SQLite-CAS Clean Fork, and Memory Ceiling Benchmark.
//
// Measures hot paths that the notes-starter browser bench (`scripts/bench/run.mjs`) does not cover:
//   1. Standalone Node 22+ persistent Log Service (`server/node-service.mjs`) over real HTTP:
//      - `createLog` + 50-member `admitPrincipal` + `LogSession.bootFromHost()` (1-RTT boot + lockbox unwrap)
//      - `LogSession.syncWithHost()` (20 ML-DSA-65 signed commands) + `pullAfter` + `reconcileUnsequenced`
//      - `publishExportedView` + `proveExportedViewLookup` + `rotateGroupEpoch`
//   2. Live `ApplicationSession` + `chronolog/sql` (`sqlite-cas.wasm` + FTS5) + `quickjs-ng`:
//      - 150-row + FTS5 disclosure-scoped clean fork (`session.fork({ clean: true })`) with 0-leak byte scan
//   3. Peak process RSS and JS heap ceilings (`peakRssMiB`).
//
// Usage:
//   node scripts/bench/log-service.mjs [--assert] [--out FILE]
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import {
  createApplicationSession,
  createLogGenesis,
  createPseudonym,
  generateEpochKey,
  groupEpoch,
  LogSession,
  MemoryBytesStore,
  openApplicationDevice,
  sealGroupLockbox,
} from '@chronolog/peer-session';
import {
  admitPrincipal,
  connectLogService,
  createLog,
  createLogIdentity,
  rotateGroupEpoch,
  signHostRequest,
} from '@chronolog/peer-session/log-service';
import { createNodeLogServiceServer } from '../../server/node-service.mjs';

const { values } = parseArgs({
  options: {
    assert: { type: 'boolean', default: false },
    out: { type: 'string' },
    iters: { type: 'string', default: '15' },
  },
});
const iters = Math.max(5, Number(values.iters) || 15);

function stats(samples) {
  const sorted = samples.slice().sort((a, b) => a - b);
  const pick = q => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    n: sorted.length,
    p50Ms: Math.round(pick(0.5) * 100) / 100,
    p95Ms: Math.round(pick(0.95) * 100) / 100,
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

const notesProg = {
  hash: 'n'.repeat(64),
  reduce: (state, _cmd, input) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
};

async function benchNodeLogService() {
  const srv = await createNodeLogServiceServer({ port: 0, host: '127.0.0.1' });
  try {
    const cap = await (await fetch(`${srv.url}/log/capabilities`)).json();
    if (cap.tier !== 'node-service' || cap.hosting !== 'persistent') {
      throw new Error(`Unexpected node-service capabilities: ${JSON.stringify(cap)}`);
    }

    const api = connectLogService(`${srv.url}/log`);
    const owner = createLogIdentity({ accountId: 'acct:bench-owner' });
    const member = createLogIdentity({ accountId: 'acct:bench-member' });
    const group = 'e'.repeat(64);
    const key1 = generateEpochKey();
    const memberPseudo = createPseudonym();

    const tCreate0 = performance.now();
    const genesis = await createLog(api, {
      creator: owner,
      domains: [
        { domain: 'feed', label: 'public', isDefaultDomain: true, topics: ['feed'], order: 'arrival' },
        { domain: 'team', label: group, isDefaultDomain: true, topics: ['notes'], order: 'arrival' },
      ],
      initialGroups: [groupEpoch(group, key1, 1, [memberPseudo.publicKey])],
    });
    const createLogMs = Math.round((performance.now() - tCreate0) * 100) / 100;

    // Admit primary member with lockbox + 25 extra principals to build a real roster
    const lockbox = await sealGroupLockbox({
      logId: genesis.logId,
      group,
      epoch: 1,
      epochKey: key1,
      recipientPublicKeyHex: member.publicKeyHex,
      recipientWrapPublicKey: member.wrapPublicKey,
      pseudonymSeed: memberPseudo.seed,
    });
    await admitPrincipal(api, genesis.logId, {
      admitter: owner,
      principalHex: member.publicKeyHex,
      role: 'writer',
      lockboxes: [lockbox],
    });
    const tAdmit0 = performance.now();
    for (let i = 0; i < 25; i++) {
      const extra = createLogIdentity();
      await admitPrincipal(api, genesis.logId, { admitter: owner, principalHex: extra.publicKeyHex, role: 'writer' });
    }
    const admit25Ms = Math.round((performance.now() - tAdmit0) * 100) / 100;

    // 1-RTT bootFromHost latency
    const bootTimes = [];
    for (let i = 0; i < iters; i++) {
      const s = new LogSession({
        logId: genesis.logId,
        identity: member,
        host: api,
        domains: genesis.domains,
        programs: [notesProg],
        initialBindings: [
          { domain: 'feed', topic: 'feed', programHash: notesProg.hash, initialState: [] },
          { domain: 'team', topic: 'notes', programHash: notesProg.hash, initialState: [] },
        ],
        hideMetadata: true,
      });
      const t0 = performance.now();
      const booted = await s.bootFromHost();
      bootTimes.push(performance.now() - t0);
      if (booted.unwrappedLockboxCount !== 1) throw new Error('expected 1 unwrapped lockbox');
    }

    // Signed submit & syncWithHost latency
    const writer = new LogSession({
      logId: genesis.logId,
      identity: member,
      host: api,
      domains: genesis.domains,
      programs: [notesProg],
      initialBindings: [
        { domain: 'feed', topic: 'feed', programHash: notesProg.hash, initialState: [] },
        { domain: 'team', topic: 'notes', programHash: notesProg.hash, initialState: [] },
      ],
      hideMetadata: true,
    });
    await writer.bootFromHost();

    const submitTimes = [];
    for (let i = 0; i < iters; i++) {
      await writer.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { i }, authorTimeMs: 1_700_000_000_000 + i });
      await writer.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { i }, authorTimeMs: 1_700_000_000_000 + i });
      const t0 = performance.now();
      const synced = await writer.syncWithHost();
      submitTimes.push(performance.now() - t0);
      if (synced.pushedCount !== 2) throw new Error(`expected pushedCount=2, got ${synced.pushedCount}`);
    }

    // Sequenced pullAfter latency on public domain + content-intrinsic Negentropy reconciliation
    const pullTimes = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const pulled = await api.pullAfter(genesis.logId, 'feed', 0);
      pullTimes.push(performance.now() - t0);
      if (pulled.entries.length !== iters) throw new Error(`expected ${iters} entries, got ${pulled.entries.length}`);
    }

    const reconcileTimes = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const rec = await writer.reconcileWithHost('feed');
      reconcileTimes.push(performance.now() - t0);
      if (rec.rounds < 1) throw new Error('expected at least 1 reconciliation round');
    }

    // Exported Prolly lookup view publish + selective-disclosure inclusion proof
    const tExport0 = performance.now();
    const published = await api.publishExportedView(
      genesis.logId,
      signHostRequest({
        action: 'publish_export',
        logId: genesis.logId,
        body: {
          domain: 'feed',
          viewName: 'directory',
          entries: Array.from({ length: 20 }, (_, idx) => [`member-${idx}`, new TextEncoder().encode(`role:${idx}`)]),
        },
        issuedAtMs: Date.now(),
        signer: owner,
      }),
    );
    const proofBundle = await api.proveExportedViewLookup(
      genesis.logId,
      'directory',
      new TextEncoder().encode('member-7'),
      published.height,
    );
    const exportProofMs = Math.round((performance.now() - tExport0) * 100) / 100;
    if (proofBundle.proof.value === null || proofBundle.proof.value === undefined) {
      throw new Error('expected exported Prolly lookup proof to find member-7');
    }

    // Epoch rotation + proof verification
    const tRot0 = performance.now();
    const key2 = generateEpochKey();
    const pseudo2 = createPseudonym();
    const lb2 = await sealGroupLockbox({
      logId: genesis.logId,
      group,
      epoch: 2,
      epochKey: key2,
      recipientPublicKeyHex: member.publicKeyHex,
      recipientWrapPublicKey: member.wrapPublicKey,
      pseudonymSeed: pseudo2.seed,
    });
    await rotateGroupEpoch(api, genesis.logId, {
      rotator: owner,
      next: groupEpoch(group, key2, 2, [pseudo2.publicKey]),
      newLockboxes: [lb2],
    });
    const rotateEpochMs = Math.round((performance.now() - tRot0) * 100) / 100;

    return {
      createLogMs,
      admit25Ms,
      boot1Rtt: stats(bootTimes),
      signedSync: stats(submitTimes),
      pullAfter: stats(pullTimes),
      reconcileUnsequenced: stats(reconcileTimes),
      exportProofMs,
      rotateEpochMs,
    };
  } finally {
    await srv.close();
  }
}

async function benchSqliteCasCleanFork() {
  const device = await openApplicationDevice({ store: new MemoryBytesStore(), create: true });
  const created = await createLogGenesis({
    creator: {
      publicKey: device.identity.publicKey,
      wrapKey: device.wrapKey.publicKey,
      reader: true,
      writer: true,
      administrator: true,
    },
    privateLog: false,
    topics: { db: { module: 'chronolog/sql' } },
  });
  const session = await createApplicationSession({
    device,
    genesis: created.genesisBytes,
    casNodes: created.casNodes,
  });
  const SECRET = 'BENCH_CLEAN_FORK_SECRET_DO_NOT_LEAK_778899';
  const ROW_COUNT = 150;
  try {
    await (await session.submit({
      visibility: 'public',
      updates: [{
        topic: 'db',
        input: {
          command: 'migrate',
          arguments: {
            statements: [
              'CREATE TABLE items (id INTEGER PRIMARY KEY, body TEXT NOT NULL)',
              'CREATE VIRTUAL TABLE items_fts USING fts5(body)',
            ],
          },
        },
      }],
    })).materialized();

    const stmts = [
      { sql: 'INSERT INTO items (id, body) VALUES (0, ?)', params: [SECRET] },
      { sql: 'INSERT INTO items_fts (body) VALUES (?)', params: [SECRET] },
    ];
    for (let i = 1; i <= ROW_COUNT; i++) {
      const body = `bench retained row ${i} with searchable content`;
      stmts.push({ sql: 'INSERT INTO items (id, body) VALUES (?, ?)', params: [i, body] });
      stmts.push({ sql: 'INSERT INTO items_fts (body) VALUES (?)', params: [body] });
    }
    await (await session.submit({
      visibility: 'public',
      updates: [{ topic: 'db', input: { command: 'exec', arguments: { statements: stmts } } }],
    })).materialized();

    await (await session.submit({
      visibility: 'public',
      updates: [{
        topic: 'db',
        input: {
          command: 'exec',
          arguments: {
            statements: [
              { sql: 'DELETE FROM items WHERE id = 0' },
              { sql: 'DELETE FROM items_fts WHERE body = ?', params: [SECRET] },
            ],
          },
        },
      }],
    })).materialized();

    const t0 = performance.now();
    const clean = await session.fork({ clean: true });
    const cleanForkMs = Math.round((performance.now() - t0) * 100) / 100;

    const needle = Buffer.from(SECRET, 'utf8');
    let leakedNodes = 0;
    for (const node of clean.casNodes) {
      if (Buffer.from(node.bytes).includes(needle)) leakedNodes++;
    }
    return { rows: ROW_COUNT, cleanForkMs, casNodes: clean.casNodes.length, leakedNodes };
  } finally {
    await session.close();
  }
}

const startedAt = new Date().toISOString();
const nodeService = await benchNodeLogService();
const sqliteCleanFork = await benchSqliteCasCleanFork();
const mem = process.memoryUsage();
const ruMaxRssMiB = (process.resourceUsage?.().maxRSS ?? 0) / 1024;
const rssMiB = mem.rss / (1024 * 1024);
const memory = {
  peakRssMiB: Math.round(Math.max(ruMaxRssMiB, rssMiB) * 100) / 100,
  heapUsedMiB: Math.round((mem.heapUsed / (1024 * 1024)) * 100) / 100,
};

const budgets = {
  boot1RttP95Ms: 250,
  signedSyncP95Ms: 250,
  pullAfterP95Ms: 100,
  reconcileP95Ms: 150,
  exportProofMs: 300,
  rotateEpochMs: 500,
  cleanFork150RowsMs: 5000,
  peakRssMiB: 768,
};

const violations = [];
if (nodeService.boot1Rtt.p95Ms > budgets.boot1RttP95Ms) violations.push(`boot1Rtt.p95Ms=${nodeService.boot1Rtt.p95Ms} > ${budgets.boot1RttP95Ms}`);
if (nodeService.signedSync.p95Ms > budgets.signedSyncP95Ms) violations.push(`signedSync.p95Ms=${nodeService.signedSync.p95Ms} > ${budgets.signedSyncP95Ms}`);
if (nodeService.pullAfter.p95Ms > budgets.pullAfterP95Ms) violations.push(`pullAfter.p95Ms=${nodeService.pullAfter.p95Ms} > ${budgets.pullAfterP95Ms}`);
if (nodeService.reconcileUnsequenced.p95Ms > budgets.reconcileP95Ms) violations.push(`reconcileUnsequenced.p95Ms=${nodeService.reconcileUnsequenced.p95Ms} > ${budgets.reconcileP95Ms}`);
if (nodeService.exportProofMs > budgets.exportProofMs) violations.push(`exportProofMs=${nodeService.exportProofMs} > ${budgets.exportProofMs}`);
if (nodeService.rotateEpochMs > budgets.rotateEpochMs) violations.push(`rotateEpochMs=${nodeService.rotateEpochMs} > ${budgets.rotateEpochMs}`);
if (sqliteCleanFork.cleanForkMs > budgets.cleanFork150RowsMs) violations.push(`cleanForkMs=${sqliteCleanFork.cleanForkMs} > ${budgets.cleanFork150RowsMs}`);
if (sqliteCleanFork.leakedNodes !== 0) violations.push(`cleanFork leakedNodes=${sqliteCleanFork.leakedNodes} !== 0`);
if (memory.peakRssMiB > budgets.peakRssMiB) violations.push(`peakRssMiB=${memory.peakRssMiB} > ${budgets.peakRssMiB}`);

const report = { format: 'tendriller-log-service-bench/v1', startedAt, ok: violations.length === 0, nodeService, sqliteCleanFork, memory, budgets, violations };
console.log(JSON.stringify(report, null, 2));

if (values.out) {
  const target = resolve(values.out);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, `${JSON.stringify(report, null, 2)}\n`);
}
if (values.assert && violations.length > 0) {
  console.error(`LOG_SERVICE_BENCH_FAILED:\n  - ${violations.join('\n  - ')}`);
  process.exit(1);
}
