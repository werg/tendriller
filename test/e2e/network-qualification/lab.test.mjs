import test from 'node:test';
import { fake } from '../../../scripts/test/helpers/fake.mjs';
import assert from 'node:assert/strict';
import { createFaults } from './faults.mjs';
import { activityTimeline, assertSyncedWork, assertIdle, counterDelta, waitForHostQuiet, requestsInSegment } from './evidence.mjs';
import { runNetworkScenario } from './scenarios.mjs';
import { observeIdleDuration, progressWriter } from './idle-progress.mjs';
import { releaseAnchor, selectedProductVersion, sha256 } from './anchor.mjs';
import { currentOperationApplied } from './first-app.mjs';
import { awaitLogSync, logSyncSnapshot } from '../../../scripts/first-app-peer.mjs';
import { prepareMountTargets } from './mounts.mjs';
import { createBrowserNetworkControls } from './browser-controls.mjs';
import { mkdir, writeFile, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { join } from 'node:path';
import { ownedTempDir, tempDir } from '../../../scripts/test/helpers/temp-dir.mjs';

const baseline = () => ({ instance: 'private-epoch', hostRequests: 10 });

/** @typedef {Awaited<ReturnType<typeof import('./scenarios.mjs').runNetworkScenario>>} NetworkReport */
test('controls refuse the host and never invoke a command', async () => {
  let called = false;
  const faults = createFaults({ isolated: false, run: async () => { called = true; } });
  await assert.rejects(faults.blockUdp(), /CONTAINER_REQUIRED/);
  await assert.rejects(faults.impair(), /CONTAINER_REQUIRED/);
  assert.equal(called, false);
});

test('second-family failure rolls back the first family and its partial chain', async () => {
  const calls = [];
  const faults = createFaults({ isolated: true, run: async (tool, args) => {
    calls.push([tool, ...args]);
    if (tool === 'ip6tables' && args.includes('DROP')) throw new Error('unsupported');
  } });
  await assert.rejects(faults.blockUdp(), /unsupported/);
  for (const tool of ['iptables', 'ip6tables']) {
    assert.ok(calls.some(call => call[0] === tool && call.includes('-F')));
    assert.ok(calls.some(call => call[0] === tool && call.includes('-X')));
  }
});

test('cleanup attempts traffic shaping even when firewall restoration fails', async () => {
  const calls = [];
  let fail = false;
  const faults = createFaults({ isolated: true, run: async (tool, args) => {
    calls.push([tool, ...args]);
    if (fail && tool === 'iptables') throw new Error('restore failure');
  } });
  await faults.blockUdp(); await faults.impair(); fail = true;
  await assert.rejects(faults.close(), /CLEANUP_FAILED/);
  assert.ok(calls.some(call => call[0] === 'tc' && call.includes('del')));
  assert.ok(calls.some(call => call[0] === 'ip6tables' && call.includes('-X')));
});

test('second qdisc failure rolls back the first without leaving a partially impaired profile', async () => {
  const calls = [];
  const faults = createFaults({ isolated: true, run: async (tool, args) => {
    calls.push([tool, ...args]);
    if (tool === 'tc' && args.includes('add') && args.includes('eth0')) throw new Error('qdisc unsupported');
  } });
  await assert.rejects(faults.impair(), /qdisc unsupported/);
  assert.ok(calls.some(call => call[0] === 'tc' && call.includes('del') && call.includes('lo')));
});

test('timeline is bounded, timestamps receipt phase, discards secret labels and rejects invalid counters', () => {
  const timeline = activityTimeline({ limit: 2, now: () => '2026-11-21T01:02:03.004Z' });
  timeline.record('startup', 'start');
  timeline.record('blocked', 'synced', { hostRequests: 123, relayBytes: 9, url: 'secret-url', peerId: 'secret-id', payload: 'secret' });
  timeline.record('restored', 'synced', { hostRequests: 77 });
  const value = timeline.snapshot();
  assert.equal(value.dropped, 1);
  assert.equal(value.items.length, 2);
  assert.deepEqual(value.items[0], { at: '2026-11-21T01:02:03.004Z', phase: 'blocked', event: 'synced', hostRequests: 123 });
  assert.doesNotMatch(JSON.stringify(value), /secret/);
  assert.throws(() => timeline.record('secret', 'command'));
  assert.throws(() => timeline.record('idle', 'end', { hostRequests: -1 }));
  value.items.length = 0;
  assert.equal(timeline.snapshot().items.length, 2);
});

test('idle scope requires exact zero host increments and never claims model wake measurement', () => {
  const before = baseline();
  assert.equal(assertIdle(before, { ...before }).modelTurns, null);
  assert.throws(() => assertIdle(before, { ...before, hostRequests: 11 }), /host requests/);
  assert.throws(() => counterDelta(before, { ...before, instance: 'replacement' }), /restart/);
  assert.throws(() => counterDelta(before, { ...before, hostRequests: 0 }), /reset/);
});

test('page-log work must reach the log service', () => {
  const before = baseline();
  assert.deepEqual(assertSyncedWork(before, { ...before, hostRequests: 14 }), { hostRequests: 4 });
  assert.throws(() => assertSyncedWork(before, { ...before }), /log service/);
});

const proof = () => ({ commandApplied: true, remoteRead: true, operationIdentityPreserved: true, signalDelivered: true, cameraDelivered: true });
function fakeApplication() {
  const state = baseline();
  const calls = [];
  const adapter = /** @type {import('./scenarios.mjs').NetworkAdapter} */ (fake({
    faults: { impair: async () => calls.push('impaired'), restoreImpairment: async () => calls.push('impairment-restored') },
    snapshot: async () => ({ ...state }),
    exercise: async () => { calls.push('work'); state.hostRequests += 10; return proof(); },
    setOffline: async value => calls.push(value ? 'offline' : 'online'),
    authorOffline: async () => calls.push('offline-saved'),
    verifyOfflineWork: async () => calls.push('offline-converged'),
    waitForSynced: async () => calls.push('synced'),
    reloadAndVerify: async () => { calls.push('reload'); return proof(); },
    settle: async () => calls.push('settle'),
    cleanup: async () => calls.push('cleanup'),
  }));
  return { adapter, calls, state };
}

test('offline contract saves locally while out of reach, converges once back, then proves work, reload and closed idle', async () => {
  const { adapter, calls } = fakeApplication();
  const result = await runNetworkScenario(adapter, { profile: 'offline', idleMs: 1000, pauseMs: 10 });
  assert.equal(result.success, true);
  assert.deepEqual(calls, ['offline', 'offline-saved', 'online', 'synced', 'offline-converged', 'work', 'reload', 'synced', 'settle', 'cleanup']);
  assert.equal(result.idle.delta.hostRequests, 0);
  assert.equal(result.idle.modelTurns, null);
  assert.ok(result.idle.observedMs >= 1000);
});

test('work that never reached the log service or an absent camera proof cannot qualify recovery', async () => {
  for (const missing of ['host', 'camera']) {
    const { adapter, calls } = fakeApplication();
    if (missing === 'host') adapter.exercise = async () => { calls.push('work'); return proof(); };
    else adapter.exercise = async () => ({ ...proof(), cameraDelivered: false });
    await assert.rejects(runNetworkScenario(adapter, { profile: 'impaired', idleMs: 1000 }), (/** @type {Error & { networkReport: NetworkReport }} */ error) => {
      assert.equal(error.networkReport.success, false);
      assert.equal(error.networkReport.cleanup, true);
      assert.ok(error.networkReport.timeline.items.some(item => item.event === 'failure'));
      return true;
    });
    assert.equal(calls.at(-1), 'cleanup');
    assert.ok(!calls.includes('reload'));
  }
});

test('unsupported headless background remains unsupported, never a successful pass', async () => {
  const { adapter, calls } = fakeApplication();
  adapter.background = async () => ({ hiddenObserved: false });
  const result = await runNetworkScenario(adapter, { profile: 'background', idleMs: 1000 });
  assert.equal(result.supported, false);
  assert.equal(result.success, false);
  assert.deepEqual(calls, ['cleanup']);
});

test('abort during suspension cleans up without claiming a closed idle segment', async () => {
  const { adapter, calls } = fakeApplication();
  adapter.setFrozen = async value => calls.push(value ? 'frozen' : 'resumed');
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(new Error('operator stop')), 10);
  try {
    await assert.rejects(runNetworkScenario(adapter, { profile: 'freeze', pauseMs: 1000, idleMs: 1000, signal: stop.signal }), (/** @type {Error & { networkReport: NetworkReport }} */ error) => {
      assert.equal(error.networkReport.idle, undefined);
      assert.equal(error.networkReport.timeline.items.at(-2).event, 'stop-request');
      return true;
    });
  } finally { clearTimeout(timer); }
  assert.deepEqual(calls, ['frozen', 'cleanup']);
});

test('local idle progress reports fixed start/end without requesting app counters', async () => {
  const values = [];
  const result = await observeIdleDuration(65, { intervalMs: 10, onProgress: async value => values.push(value) });
  assert.ok(values.length >= 2);
  assert.ok(values.every(value => value.counterCoverage === 'start-only-until-segment-close' && value.modelTurns === null));
  assert.ok(values.every(value => value.idleStartedAt === result.idleStartedAt && value.idlePlannedEndAt === result.idlePlannedEndAt));
  assert.equal(Date.parse(result.idlePlannedEndAt) - Date.parse(result.idleStartedAt), 65);
});

test('nonzero closed idle segment retains exact counts and elapsed time in failure evidence', async () => {
  const { adapter } = fakeApplication();
  const snapshot = adapter.snapshot;
  let calls = 0;
  adapter.snapshot = async options => {
    const value = await snapshot(options);
    if (++calls === 5) value.hostRequests++;
    return value;
  };
  await assert.rejects(runNetworkScenario(adapter, { profile: 'idle', idleMs: 1000 }), (/** @type {Error & { networkReport: NetworkReport }} */ error) => {
    // The fake's work reached the host once (10 requests) before the idle segment
    assert.equal(error.networkReport.idle.before.hostRequests, 20);
    assert.equal(error.networkReport.idle.after.hostRequests, 21);
    assert.equal(error.networkReport.idle.delta.hostRequests, 1);
    assert.ok(error.networkReport.idle.observedMs >= 1000);
    return true;
  });
});

test('a nonzero idle segment names each counted request by fixed labels in the assertion and report', async () => {
  const { adapter } = fakeApplication();
  const snapshot = adapter.snapshot;
  let calls = 0;
  adapter.snapshot = async options => {
    const value = await snapshot(options);
    if (++calls === 5) value.hostRequests++;
    return value;
  };
  adapter.requestsBetween = async (_before, after) => [{ sequence: after.hostRequests, receivedAt: 1, method: 'POST', category: 'snapshot', surface: 'page' }];
  await assert.rejects(runNetworkScenario(adapter, { profile: 'idle', idleMs: 1000 }), (/** @type {Error & { networkReport: NetworkReport }} */ error) => {
    assert.match(error.message, /^Idle segment made host requests: #21 POST snapshot \(page\)/);
    assert.deepEqual(error.networkReport.idle.requests.map(x => x.category), ['snapshot']);
    return true;
  });
});

test('segment receipts are the activity ring entries between the two counter reads', () => {
  const activity = { items: [9, 10, 11, 12].map(sequence => ({ sequence, receivedAt: 1000 + sequence, method: 'POST', category: 'other' })) };
  const value = requestsInSegment({ hostRequests: 10 }, { hostRequests: 13 }, activity, new Date(1005).toISOString());
  assert.deepEqual(value.items.map(x => [x.sequence, x.idleOffsetMs]), [[11, 6], [12, 7]]);
  assert.equal(value.unrecorded, 1);
});

test('settle waits out tail requests until the host is quiet, and reports them', async () => {
  let clock = 0, requests = 5;
  const tail = [];
  const counters = async () => ({ instance: 'i', httpRequests: requests, requestActivity: { items: tail.slice() } });
  const wait = async ms => { clock += ms; if (clock === 500) { requests++; tail.push({ sequence: 6, method: 'POST', category: 'snapshot' }); } };
  const value = await waitForHostQuiet({ counters, quietMs: 2000, pollMs: 250, now: () => clock, wait });
  assert.equal(value.quiet, true);
  assert.equal(value.tailRequests, 1);
  assert.deepEqual(value.requests.map(x => x.category), ['snapshot']);
  assert.ok(clock >= 2500, 'quiet is measured from the last request');
  clock = 0;
  const busy = await waitForHostQuiet({ counters: async () => ({ instance: 'i', httpRequests: ++requests }), quietMs: 2000,
    timeoutMs: 5000, now: () => clock, wait: async ms => { clock += ms; } });
  assert.equal(busy.quiet, false, 'a persistent poller is bounded and left for the idle assertion');
});

test('release anchor rejects changed bytes and traversal without launching the application', async t => {
  const root = tempDir(t, 'network-anchor-');
  await mkdir(join(root, 'dist'));
  const bytes = Buffer.from('fixture-package');
  const manifest = { source_commit: 'a'.repeat(40), runtime: 'b'.repeat(64), composition: { id: 'c'.repeat(64) },
    first_app: { file: 'fixture.tgz' }, artifacts: [{ file: 'fixture.tgz', sha256: sha256(bytes), size: bytes.length }] };
  const save = () => writeFile(join(root, 'dist/manifest.json'), JSON.stringify(manifest));
  await writeFile(join(root, 'dist/fixture.tgz'), bytes); await save();
  assert.equal((await releaseAnchor(root)).source, manifest.source_commit);
  await writeFile(join(root, 'dist/fixture.tgz'), Buffer.alloc(bytes.length));
  await assert.rejects(releaseAnchor(root), /bytes changed/);
  manifest.artifacts[0].file = '../private'; await save();
  await assert.rejects(releaseAnchor(root), /within dist/);
});

test('fresh harness has nested read-only mount targets without building or replacing bytes', async t => {
  const root = tempDir(t, 'network-mounts-');
  await prepareMountTargets(root);
  assert.deepEqual(await readdir(join(root, 'dist')), []);
  assert.deepEqual(await readdir(join(root, 'server/public')), []);
  await writeFile(join(root, 'server/public/retained'), 'qualified bytes');
  await prepareMountTargets(root);
  assert.equal(await readFile(join(root, 'server/public/retained'), 'utf8'), 'qualified bytes');
});

test('manual qualification selects product metadata without replacing the newer harness', async t => {
  const root = tempDir(t, 'network-version-');
  await mkdir(join(root, 'dist'));
  await writeFile(join(root, 'package.json'), JSON.stringify({ version: '2.0.0' }));
  await writeFile(join(root, 'dist/manifest.json'), JSON.stringify({ version: '1.0.0' }));
  assert.equal(await selectedProductVersion(root), '1.0.0');
  assert.equal(JSON.parse(await readFile(join(root, 'package.json'))).version, '2.0.0');
  await writeFile(join(root, 'dist/manifest.json'), JSON.stringify({ version: '../private' }));
  await assert.rejects(selectedProductVersion(root));
});

test('old, reused or incomplete operation evidence cannot prove a fresh browser command', () => {
  const status = (id, { materialized = 'accepted', finalized = 'true' } = {}) => ({ operationId: id, stored: 'true', outcome: materialized, finalized });
  assert.equal(currentOperationApplied('old', 'old', status('old')), false, 'a reused operation ID is never fresh');
  assert.equal(currentOperationApplied('old', 'new', status('old')), false, 'the previous operation\'s evidence is not this command\'s');
  assert.equal(currentOperationApplied('old', 'new', 'new: Saved and settled.'), false, 'prose proves nothing');
  assert.equal(currentOperationApplied('old', 'new', { ...status('new'), stored: 'false' }), false, 'the operation must be stored locally');
  assert.equal(currentOperationApplied('old', 'new', status('new', { materialized: 'pending' })), false, 'local materialization must be accepted');
  assert.equal(currentOperationApplied('old', 'new', status('new', { materialized: 'rejected' })), false);
  // Finality is never awaited: a fresh, stored, accepted note counts before the host anchors it
  assert.equal(currentOperationApplied('old', 'new', status('new', { finalized: 'false' })), true, 'finality is not required');
  assert.equal(currentOperationApplied('old', '', status('')), false);
  assert.equal(currentOperationApplied('old', undefined, status('new')), false);
  assert.equal(currentOperationApplied('old', 'new', undefined), false);
  assert.equal(currentOperationApplied('old', 'new', status('new')), true);
});

test('the agent\'s log sync wait resolves on a status change and times out otherwise', async () => {
  let status = { online: false, pendingOperations: 0, lastSyncAtMs: null, syncError: 'offline' };
  const listeners = new Set();
  const session = { get status() { return status; }, onStatus(listener) { listeners.add(listener); return () => listeners.delete(listener); } };
  const snapshot = () => logSyncSnapshot(session);
  assert.deepEqual(snapshot(), { online: false, pendingOperations: 0, lastSyncAtMs: null, syncError: 'offline' });
  const waiting = awaitLogSync({ session, snapshot, matches: value => value.online && value.syncError === null, timeoutMs: 1000 });
  status = { online: true, pendingOperations: 0, lastSyncAtMs: 5, syncError: null };
  for (const listener of listeners) listener(status);
  assert.equal((await waiting).lastSyncAtMs, 5);
  assert.equal(listeners.size, 0, 'the wait unsubscribes');
  await assert.rejects(awaitLogSync({ session, snapshot, matches: () => false, timeoutMs: 20 }), /LOG_SYNC_TIMEOUT/);
});

function observerPage({ failNetwork = false } = {}) {
  const main = {}, child = {}, bindings = new Map(), listeners = new Map();
  const active = { bindings: 0, scripts: 0, sessions: 0 };
  const page = {
    url: () => 'https://example.invalid/', mainFrame: () => main,
    evaluate: async () => null,
    exposeBinding: async (name, callback) => {
      bindings.set(name, callback); active.bindings++;
      return { dispose: async () => { bindings.delete(name); active.bindings--; } };
    },
    addInitScript: async () => { active.scripts++; return { dispose: async () => { active.scripts--; } }; },
    on: (name, callback) => listeners.set(name, callback), off: name => listeners.delete(name),
    context: () => ({ setOffline: async () => {}, newCDPSession: async () => {
      active.sessions++; return { send: async method => { if (failNetwork && method === 'Network.enable') throw Error('setup failure'); }, detach: async () => { active.sessions--; } };
    } }),
  };
  return { page, main, child, bindings, listeners, active };
}

test('child frame lifecycle callbacks cannot evict main-frame observations', async () => {
  const f = observerPage(), controls = await createBrowserNetworkControls(f.page);
  const callback = [...f.bindings.values()][0];
  for (let index = 0; index < 64; index++) callback({ frame: f.child }, 'document');
  callback({ frame: f.main }, 'document');
  const observed = await controls.diagnostics();
  assert.equal(observed.dropped, 0);
  assert.deepEqual(observed.events.map(event => event.event), ['document']);
  await controls.cleanup();
});

test('profile observer registrations and failed setup all dispose without accumulation', async () => {
  const f = observerPage();
  for (let index = 0; index < 6; index++) {
    const controls = await createBrowserNetworkControls(f.page);
    assert.deepEqual(f.active, { bindings: 1, scripts: 1, sessions: 1 });
    await controls.cleanup();
    assert.deepEqual(f.active, { bindings: 0, scripts: 0, sessions: 0 });
    assert.equal(f.listeners.size, 0);
  }
  const failed = observerPage({ failNetwork: true });
  await assert.rejects(createBrowserNetworkControls(failed.page), /setup failure/);
  assert.deepEqual(failed.active, { bindings: 0, scripts: 0, sessions: 0 });
  assert.equal(failed.listeners.size, 0);
});

// Docker runs as root for isolated NET_ADMIN, while Actions uploads as the host
// user. Report permissions must permit that read without exposing the directory.
test('redacted atomic progress remains readable by the host evidence uploader', async () => {
  const dir = ownedTempDir('network-progress-permissions-');
  try {
    const path = join(dir, 'progress.json');
    await progressWriter(path)({ state: 'idle-observation-open', elapsedMs: 5, modelTurns: null });
    assert.equal((await stat(path)).mode & 0o777, 0o644);
    assert.equal((await stat(dir)).mode & 0o077, 0);
    assert.deepEqual(JSON.parse(await readFile(path, 'utf8')), { state: 'idle-observation-open', elapsedMs: 5, modelTurns: null });
    assert.deepEqual(await readdir(dir), ['progress.json']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('release anchor rejects symlink artifacts even when external bytes match the manifest', async t => {
  const root = tempDir(t, 'network-anchor-symlink-');
  await mkdir(join(root, 'dist'));
  const content = Buffer.from('matching external package bytes');
  await writeFile(join(root, 'external.tgz'), content);
  await symlink('../external.tgz', join(root, 'dist/fixture.tgz'));
  const manifest = { source_commit: 'a'.repeat(40), runtime: 'b'.repeat(64), composition: { id: 'c'.repeat(64) },
    artifacts: [{ file: 'fixture.tgz', sha256: sha256(content), size: content.length }] };
  await writeFile(join(root, 'dist/manifest.json'), JSON.stringify(manifest));
  await assert.rejects(releaseAnchor(root), /regular file/);
  await rm(join(root, 'dist/fixture.tgz'));
  await writeFile(join(root, 'dist/fixture.tgz'), content);
  assert.equal((await releaseAnchor(root)).source, manifest.source_commit);
  await rm(join(root, 'dist/manifest.json'));
  await writeFile(join(root, 'external-manifest.json'), JSON.stringify(manifest));
  await symlink('../external-manifest.json', join(root, 'dist/manifest.json'));
  await assert.rejects(releaseAnchor(root), /regular file/);
});

