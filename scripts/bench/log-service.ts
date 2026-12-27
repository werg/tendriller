#!/usr/bin/env node
// Unified Log Service (`@chronolog/peer-session/log-service` + `test/log-service.mjs`)
// and Memory Ceiling Benchmark.
//
// Measures hot paths that the notes-starter browser bench (`scripts/bench/run.ts`) does not cover:
//   1. Standalone Node 24+ persistent Log Service (`test/log-service.mjs`) over real HTTP:
//      - `createLog` + 50-member `admitPrincipal` + `LogSession.bootFromHost()` (1-RTT boot + lockbox unwrap)
//      - `LogSession.syncWithHost()` (20 ML-DSA-65 signed commands) + `pullAfter` + `reconcileUnsequenced`
//      - `publishExportedView` + `proveExportedViewLookup` + `rotateGroupEpoch`
//   2. Peak process RSS and JS heap ceilings (`peakRssMiB`).
//
// Usage:
//   node scripts/bench/log-service.ts [--assert] [--out FILE]
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import {
  createPseudonym,
  generateEpochKey,
  groupEpoch,
  LogSession,
  sealGroupLockbox,
} from '@chronolog/peer-session';
import {
  admitPrincipal,
  connectLogService,
  createBuiltinRuntime,
  createLog,
  createLogIdentity,
  MemoryBytesStore,
  rotateGroupEpoch,
} from '@chronolog/peer-session/log-service';
import { privateReleaseExtensions } from '../../contract/private-publication.ts';
import { groupExtensions } from '../../session/log-admission.ts';
import { createTestLogServiceServer } from '../../test/log-service.ts';
import { pageLogHost } from '../test/page-log-fixture.ts';
import { BASE, handKeys, imports as notesImports, openLogPage, pageHost, topics as notesTopics } from '../test/helpers/log-page-host.ts';

interface LatencyStats {
  n: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
}

const { values } = parseArgs({
  options: {
    assert: { type: 'boolean', default: false },
    out: { type: 'string' },
    iters: { type: 'string', default: '15' },
  },
});
const iters = Math.max(5, Number(values.iters) || 15);

function stats(samples: number[]): LatencyStats {
  const sorted = samples.slice().sort((a, b) => a - b);
  const pick = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * q))];
  return {
    n: sorted.length,
    p50Ms: Math.round(pick(0.5) * 100) / 100,
    p95Ms: Math.round(pick(0.95) * 100) / 100,
    maxMs: Math.round(sorted[sorted.length - 1] * 100) / 100,
  };
}

const notesProg = {
  hash: 'a'.repeat(64),
  reduce: (state: unknown, _cmd: unknown, input: unknown) => ({ state: [...(Array.isArray(state) ? state : []), input] }),
};

async function benchNodeLogService() {
  const srv = await createTestLogServiceServer({ port: 0, host: '127.0.0.1' });
  try {
    const cap = (await (await fetch(`${srv.url}/log/capabilities`)).json()) as { tier?: string; hosting?: string };
    if (cap.tier !== 'test' || cap.hosting !== 'persistent') {
      throw new Error(`Unexpected node-service capabilities: ${JSON.stringify(cap)}`);
    }

    const api = connectLogService(`${srv.url}/log`);
    const owner = createLogIdentity();
    const member = createLogIdentity();
    const group = 'e'.repeat(64);
    const key1 = generateEpochKey();
    const memberPseudo = createPseudonym();

    const tCreate0 = performance.now();
    const genesis = await createLog(api, {
      creator: owner,
      creatorAccountId: 'acct:bench-owner',
      domains: [
        { domain: 'feed', privacy: { content: 'public' }, isDefaultDomain: true, topics: ['feed'] },
        { domain: 'team', privacy: { content: { group } }, topics: ['notes'] },
      ],
      initialGroups: [groupEpoch(group, key1, [memberPseudo.publicKey])],
    });
    const createLogMs = Math.round((performance.now() - tCreate0) * 100) / 100;

    // Admit primary member with lockbox + 25 extra principals to build a real roster
    const lockbox = await sealGroupLockbox({
      logId: genesis.logId,
      group,
      epochKey: key1,
      recipientHex: member.id,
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
    const bootTimes: number[] = [];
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
    });
    await writer.bootFromHost();

    const submitTimes: number[] = [];
    // Writes are dated after the log's creation (the log refuses earlier author times).
    const firstAuthorTimeMs = Math.max(Date.now(), genesis.createdAtMs) + 1;
    for (let i = 0; i < iters; i++) {
      await writer.authorCommand({ domain: 'feed', topic: 'feed', command: 'add', input: { i }, authorTimeMs: firstAuthorTimeMs + i });
      await writer.authorCommand({ domain: 'team', topic: 'notes', command: 'add', input: { i }, authorTimeMs: firstAuthorTimeMs + i });
      const t0 = performance.now();
      const synced = await writer.syncWithHost();
      submitTimes.push(performance.now() - t0);
      if (synced.pushedCount !== 2) throw new Error(`expected pushedCount=2, got ${synced.pushedCount}`);
    }

    // Sequenced pullAfter latency on public domain + content-intrinsic Negentropy reconciliation
    const pullTimes: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const pulled = await api.pullAfter(genesis.logId, 'feed', '');
      pullTimes.push(performance.now() - t0);
      if (pulled.entries.length !== iters) throw new Error(`expected ${iters} entries, got ${pulled.entries.length}`);
    }

    const reconcileTimes: number[] = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      await writer.syncWithHost();
      reconcileTimes.push(performance.now() - t0);
    }

    // Epoch rotation + proof verification
    const tRot0 = performance.now();
    const key2 = generateEpochKey();
    const pseudo2 = createPseudonym();
    const lb2 = await sealGroupLockbox({
      logId: genesis.logId,
      group,
      epochKey: key2,
      recipientHex: member.id,
      recipientWrapPublicKey: member.wrapPublicKey,
      pseudonymSeed: pseudo2.seed,
    });
    await rotateGroupEpoch(api, genesis.logId, {
      rotator: owner,
      next: groupEpoch(group, key2, [pseudo2.publicKey]),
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
      rotateEpochMs,
    };
  } finally {
    await srv.close();
  }
}

const RLS_BENCH_REDUCER = `
import { openDb } from 'chronolog:sqlite';
import { applyRls } from 'chronolog/rls';
export default {
  reduce(state, tx, ctx) {
    const input = tx.payload || {};
    const cur = state || { dbRoot: null, initialized: false };
    if (input.action === 'migrate') {
      const db = openDb(cur.dbRoot);
      db.exec(\`
        CREATE TABLE IF NOT EXISTS docs (id TEXT PRIMARY KEY NOT NULL, body TEXT NOT NULL, owner TEXT NOT NULL);
        CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(id, body);
      \`, [], { mode: 'admin' });
      applyRls(db, { docs: { insert: 'NEW.owner = actor()', update: 'OLD.owner = actor()', delete: 'OLD.owner = actor()' } });
      return { ok: true, state: { dbRoot: db.commit(), initialized: true } };
    }
    if (!cur.initialized) return { ok: false, code: 'not_initialized' };
    const db = openDb(cur.dbRoot);
    db.exec('INSERT OR REPLACE INTO docs(id, body, owner) VALUES (?, ?, actor())', [input.id, input.body]);
    db.exec('DELETE FROM docs_fts WHERE id = ?', [input.id], { mode: 'admin' });
    db.exec('INSERT INTO docs_fts(id, body) VALUES (?, ?)', [input.id, input.body], { mode: 'admin' });
    return { ok: true, state: { ...cur, dbRoot: db.commit() } };
  },
  query(state, req) {
    if (!state?.dbRoot) return [];
    const db = openDb(state.dbRoot);
    if (req?.match) return db.query('SELECT id FROM docs_fts WHERE docs_fts MATCH ? ORDER BY id', [req.match]).rows.map(([id]) => id);
    return db.query('SELECT count(*) FROM docs').rows[0]?.[0] ?? 0;
  },
};
`;

async function benchSqlRlsAndFts() {
  const host = pageLogHost();
  try {
    const owner = await host.open({
      account: 'acct:owner',
      imports: { 'app/rls': RLS_BENCH_REDUCER },
      topics: { rls: { module: 'app/rls' } },
    });
    await (await owner.app.submit({ updates: [{ topic: 'rls', input: { action: 'migrate' } }] })).materialized();
    const writeTimes = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const op = await owner.app.submit({ updates: [{ topic: 'rls', input: { id: `doc-${i}`, body: `chronolog sqlite cas fts5 rls benchmark document ${i}` } }] });
      const res = await op.materialized();
      writeTimes.push(performance.now() - t0);
      if (res.outcome !== 'accepted') throw new Error(`SQL RLS bench write rejected: ${res.rejectionCode}`);
    }
    const queryTimes = [];
    for (let i = 0; i < iters; i++) {
      const t0 = performance.now();
      const hits = await owner.app.query('rls', { match: 'sqlite' });
      queryTimes.push(performance.now() - t0);
      if (hits.length !== iters) throw new Error(`Expected ${iters} FTS5 hits, got ${hits.length}`);
    }
    return { sqlRlsWrite: stats(writeTimes), sqlFtsQuery: stats(queryTimes) };
  } finally {
    host.close();
  }
}

async function benchGroupsAndEncryptedReleases() {
  const host = pageHost();
  const builtins = createBuiltinRuntime();
  host.claim('acct:owner');
  const groups = { team: { members: ['owner', 'account:acct:collab'], topics: ['team'] } };
  const imports = { ...notesImports, 'app/team': notesImports['app/notes'] };
  const topics = { ...notesTopics, team: { module: 'app/team', initialState: [] } };
  const open = async (acct: string) => {
    const page = await openLogPage({ base: BASE, store: new MemoryBytesStore(), imports, topics, groups, builtins, syncIntervalMs: 0, fetch: host.fetchAs(acct) });
    await page.background;
    return page;
  };
  const owner = await open('acct:owner');
  const collab = await open('acct:collab');
  try {
    await handKeys(owner);
    await handKeys(collab);
    const teamGroup = owner.app.groupOfTopic('team');
    const ownerPriv = /** @type {Record<string, (...a: unknown[]) => Promise<any>>} */ (/** @type {unknown} */ (privateReleaseExtensions(owner.app).methods));
    const collabPriv = /** @type {Record<string, (...a: unknown[]) => Promise<any>>} */ (/** @type {unknown} */ (privateReleaseExtensions(collab.app).methods));
    const bundleBytes = new TextEncoder().encode('export const app = "' + 'x'.repeat(16_000) + '";');

    const tPub0 = performance.now();
    await ownerPriv['privatePub.publish']({
      group: teamGroup,
      branch: 'bench-branch',
      entry: 'app.html',
      files: [
        { path: 'app.html', bytes: new TextEncoder().encode('<main>Bench</main>'), type: 'text/html' },
        { path: 'app.mjs', bytes: bundleBytes, type: 'text/javascript' },
      ],
    });
    const privateReleasePublishMs = Math.round((performance.now() - tPub0) * 100) / 100;

    const tRoute0 = performance.now();
    await ownerPriv['privatePub.route']({ target: 'account:acct:collab', branch: 'bench-branch', group: teamGroup });
    const privateReleaseRouteMs = Math.round((performance.now() - tRoute0) * 100) / 100;

    await handKeys(owner);
    await handKeys(collab);
    const listed = await collabPriv['privatePub.list']();
    const rel = listed?.publicationsByGroup?.[teamGroup]?.branches?.['bench-branch']?.current;
    if (!rel) throw new Error('Collab did not receive encrypted branch release');

    const tOpen0 = performance.now();
    await collabPriv['privatePub.open']({ release: rel });
    const privateReleaseOpenMs = Math.round((performance.now() - tOpen0) * 100) / 100;

    const ownerGroups = /** @type {Record<string, (...a: unknown[]) => Promise<any>>} */ (/** @type {unknown} */ (groupExtensions(owner.app).methods));
    const tRev0 = performance.now();
    await ownerGroups['groups.member'](teamGroup, 'account:acct:collab', { remove: true });
    const declaredGroupRevokeMs = Math.round((performance.now() - tRev0) * 100) / 100;

    return { privateReleasePublishMs, privateReleaseRouteMs, privateReleaseOpenMs, declaredGroupRevokeMs };
  } finally {
    await owner.app.close();
    await collab.app.close();
  }
}

const startedAt = new Date().toISOString();
const nodeService = await benchNodeLogService();
const sqlRls = await benchSqlRlsAndFts();
const groupsAndReleases = await benchGroupsAndEncryptedReleases();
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
  rotateEpochMs: 500,
  sqlRlsWriteP95Ms: 250,
  sqlFtsQueryP95Ms: 80,
  privateReleasePublishMs: 1500,
  privateReleaseOpenMs: 500,
  declaredGroupRevokeMs: 1000,
  peakRssMiB: 768,
};

const violations: string[] = [];
if (nodeService.boot1Rtt.p95Ms > budgets.boot1RttP95Ms) violations.push(`boot1Rtt.p95Ms=${nodeService.boot1Rtt.p95Ms} > ${budgets.boot1RttP95Ms}`);
if (nodeService.signedSync.p95Ms > budgets.signedSyncP95Ms) violations.push(`signedSync.p95Ms=${nodeService.signedSync.p95Ms} > ${budgets.signedSyncP95Ms}`);
if (nodeService.pullAfter.p95Ms > budgets.pullAfterP95Ms) violations.push(`pullAfter.p95Ms=${nodeService.pullAfter.p95Ms} > ${budgets.pullAfterP95Ms}`);
if (nodeService.reconcileUnsequenced.p95Ms > budgets.reconcileP95Ms) violations.push(`reconcileUnsequenced.p95Ms=${nodeService.reconcileUnsequenced.p95Ms} > ${budgets.reconcileP95Ms}`);
if (nodeService.rotateEpochMs > budgets.rotateEpochMs) violations.push(`rotateEpochMs=${nodeService.rotateEpochMs} > ${budgets.rotateEpochMs}`);
if (sqlRls.sqlRlsWrite.p95Ms > budgets.sqlRlsWriteP95Ms) violations.push(`sqlRlsWrite.p95Ms=${sqlRls.sqlRlsWrite.p95Ms} > ${budgets.sqlRlsWriteP95Ms}`);
if (sqlRls.sqlFtsQuery.p95Ms > budgets.sqlFtsQueryP95Ms) violations.push(`sqlFtsQuery.p95Ms=${sqlRls.sqlFtsQuery.p95Ms} > ${budgets.sqlFtsQueryP95Ms}`);
if (groupsAndReleases.privateReleasePublishMs > budgets.privateReleasePublishMs) violations.push(`privateReleasePublishMs=${groupsAndReleases.privateReleasePublishMs} > ${budgets.privateReleasePublishMs}`);
if (groupsAndReleases.privateReleaseOpenMs > budgets.privateReleaseOpenMs) violations.push(`privateReleaseOpenMs=${groupsAndReleases.privateReleaseOpenMs} > ${budgets.privateReleaseOpenMs}`);
if (groupsAndReleases.declaredGroupRevokeMs > budgets.declaredGroupRevokeMs) violations.push(`declaredGroupRevokeMs=${groupsAndReleases.declaredGroupRevokeMs} > ${budgets.declaredGroupRevokeMs}`);
if (memory.peakRssMiB > budgets.peakRssMiB) violations.push(`peakRssMiB=${memory.peakRssMiB} > ${budgets.peakRssMiB}`);

const report = { format: 'tendriller-log-service-bench/v2', startedAt, ok: violations.length === 0, nodeService, sqlRls, groupsAndReleases, memory, budgets, violations };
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
